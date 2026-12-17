import express from "express";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Wallet, getAddress, isAddress, parseUnits } from "ethers";
import {
  createPool,
  migrate,
  findUserByEmail,
  createUser,
  createSession,
  findSessionUser,
  deleteSession,
  pruneSessions,
  getWalletsForUser,
  countWalletPaymentsForUser,
  findWalletPaymentByHash,
  recordWalletPayment,
  createWallet,
  getWatchSettings,
  upsertWatchSettings,
  getRecentWatchRuns,
} from "./src/db.js";
import {
  hashPassword,
  verifyPassword,
  newSessionToken,
  hashToken,
  getMasterKey,
  encryptSecret,
} from "./src/crypto.js";
import { readDashboard, resetProvider, getProvider, CFG } from "./src/chain.js";
import { participate, burn, ActionError } from "./src/actions.js";
import { startWatcher } from "./src/watcher.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(__dirname, "public");
const DATA_DIR = process.env.DATA_DIR || join(__dirname, "data");
const PORT = Number(process.env.PORT || 3000);
const SESSION_COOKIE = "tengent_session";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const EXTRA_WALLET_PRICE_DAI = "59";
const EXTRA_WALLET_PRICE_WEI = parseUnits(EXTRA_WALLET_PRICE_DAI, 18);
const WALLET_PAYMENT_TREASURY = getAddress("0x54Ac347c0ec8E53B84Fa1f13B975897373DF65A1");
const DAI_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const pool = createPool();
await migrate(pool);
await pruneSessions(pool).catch(() => {});
getMasterKey(DATA_DIR); // fail fast if WALLET_MASTER_KEY is misconfigured

if (process.env.WATCH_WORKER !== "false") {
  startWatcher(pool);
}

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));

// ─── Helpers ──────────────────────────────────────────────────────────────────

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* ignore malformed cookie */
    }
  }
  return out;
}

function sessionToken(req) {
  return parseCookies(req)[SESSION_COOKIE] || null;
}

function setSessionCookie(req, res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: req.secure,
    path: "/",
    maxAge: SESSION_MS,
  });
}

async function currentUser(req) {
  const token = sessionToken(req);
  if (!token) return null;
  return findSessionUser(pool, hashToken(token));
}

function publicWallet(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    address: getAddress(row.address),
    kind: row.kind,
    canSign: row.kind === "key",
    createdAt: row.created_at,
  };
}

function publicWatch(row) {
  const dai = row
    ? { enabled: row.enabled, amountWei: row.amount_wei, lastFiredCycle: row.last_fired_cycle }
    : { enabled: false, amountWei: null, lastFiredCycle: null };
  const lgns = row
    ? { enabled: row.lgns_enabled, amountWei: row.lgns_amount, lastFiredCycle: row.lgns_last_fired_cycle }
    : { enabled: false, amountWei: null, lastFiredCycle: null };
  return { dai, lgns };
}

function publicWatchRun(r) {
  return {
    id: r.id,
    kind: r.kind || "dai",
    cycleKey: r.cycle_key,
    amountWei: r.amount_wei,
    status: r.status,
    txHash: r.tx_hash,
    txUrl: r.tx_hash ? `${CFG.explorer}/tx/${r.tx_hash}` : null,
    error: r.error,
    createdAt: r.created_at,
  };
}

async function watchStateFor(walletId, limit = 8) {
  const watch = await getWatchSettings(pool, walletId);
  const [daiRuns, lgnsRuns] = await Promise.all([
    getRecentWatchRuns(pool, walletId, limit, "dai"),
    getRecentWatchRuns(pool, walletId, limit, "lgns"),
  ]);
  return {
    watch: publicWatch(watch),
    runs: { dai: daiRuns.map(publicWatchRun), lgns: lgnsRuns.map(publicWatchRun) },
  };
}

