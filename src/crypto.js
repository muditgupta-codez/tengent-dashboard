import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** scrypt password hashing (salt + 64-byte derived key). */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return { salt: salt.toString("hex"), hash: hash.toString("hex") };
}

export function verifyPassword(password, saltHex, hashHex) {
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, salt, expected.length, { N: 16384, r: 8, p: 1 });
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

/** Session tokens are random; only their sha256 is stored. */
export function newSessionToken() {
  return crypto.randomBytes(32).toString("base64url");
}
export function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

let masterKeyCache = null;

/**
 * 32-byte key for encrypting imported wallet keys at rest.
 * Comes from WALLET_MASTER_KEY (64 hex chars). If absent in dev, a key is
 * generated into data/master.key — never do that in production, because
 * losing it makes every stored wallet key unrecoverable.
 */
export function getMasterKey(dataDir) {
  if (masterKeyCache) return masterKeyCache;

  const env = (process.env.WALLET_MASTER_KEY || "").trim();
  if (env) {
    if (!/^[0-9a-fA-F]{64}$/.test(env)) {
      throw new Error("WALLET_MASTER_KEY must be 32 bytes of hex (64 characters).");
    }
    masterKeyCache = Buffer.from(env, "hex");
    return masterKeyCache;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("WALLET_MASTER_KEY is required in production.");
  }
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, "master.key");
  if (!existsSync(file)) {
    writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
    console.warn(`[warn] WALLET_MASTER_KEY not set — generated ${file}`);
  }
  const hex = readFileSync(file, "utf8").trim();
  masterKeyCache = Buffer.from(hex, "hex");
  return masterKeyCache;
}

/** AES-256-GCM. Returns base64 ciphertext plus hex iv/tag. */
export function encryptSecret(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    ciphertext: ct.toString("base64"),
    iv: iv.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
  };
}

export function decryptSecret({ ciphertext, iv, tag }, key) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "hex"));
  decipher.setAuthTag(Buffer.from(tag, "hex"));
  const pt = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]);
  return pt.toString("utf8");
}
