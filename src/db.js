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
