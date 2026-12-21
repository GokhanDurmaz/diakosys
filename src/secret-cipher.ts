/**
 * Encryption at rest for provider credentials.
 *
 * The model registry stores provider API keys in the SQLite database. The
 * database file (and any copy of it) is sensitive, so stored keys are
 * encrypted with AES-256-GCM before they reach disk. The 32-byte key lives in
 * a separate file — `~/.config/diakosys/secret.key`, created with mode 0600 —
 * so filesystem permissions keep the key apart from the data.
 *
 * Threat model: this protects the database file against casual exposure (a
 * copied or leaked .db file does not carry usable credentials). It is NOT
 * protection against an attacker who already has the user's account, who
 * could read both files; OS keychain integration is a future hardening step.
 *
 * Stored format: `enc:v1:` + base64(iv[12] || authTag[16] || ciphertext).
 * Values without the prefix are legacy plaintext: `decryptSecret` passes them
 * through unchanged and the next registry write upgrades them, so the rollout
 * needs no forced database rewrite.
 *
 * Nothing in this module logs key material or plaintext; error messages name
 * the problem, never the secret.
 */

import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const KEY_FILE_DIR = ".config/diakosys";
const KEY_FILE_NAME = "secret.key";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const PREFIX = "enc:v1:";

/** Resolved path → key, so a rewritten HOME (tests) gets its own key. */
const keyCache = new Map<string, Buffer>();

/** Absolute path of the secret key file, resolved against the caller's HOME. */
export function secretKeyPath(): string {
  const home = process.env.HOME ?? ".";
  return path.join(home, KEY_FILE_DIR, KEY_FILE_NAME);
}

function loadKey(): Buffer {
  const keyPath = secretKeyPath();
  const cached = keyCache.get(keyPath);
  if (cached !== undefined) return cached;

  if (fs.existsSync(keyPath)) {
    const key = fs.readFileSync(keyPath);
    if (key.length !== KEY_BYTES) {
      throw new Error(
        `secret key file ${keyPath} is unusable: expected ${KEY_BYTES} bytes, found ${key.length}`,
      );
    }
    // Enforce the owner-only permission even on a file created earlier by an
    // older version or a hand-copy; best-effort on filesystems without modes.
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // A read-only or exotic filesystem keeps working with the key it has.
    }
    keyCache.set(keyPath, key);
    return key;
  }

  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const key = randomBytes(KEY_BYTES);
  try {
    fs.writeFileSync(keyPath, key, { mode: 0o600, flag: "wx" });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") throw err;
    // Another process won the create race; use the key it wrote.
    const raced = fs.readFileSync(keyPath);
    if (raced.length !== KEY_BYTES) {
      throw new Error(
        `secret key file ${keyPath} is unusable: expected ${KEY_BYTES} bytes, found ${raced.length}`,
      );
    }
    keyCache.set(keyPath, raced);
    return raced;
  }
  keyCache.set(keyPath, key);
  return key;
}

/**
 * Encrypt a credential for storage. Empty input stays empty (there is nothing
 * to protect); callers that store "no key" persist SQL NULL instead.
 */
export function encryptSecret(plaintext: string): string {
  if (plaintext === "") return plaintext;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", loadKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

/**
 * Decrypt a stored value. `enc:v1:` values are decrypted with the key file;
 * legacy plaintext (no prefix) passes through unchanged so existing rows keep
 * working until their next write upgrades them.
 */
export function decryptSecret(stored: string): string {
  if (!stored.startsWith(PREFIX)) return stored;
  const raw = Buffer.from(stored.slice(PREFIX.length), "base64");
  if (raw.length < IV_BYTES + AUTH_TAG_BYTES + 1) {
    throw new Error("stored credential is corrupt: truncated encrypted payload");
  }
  try {
    const iv = raw.subarray(0, IV_BYTES);
    const tag = raw.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES);
    const ciphertext = raw.subarray(IV_BYTES + AUTH_TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", loadKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // Never include the stored value, the key, or the ciphertext in the error.
    throw new Error("stored credential could not be decrypted (key mismatch or corrupt payload)");
  }
}