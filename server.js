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
  getWalletForUser,
  createWallet,
  deleteWalletForUser,
  getWatchSettings,
  upsertWatchSettings,
  deleteWatchSettingsForUser,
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
import { readDashboard, resetProvider, CFG } from "./src/chain.js";
import { participate, burn, ActionError } from "./src/actions.js";
import { startWatcher } from "./src/watcher.js";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = join(__dirname, "public");
const DATA_DIR = process.env.DATA_DIR || join(__dirname, "data");
const PORT = Number(process.env.PORT || 3000);
const SESSION_COOKIE = "tengent_session";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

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

async function watchStateFor(userId, limit = 8) {
  const watch = await getWatchSettings(pool, userId);
  const [daiRuns, lgnsRuns] = await Promise.all([
    getRecentWatchRuns(pool, userId, limit, "dai"),
    getRecentWatchRuns(pool, userId, limit, "lgns"),
  ]);
  return {
    watch: publicWatch(watch),
    runs: { dai: daiRuns.map(publicWatchRun), lgns: lgnsRuns.map(publicWatchRun) },
  };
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
    const wallet = await getWalletForUser(pool, user.id);
    res.json({ user: { email: user.email }, wallet: publicWallet(wallet) });
  })
);

app.post(
  "/api/wallet",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");

    const existing = await getWalletForUser(pool, user.id);
    if (existing) {
      throw new HttpError(409, "Only one wallet per account is allowed. Remove the current wallet first.");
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
        const constraint = String(err.constraint || "");
        if (constraint.includes("address")) throw new HttpError(409, "That wallet is already linked to another account.");
        throw new HttpError(409, "Only one wallet per account is allowed. Remove the current wallet first.");
      }
      throw err;
    }

    res.status(201).json({ wallet: publicWallet(row) });
  })
);

app.delete(
  "/api/wallet",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const removed = await deleteWalletForUser(pool, user.id);
    if (removed) await deleteWatchSettingsForUser(pool, user.id).catch(() => {});
    res.json({ ok: true, removed });
  })
);

// ─── Dashboard API ────────────────────────────────────────────────────────────

app.get(
  "/api/dashboard",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallet = await getWalletForUser(pool, user.id);
    if (!wallet) {
      return res.json({
        user: { email: user.email },
        wallet: null,
        data: null,
        watch: publicWatch(null),
        runs: { dai: [], lgns: [] },
      });
    }

    let data;
    try {
      data = await readDashboard(wallet.address);
    } catch (err) {
      resetProvider();
      throw new HttpError(502, "Chain read failed: " + (err.shortMessage || err.message || String(err)).split("\n")[0]);
    }
    const { watch, runs } = await watchStateFor(user.id, 8);
    res.set("Cache-Control", "no-store");
    res.json({
      user: { email: user.email },
      wallet: publicWallet(wallet),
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
    const { watch, runs } = await watchStateFor(user.id, 8);
    res.set("Cache-Control", "no-store");
    res.json({ watch, runs });
  })
);

app.put(
  "/api/watch",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallet = await walletFor(user.id);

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

    const prev = await getWatchSettings(pool, user.id);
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

    const row = await upsertWatchSettings(pool, user.id, {
      kind,
      enabled,
      amountWei: amountWei.toString(),
    });
    res.json({ watch: publicWatch(row) });
  })
);

// ─── Action API (signs with the linked wallet's imported key) ─────────────────

async function walletFor(userId) {
  const wallet = await getWalletForUser(pool, userId);
  if (!wallet) throw new HttpError(409, "Link a wallet before running an action.");
  return wallet;
}

app.post(
  "/api/actions/participate",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallet = await walletFor(user.id);
    const result = await participate(req.body?.amount, wallet);
    res.json({ ok: true, ...result });
  })
);

app.post(
  "/api/actions/burn",
  wrap(async (req, res) => {
    const user = await currentUser(req);
    if (!user) throw new HttpError(401, "Not signed in.");
    const wallet = await walletFor(user.id);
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