function topicAddress(address) {
  return "0x" + address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

function pickWallet(wallets, rawId) {
  if (!wallets.length) return null;
  if (rawId == null || rawId === "") return wallets[0];
  return wallets.find((w) => String(w.id) === String(rawId)) || null;
}

async function walletSlotInfo(userId) {
  const wallets = await getWalletsForUser(pool, userId);
  const payments = await countWalletPaymentsForUser(pool, userId);
  const used = wallets.length;
  const limit = 1 + payments;
  return {
    used,
    limit,
    available: Math.max(0, limit - used),
    priceDai: EXTRA_WALLET_PRICE_DAI,
    treasury: WALLET_PAYMENT_TREASURY,
  };
}

async function verifyWalletPayment(userId, rawHash) {
  const wallets = await getWalletsForUser(pool, userId);
  if (!wallets.length) {
    throw new HttpError(409, "Link your first wallet before adding paid wallet slots.");
  }
  const txHash = String(rawHash ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
    throw new HttpError(400, "Enter a valid payment transaction hash.");
  }
  if (await findWalletPaymentByHash(pool, txHash)) {
    throw new HttpError(409, "That payment transaction has already been used.");
  }

  const provider = await getProvider();
  let receipt, tx;
  try {
    receipt = await provider.getTransactionReceipt(txHash);
    if (receipt) tx = await provider.getTransaction(txHash);
  } catch {
    throw new HttpError(400, "Could not look up that transaction on Anubis Chain.");
  }
  if (!receipt) throw new HttpError(400, "That payment transaction is not confirmed yet.");
  if (receipt.status !== 1) throw new HttpError(400, "That payment transaction failed on-chain.");
  if (!tx) throw new HttpError(400, "That payment transaction could not be found.");

  const sender = String(tx.from || "").toLowerCase();
  const senderWallets = wallets.filter((w) => String(w.address).toLowerCase() === sender);
  if (!senderWallets.length) {
    throw new HttpError(400, "Payment must be sent from one of your linked wallets.");
  }
  let paidAt = null;
  try {
    const block = await provider.getBlock(receipt.blockNumber);
    if (block) paidAt = Number(block.timestamp) * 1000;
  } catch {
    /* timestamp check is best-effort */
  }
  const eligibleSender = senderWallets.some((w) => {
    if (w.kind === "key") return true;
    if (paidAt == null) return false;
    return new Date(w.created_at).getTime() <= paidAt;
  });
  if (!eligibleSender) {
    throw new HttpError(400, "Payment must be sent from a wallet linked before the payment.");
  }

  let paid = 0n;
  if (String(tx.to || "").toLowerCase() === WALLET_PAYMENT_TREASURY.toLowerCase()) {
    paid += BigInt(tx.value || 0n);
  }
  const fromTopic = topicAddress(sender);
  const toTopic = topicAddress(WALLET_PAYMENT_TREASURY);
  for (const log of receipt.logs || []) {
    if (String(log.address || "").toLowerCase() !== CFG.dai.toLowerCase()) continue;
    if (String(log.topics?.[0] || "").toLowerCase() !== DAI_TRANSFER_TOPIC) continue;
    if (String(log.topics?.[1] || "").toLowerCase() !== fromTopic) continue;
    if (String(log.topics?.[2] || "").toLowerCase() !== toTopic) continue;
    try {
      paid += BigInt(log.data);
    } catch {
      /* ignore malformed log data */
    }
  }
  if (paid < EXTRA_WALLET_PRICE_WEI) {
    throw new HttpError(400, `Payment is below the ${EXTRA_WALLET_PRICE_DAI} DAI price.`);
  }

  try {
    const row = await recordWalletPayment(pool, {
      userId,
      txHash,
      fromAddress: sender,
      amountWei: paid.toString(),
    });
    return { txHash: row.tx_hash, fromAddress: row.from_address, amountWei: row.amount_wei };
  } catch (err) {
    if (err.code === "23505") throw new HttpError(409, "That payment transaction has already been used.");
    throw err;
  }
}

// Light in-memory brake on credential guessing and signups.
const authAttempts = new Map();
function limitAuth(req, max = 30) {
  const key = req.ip || "unknown";
  const now = Date.now();
  const recent = (authAttempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (recent.length >= max) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
  recent.push(now);
  authAttempts.set(key, recent);
}

function authEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new HttpError(400, "Enter a valid email address.");
  }
  return email;
}

