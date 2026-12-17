import pg from "pg";

const { Pool } = pg;

export function createPool() {
  const connectionString = (process.env.DATABASE_URL || "").trim();
  if (!connectionString) {
    throw new Error("DATABASE_URL is required (separate Postgres database).");
  }
  return new Pool({
    connectionString,
    max: 10,
    ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : false,
  });
}

export async function migrate(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            BIGSERIAL PRIMARY KEY,
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);

    -- Accounts can hold multiple wallets. The first wallet is free; each verified
    -- 59 DAI payment recorded in wallet_payments unlocks one additional slot.
    CREATE TABLE IF NOT EXISTS wallets (
      id          BIGSERIAL PRIMARY KEY,
      user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      address     TEXT NOT NULL UNIQUE,
      kind        TEXT NOT NULL CHECK (kind IN ('key', 'watch')),
      ciphertext  TEXT,
      iv          TEXT,
      tag         TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Remove the original one-wallet-per-account constraint on existing databases.
    ALTER TABLE wallets DROP CONSTRAINT IF EXISTS wallets_user_id_key;
    CREATE INDEX IF NOT EXISTS wallets_user_idx ON wallets (user_id);

    CREATE TABLE IF NOT EXISTS wallet_payments (
      id           BIGSERIAL PRIMARY KEY,
      user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      tx_hash      TEXT NOT NULL UNIQUE,
      from_address TEXT NOT NULL,
      amount_wei   TEXT NOT NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS wallet_payments_user_idx ON wallet_payments (user_id);

    -- Per-wallet background watchers. The *_last_fired_cycle columns hold the
    -- supply window (12-hour window starting 04:00 or 16:00 UTC) already claimed,
    -- so a wallet can fire each watcher at most once per supply window.
    CREATE TABLE IF NOT EXISTS watch_settings (
      wallet_id             BIGINT NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
      enabled               BOOLEAN NOT NULL DEFAULT false,
      amount_wei            TEXT NOT NULL DEFAULT '0',
      last_fired_cycle      TEXT,
      lgns_enabled          BOOLEAN NOT NULL DEFAULT false,
      lgns_amount           TEXT NOT NULL DEFAULT '0',
      lgns_last_fired_cycle TEXT,
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE watch_settings
      ADD COLUMN IF NOT EXISTS wallet_id BIGINT REFERENCES wallets(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS lgns_enabled BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS lgns_amount TEXT NOT NULL DEFAULT '0',
      ADD COLUMN IF NOT EXISTS lgns_last_fired_cycle TEXT;

    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'watch_settings'
           AND column_name = 'user_id'
      ) THEN
        UPDATE watch_settings ws
           SET wallet_id = (
             SELECT w.id FROM wallets w
              WHERE w.user_id = ws.user_id
              ORDER BY w.id
              LIMIT 1
           )
         WHERE ws.wallet_id IS NULL;
        DELETE FROM watch_settings WHERE wallet_id IS NULL;
        ALTER TABLE watch_settings DROP CONSTRAINT IF EXISTS watch_settings_pkey;
        ALTER TABLE watch_settings DROP COLUMN user_id;
      END IF;
    END $$;

    ALTER TABLE watch_settings ALTER COLUMN wallet_id SET NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS watch_settings_wallet_uidx ON watch_settings (wallet_id);

    CREATE TABLE IF NOT EXISTS watch_runs (
      id           BIGSERIAL PRIMARY KEY,
      user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      wallet_id    BIGINT NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
      kind         TEXT NOT NULL DEFAULT 'dai' CHECK (kind IN ('dai', 'lgns')),
      cycle_key    TEXT NOT NULL,
      amount_wei   TEXT NOT NULL,
      status       TEXT NOT NULL CHECK (status IN ('success', 'failed')),
      tx_hash      TEXT,
      approve_hash TEXT,
      error        TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE watch_runs
      ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'dai',
      ADD COLUMN IF NOT EXISTS wallet_id BIGINT REFERENCES wallets(id) ON DELETE CASCADE;

    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'watch_runs'
           AND column_name = 'wallet_id'
      ) THEN
        UPDATE watch_runs r
           SET wallet_id = (
             SELECT w.id FROM wallets w
              WHERE w.user_id = r.user_id
              ORDER BY w.id
              LIMIT 1
           )
         WHERE r.wallet_id IS NULL;
        DELETE FROM watch_runs WHERE wallet_id IS NULL;
      END IF;
    END $$;

    ALTER TABLE watch_runs ALTER COLUMN wallet_id SET NOT NULL;

    CREATE INDEX IF NOT EXISTS watch_runs_user_idx ON watch_runs (user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS watch_runs_wallet_idx ON watch_runs (wallet_id, created_at DESC);
  `);
}

export async function findUserByEmail(pool, email) {
  const { rows } = await pool.query(
    "SELECT id, email, password_hash, password_salt FROM users WHERE email = $1",
    [email]
  );
  return rows[0] || null;
}

export async function createUser(pool, email, passwordHash, passwordSalt) {
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, password_salt)
     VALUES ($1, $2, $3)
     RETURNING id, email`,
    [email, passwordHash, passwordSalt]
  );
  return rows[0];
}

export async function createSession(pool, tokenHash, userId, expiresAt) {
  await pool.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
    [tokenHash, userId, expiresAt]
  );
}

export async function findSessionUser(pool, tokenHash) {
  const { rows } = await pool.query(
    `SELECT u.id, u.email
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [tokenHash]
  );
  return rows[0] || null;
}

export async function deleteSession(pool, tokenHash) {
  await pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
}

export async function pruneSessions(pool) {
  await pool.query("DELETE FROM sessions WHERE expires_at <= now()");
}

export async function getWalletsForUser(pool, userId) {
  const { rows } = await pool.query(
    `SELECT id, user_id, address, kind, ciphertext, iv, tag, created_at
       FROM wallets WHERE user_id = $1
      ORDER BY id`,
    [userId]
  );
  return rows;
}

export async function getWalletForUser(pool, userId, walletId = null) {
  const wallets = await getWalletsForUser(pool, userId);
  if (!wallets.length) return null;
  if (walletId == null) return wallets[0];
  return wallets.find((w) => String(w.id) === String(walletId)) || null;
}

export async function countWalletsForUser(pool, userId) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM wallets WHERE user_id = $1",
    [userId]
  );
  return rows[0].count;
}

export async function countWalletPaymentsForUser(pool, userId) {
  const { rows } = await pool.query(
    "SELECT COUNT(*)::int AS count FROM wallet_payments WHERE user_id = $1",
    [userId]
  );
  return rows[0].count;
}

export async function findWalletPaymentByHash(pool, txHash) {
  const { rows } = await pool.query(
    "SELECT id, user_id, tx_hash, from_address, amount_wei, created_at FROM wallet_payments WHERE tx_hash = $1",
    [txHash]
  );
  return rows[0] || null;
}

export async function recordWalletPayment(pool, { userId, txHash, fromAddress, amountWei }) {
  const { rows } = await pool.query(
    `INSERT INTO wallet_payments (user_id, tx_hash, from_address, amount_wei)
     VALUES ($1, $2, $3, $4)
     RETURNING id, user_id, tx_hash, from_address, amount_wei, created_at`,
    [userId, txHash, fromAddress, amountWei]
  );
  return rows[0];
}

export async function createWallet(pool, { userId, address, kind, ciphertext = null, iv = null, tag = null }) {
  const { rows } = await pool.query(
    `INSERT INTO wallets (user_id, address, kind, ciphertext, iv, tag)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, user_id, address, kind, created_at`,
    [userId, address, kind, ciphertext, iv, tag]
  );
  return rows[0];
}

// ─── Background watcher ───────────────────────────────────────────────────────

const WATCH_COLS =
  "wallet_id, enabled, amount_wei, last_fired_cycle, lgns_enabled, lgns_amount, lgns_last_fired_cycle, updated_at";

export async function getWatchSettings(pool, walletId) {
  const { rows } = await pool.query(
    `SELECT ${WATCH_COLS} FROM watch_settings WHERE wallet_id = $1`,
    [walletId]
  );
  return rows[0] || null;
}

export async function upsertWatchSettings(pool, walletId, { kind = "dai", enabled, amountWei }) {
  const isLgns = kind === "lgns";
  const enabledCol = isLgns ? "lgns_enabled" : "enabled";
  const amountCol = isLgns ? "lgns_amount" : "amount_wei";
  const { rows } = await pool.query(
    `INSERT INTO watch_settings (wallet_id, ${enabledCol}, ${amountCol}, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (wallet_id) DO UPDATE
       SET ${enabledCol} = EXCLUDED.${enabledCol},
           ${amountCol} = EXCLUDED.${amountCol},
           updated_at = now()
     RETURNING ${WATCH_COLS}`,
    [walletId, enabled, amountWei]
  );
  return rows[0];
}

export async function deleteWatchSettingsForWallet(pool, walletId) {
  await pool.query("DELETE FROM watch_settings WHERE wallet_id = $1", [walletId]);
}

/** Wallets with at least one watcher enabled (signing wallets only). */
export async function listEnabledWatchers(pool) {
  const { rows } = await pool.query(
    `SELECT s.wallet_id,
            s.enabled, s.amount_wei, s.last_fired_cycle,
            s.lgns_enabled, s.lgns_amount, s.lgns_last_fired_cycle,
            w.id, w.user_id, w.address, w.kind, w.ciphertext, w.iv, w.tag
       FROM watch_settings s
       JOIN wallets w ON w.id = s.wallet_id
      WHERE w.kind = 'key' AND (s.enabled = true OR s.lgns_enabled = true)
      ORDER BY s.wallet_id`
  );
  return rows;
}

/** Atomically claim this 04:00/16:00 supply window for one wallet's DAI watcher. */
export async function claimWatchCycle(pool, walletId, cycleKey) {
  const { rowCount } = await pool.query(
    `UPDATE watch_settings
        SET last_fired_cycle = $2
      WHERE wallet_id = $1
        AND enabled = true
        AND last_fired_cycle IS DISTINCT FROM $2`,
    [walletId, cycleKey]
  );
  return rowCount > 0;
}

/** Release the DAI claim so a failed preflight attempt can retry the same cycle. */
export async function clearWatchCycleClaim(pool, walletId, cycleKey) {
  await pool.query(
    "UPDATE watch_settings SET last_fired_cycle = NULL WHERE wallet_id = $1 AND last_fired_cycle = $2",
    [walletId, cycleKey]
  );
}

/** Atomically claim this 04:00/16:00 supply window for one wallet's LGNS watcher. */
export async function claimLgnsWatchCycle(pool, walletId, cycleKey) {
  const { rowCount } = await pool.query(
    `UPDATE watch_settings
        SET lgns_last_fired_cycle = $2
      WHERE wallet_id = $1
        AND lgns_enabled = true
        AND lgns_last_fired_cycle IS DISTINCT FROM $2`,
    [walletId, cycleKey]
  );
  return rowCount > 0;
}

/** Release the LGNS claim so a failed preflight attempt can retry the same cycle. */
export async function clearLgnsWatchCycleClaim(pool, walletId, cycleKey) {
  await pool.query(
    "UPDATE watch_settings SET lgns_last_fired_cycle = NULL WHERE wallet_id = $1 AND lgns_last_fired_cycle = $2",
    [walletId, cycleKey]
  );
}

export async function recordWatchRun(
  pool,
  { userId, walletId, kind = "dai", cycleKey, amountWei, status, txHash = null, approveHash = null, error = null }
) {
  const { rows } = await pool.query(
    `INSERT INTO watch_runs (user_id, wallet_id, kind, cycle_key, amount_wei, status, tx_hash, approve_hash, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, created_at`,
    [userId, walletId, kind, cycleKey, amountWei, status, txHash, approveHash, error]
  );
  return rows[0];
}

export async function getRecentWatchRuns(pool, walletId, limit = 10, kind = null) {
  const { rows } = await pool.query(
    `SELECT id, kind, cycle_key, amount_wei, status, tx_hash, approve_hash, error, created_at
       FROM watch_runs
      WHERE wallet_id = $1
        AND ($3::text IS NULL OR kind = $3::text)
      ORDER BY created_at DESC
      LIMIT $2`,
    [walletId, Math.min(50, Math.max(1, limit)), kind]
  );
  return rows;
}
