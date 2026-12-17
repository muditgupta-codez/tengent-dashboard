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

    -- One wallet per user, enforced in the database itself.
    CREATE TABLE IF NOT EXISTS wallets (
      id          BIGSERIAL PRIMARY KEY,
      user_id     BIGINT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      address     TEXT NOT NULL UNIQUE,
      kind        TEXT NOT NULL CHECK (kind IN ('key', 'watch')),
      ciphertext  TEXT,
      iv          TEXT,
      tag         TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- Per-account background watchers. The *_last_fired_cycle columns hold the
    -- supply window (12-hour window starting 04:00 or 16:00 UTC) already claimed,
    -- so a wallet can fire each watcher at most once per supply window.
    CREATE TABLE IF NOT EXISTS watch_settings (
      user_id               BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      enabled               BOOLEAN NOT NULL DEFAULT false,
      amount_wei            TEXT NOT NULL DEFAULT '0',
      last_fired_cycle      TEXT,
      lgns_enabled          BOOLEAN NOT NULL DEFAULT false,
      lgns_amount           TEXT NOT NULL DEFAULT '0',
      lgns_last_fired_cycle TEXT,
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    ALTER TABLE watch_settings
      ADD COLUMN IF NOT EXISTS lgns_enabled BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS lgns_amount TEXT NOT NULL DEFAULT '0',
      ADD COLUMN IF NOT EXISTS lgns_last_fired_cycle TEXT;

    CREATE TABLE IF NOT EXISTS watch_runs (
      id           BIGSERIAL PRIMARY KEY,
      user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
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
      ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'dai';

    CREATE INDEX IF NOT EXISTS watch_runs_user_idx ON watch_runs (user_id, created_at DESC);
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

export async function getWalletForUser(pool, userId) {
  const { rows } = await pool.query(
    `SELECT id, user_id, address, kind, ciphertext, iv, tag, created_at
       FROM wallets WHERE user_id = $1`,
    [userId]
  );
  return rows[0] || null;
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

export async function deleteWalletForUser(pool, userId) {
  const { rowCount } = await pool.query("DELETE FROM wallets WHERE user_id = $1", [userId]);
  return rowCount;
}

// ─── Background watcher ───────────────────────────────────────────────────────

const WATCH_COLS =
  "user_id, enabled, amount_wei, last_fired_cycle, lgns_enabled, lgns_amount, lgns_last_fired_cycle, updated_at";

export async function getWatchSettings(pool, userId) {
  const { rows } = await pool.query(
    `SELECT ${WATCH_COLS} FROM watch_settings WHERE user_id = $1`,
    [userId]
  );
  return rows[0] || null;
}

export async function upsertWatchSettings(pool, userId, { kind = "dai", enabled, amountWei }) {
  const isLgns = kind === "lgns";
  const enabledCol = isLgns ? "lgns_enabled" : "enabled";
  const amountCol = isLgns ? "lgns_amount" : "amount_wei";
  const { rows } = await pool.query(
    `INSERT INTO watch_settings (user_id, ${enabledCol}, ${amountCol}, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (user_id) DO UPDATE
       SET ${enabledCol} = EXCLUDED.${enabledCol},
           ${amountCol} = EXCLUDED.${amountCol},
           updated_at = now()
     RETURNING ${WATCH_COLS}`,
    [userId, enabled, amountWei]
  );
  return rows[0];
}

export async function deleteWatchSettingsForUser(pool, userId) {
  await pool.query("DELETE FROM watch_settings WHERE user_id = $1", [userId]);
}

/** Accounts with at least one watcher enabled and a signing wallet. */
export async function listEnabledWatchers(pool) {
  const { rows } = await pool.query(
    `SELECT s.user_id,
            s.enabled, s.amount_wei, s.last_fired_cycle,
            s.lgns_enabled, s.lgns_amount, s.lgns_last_fired_cycle,
            w.id, w.address, w.kind, w.ciphertext, w.iv, w.tag
       FROM watch_settings s
       JOIN wallets w ON w.user_id = s.user_id
      WHERE w.kind = 'key' AND (s.enabled = true OR s.lgns_enabled = true)
      ORDER BY s.user_id`
  );
  return rows;
}

/** Atomically claim this 04:00/16:00 supply window for one account's DAI watcher. */
export async function claimWatchCycle(pool, userId, cycleKey) {
  const { rowCount } = await pool.query(
    `UPDATE watch_settings
        SET last_fired_cycle = $2
      WHERE user_id = $1
        AND enabled = true
        AND last_fired_cycle IS DISTINCT FROM $2`,
    [userId, cycleKey]
  );
  return rowCount > 0;
}

/** Release the DAI claim so a failed preflight attempt can retry the same cycle. */
export async function clearWatchCycleClaim(pool, userId, cycleKey) {
  await pool.query(
    "UPDATE watch_settings SET last_fired_cycle = NULL WHERE user_id = $1 AND last_fired_cycle = $2",
    [userId, cycleKey]
  );
}

/** Atomically claim this 04:00/16:00 supply window for one account's LGNS watcher. */
export async function claimLgnsWatchCycle(pool, userId, cycleKey) {
  const { rowCount } = await pool.query(
    `UPDATE watch_settings
        SET lgns_last_fired_cycle = $2
      WHERE user_id = $1
        AND lgns_enabled = true
        AND lgns_last_fired_cycle IS DISTINCT FROM $2`,
    [userId, cycleKey]
  );
  return rowCount > 0;
}

/** Release the LGNS claim so a failed preflight attempt can retry the same cycle. */
export async function clearLgnsWatchCycleClaim(pool, userId, cycleKey) {
  await pool.query(
    "UPDATE watch_settings SET lgns_last_fired_cycle = NULL WHERE user_id = $1 AND lgns_last_fired_cycle = $2",
    [userId, cycleKey]
  );
}

export async function recordWatchRun(
  pool,
  { userId, kind = "dai", cycleKey, amountWei, status, txHash = null, approveHash = null, error = null }
) {
  const { rows } = await pool.query(
    `INSERT INTO watch_runs (user_id, kind, cycle_key, amount_wei, status, tx_hash, approve_hash, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, created_at`,
    [userId, kind, cycleKey, amountWei, status, txHash, approveHash, error]
  );
  return rows[0];
}

export async function getRecentWatchRuns(pool, userId, limit = 10, kind = null) {
  const { rows } = await pool.query(
    `SELECT id, kind, cycle_key, amount_wei, status, tx_hash, approve_hash, error, created_at
       FROM watch_runs
      WHERE user_id = $1
        AND ($3::text IS NULL OR kind = $3::text)
      ORDER BY created_at DESC
      LIMIT $2`,
    [userId, Math.min(50, Math.max(1, limit)), kind]
  );
  return rows;
}