function authPassword(value) {
  const password = String(value || "");
  if (password.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
  if (password.length > 200) throw new HttpError(400, "Password is too long.");
  return password;
}

// ─── Auth API ─────────────────────────────────────────────────────────────────

app.post(
  "/api/auth/signup",
  wrap(async (req, res) => {
    limitAuth(req);
    const email = authEmail(req.body?.email);
    const password = authPassword(req.body?.password);

    const existing = await findUserByEmail(pool, email);
    if (existing) throw new HttpError(409, "An account with that email already exists.");

    const { salt, hash } = hashPassword(password);
    let user;
    try {
      user = await createUser(pool, email, hash, salt);
    } catch (err) {
      if (err.code === "23505") throw new HttpError(409, "An account with that email already exists.");
      throw err;
    }

    const token = newSessionToken();
    await createSession(pool, hashToken(token), user.id, new Date(Date.now() + SESSION_MS));
    setSessionCookie(req, res, token);
    res.status(201).json({ user: { email: user.email } });
  })
);

app.post(
  "/api/auth/login",
  wrap(async (req, res) => {
    limitAuth(req);
    const email = authEmail(req.body?.email);
    const password = String(req.body?.password || "");

    const user = await findUserByEmail(pool, email);
    if (!user || !password || !verifyPassword(password, user.password_salt, user.password_hash)) {
      throw new HttpError(401, "Invalid email or password.");
    }

    const token = newSessionToken();
    await createSession(pool, hashToken(token), user.id, new Date(Date.now() + SESSION_MS));
    setSessionCookie(req, res, token);
    res.json({ user: { email: user.email } });
  })
);

app.post(
  "/api/auth/logout",
  wrap(async (req, res) => {
    const token = sessionToken(req);
    if (token) await deleteSession(pool, hashToken(token)).catch(() => {});
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  })
);

// ─── Session / wallet API ─────────────────────────────────────────────────────

app.get(
  "/api/me",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallets = await getWalletsForUser(pool, user.id);
    const slots = await walletSlotInfo(user.id);
    res.json({
      user: { email: user.email },
      wallet: publicWallet(wallets[0] || null),
      wallets: wallets.map(publicWallet),
      slots,
    });
  })
);

app.post(
  "/api/wallet",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");

    const existing = await getWalletsForUser(pool, user.id);
    if (existing.length >= 1) {
      const payments = await countWalletPaymentsForUser(pool, user.id);
      let available = 1 + payments - existing.length;
      if (available <= 0 && req.body?.paymentTxHash) {
        await verifyWalletPayment(user.id, req.body.paymentTxHash);
        available += 1;
      }
      if (available <= 0) {
        throw new HttpError(
          402,
          `An additional wallet costs ${EXTRA_WALLET_PRICE_DAI} DAI. Send ${EXTRA_WALLET_PRICE_DAI} DAI on Anubis Chain to ${WALLET_PAYMENT_TREASURY} from a linked wallet, then verify the payment transaction.`
        );
      }
    }

    let kind = String(req.body?.kind || "").trim();
    let address, ciphertext = null, iv = null, tag = null;

    if (kind === "seed") {
      const phrase = String(req.body?.seedPhrase ?? "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
      if (!phrase || phrase.length > 500) {
        throw new HttpError(400, "Enter a valid BIP-39 seed phrase (12, 15, 18, 21 or 24 words).");
      }
      let w;
      try {
        w = Wallet.fromPhrase(phrase);
      } catch {
        throw new HttpError(400, "Enter a valid BIP-39 seed phrase (12, 15, 18, 21 or 24 words).");
      }
      address = w.address.toLowerCase();
      const enc = encryptSecret(w.privateKey, getMasterKey(DATA_DIR));
      ciphertext = enc.ciphertext;
      iv = enc.iv;
      tag = enc.tag;
      // Only the derived signing key is stored (existing schema kind "key");
      // the seed phrase itself is never persisted.
      kind = "key";
    } else if (kind === "watch") {
      const raw = String(req.body?.address || "").trim();
      if (!isAddress(raw)) throw new HttpError(400, "Enter a valid EVM wallet address.");
      try {
        address = getAddress(raw).toLowerCase();
      } catch {
        throw new HttpError(400, "Enter a valid EVM wallet address.");
      }
    } else {
      throw new HttpError(400, "Choose 'seed' to import a seed phrase or 'watch' for a watch-only address.");
    }

    let row;
    try {
      row = await createWallet(pool, { userId: user.id, address, kind, ciphertext, iv, tag });
    } catch (err) {
      if (err.code === "23505") {
        throw new HttpError(409, "That wallet is already linked to an account.");
      }
      throw err;
    }

    res.status(201).json({ wallet: publicWallet(row) });
  })
);

app.post(
  "/api/wallet/payments",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const payment = await verifyWalletPayment(user.id, req.body?.txHash);
    const slots = await walletSlotInfo(user.id);
    res.status(201).json({ payment, slots });
  })
);

// ─── Dashboard API ────────────────────────────────────────────────────────────

app.get(
  "/api/dashboard",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallets = await getWalletsForUser(pool, user.id);
    if (!wallets.length) {
      return res.json({
        user: { email: user.email },
        wallet: null,
        wallets: [],
        data: null,
        watch: publicWatch(null),
        runs: { dai: [], lgns: [] },
      });
    }
    const wallet = pickWallet(wallets, req.query.walletId);
    if (!wallet) throw new HttpError(404, "Wallet not found.");

    let data;
    try {
      data = await readDashboard(wallet.address);
    } catch (err) {
      resetProvider();
      throw new HttpError(502, "Chain read failed: " + (err.shortMessage || err.message || String(err)).split("\n")[0]);
    }
    const { watch, runs } = await watchStateFor(wallet.id, 8);
    res.set("Cache-Control", "no-store");
    res.json({
      user: { email: user.email },
      wallet: publicWallet(wallet),
      wallets: wallets.map(publicWallet),
      data,
      watch,
      runs,
    });
  })
);

// ─── Background watcher API ───────────────────────────────────────────────────

app.get(
  "/api/watch",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallets = await getWalletsForUser(pool, user.id);
    if (!wallets.length) {
      return res.json({ watch: publicWatch(null), runs: { dai: [], lgns: [] } });
    }
    const wallet = pickWallet(wallets, req.query.walletId);
    if (!wallet) throw new HttpError(404, "Wallet not found.");
    const { watch, runs } = await watchStateFor(wallet.id, 8);
    res.set("Cache-Control", "no-store");
    res.json({ watch, runs });
  })
);

app.put(
  "/api/watch",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallet = await walletFor(user.id, req.body?.walletId);

    const kind = String(req.body?.kind || "dai").trim().toLowerCase();
    if (kind !== "dai" && kind !== "lgns") {
      throw new HttpError(400, "Choose a DAI or LGNS watcher.");
    }
    const isLgns = kind === "lgns";
    const label = isLgns ? "LGNS" : "DAI";
    const article = isLgns ? "an" : "a";
    const decimals = isLgns ? 9 : 18;

    const enabled = Boolean(req.body?.enabled);
    if (enabled && wallet.kind !== "key") {
      throw new HttpError(409, "This wallet is watch-only. Import a seed phrase to enable the watcher.");
    }

    const prev = await getWatchSettings(pool, wallet.id);
    const raw = String(req.body?.amount ?? "").trim();
    let amountWei;
    if (raw) {
      if (!/^\d+(\.\d+)?$/.test(raw)) {
        throw new HttpError(400, `Enter ${article} ${label} amount greater than zero.`);
      }
      try {
        amountWei = parseUnits(raw, decimals);
      } catch {
        throw new HttpError(400, `Invalid ${label} amount — at most ${decimals} decimal places.`);
      }
      if (amountWei <= 0n) throw new HttpError(400, `Enter ${article} ${label} amount greater than zero.`);
    } else {
      amountWei = BigInt((isLgns ? prev?.lgns_amount : prev?.amount_wei) || "0");
    }

    if (enabled && amountWei <= 0n) {
      throw new HttpError(
        400,
        isLgns ? "Enter an LGNS amount to auto-burn." : "Enter a DAI amount to auto-participate."
      );
    }

    const row = await upsertWatchSettings(pool, wallet.id, {
      kind,
      enabled,
      amountWei: amountWei.toString(),
    });
    res.json({ watch: publicWatch(row) });
  })
);

// ─── Action API (signs with the linked wallet's imported key) ─────────────────

async function walletFor(userId, walletIdRaw = null) {
  const wallets = await getWalletsForUser(pool, userId);
  if (!wallets.length) throw new HttpError(409, "Link a wallet before running an action.");
  const wallet = pickWallet(wallets, walletIdRaw);
  if (!wallet) throw new HttpError(404, "Wallet not found.");
  return wallet;
}

app.post(
  "/api/actions/participate",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallet = await walletFor(user.id, req.body?.walletId);
    const result = await participate(req.body?.amount, wallet);
    res.json({ ok: true, ...result });
  })
);

app.post(
  "/api/actions/burn",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallet = await walletFor(user.id, req.body?.walletId);
    const result = await burn(String(req.body?.kind || ""), req.body?.amount, wallet);
    res.json({ ok: true, ...result });
  })
);

// ─── Pages and static assets ──────────────────────────────────────────────────

app.get("/healthz", wrap(async (req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
}));

app.use("/assets", express.static(join(PUBLIC_DIR, "assets"), { maxAge: "1h" }));

app.get("/", wrap(async (req, res) => {
  const user = await currentUser(req);
  if (!user) return res.redirect("/login");
  res.sendFile(join(PUBLIC_DIR, "index.html"));
}));

app.get("/login", wrap(async (req, res) => {
  const user = await currentUser(req);
  if (user) return res.redirect("/");
  res.sendFile(join(PUBLIC_DIR, "login.html"));
}));

app.get("/signup", wrap(async (req, res) => {
  const user = await currentUser(req);
  if (user) return res.redirect("/");
  res.sendFile(join(PUBLIC_DIR, "signup.html"));
}));

app.get("/wallet", wrap(async (req, res) => {
  const user = await currentUser(req);
  if (!user) return res.redirect("/login");
  res.sendFile(join(PUBLIC_DIR, "wallet.html"));
}));

app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));

// ─── Error handler ────────────────────────────────────────────────────────────

app.use((err, req, res, next) => {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  let message = err?.message || "Server error";
  if (!(err instanceof HttpError) && !(err instanceof ActionError)) {
    message = (err?.shortMessage || err?.reason || err?.message || "Server error").split("\n")[0].slice(0, 200);
    console.error(`[error] ${status} ${req.method} ${req.path}: ${message}`);
  }
  if (res.headersSent) return next(err);
  if (req.path.startsWith("/api/")) {
    res.status(status).json({ error: message });
  } else {
    res.status(status).type("text/plain").send(message);
  }
});

app.listen(PORT, () => {
  console.log(`Tengent dashboard listening on :${PORT}`);
});
