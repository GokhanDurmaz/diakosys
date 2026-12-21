/**
 * Secret cipher tests: encrypt/decrypt round-trip, stored format, key file
 * permissions, legacy plaintext passthrough, tamper detection, and key
 * separation between HOMEs. Every test runs under an isolated HOME so the
 * developer's real key file is never touched.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, decryptSecret, secretKeyPath } from "../src/secret-cipher.ts";

const ISOLATED_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-cipher-home-"));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = ISOLATED_HOME;
after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(ISOLATED_HOME, { recursive: true, force: true });
});

/** A fresh HOME with its own key file, for key-separation scenarios. */
function freshHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "diakosys-cipher-alt-"));
}

void test("empty input stays empty; non-empty input round-trips", () => {
  assert.equal(encryptSecret(""), "");
  assert.equal(decryptSecret(""), "");

  const secret = "sk-AbCdEf1234567890";
  const stored = encryptSecret(secret);
  assert.ok(stored.startsWith("enc:v1:"), "stored value carries the version prefix");
  assert.notEqual(stored, secret, "stored value is not the plaintext");
  assert.equal(decryptSecret(stored), secret);
});

void test("the key file is created with owner-only permissions", () => {
  assert.equal(secretKeyPath(), path.join(ISOLATED_HOME, ".config", "diakosys", "secret.key"));
  assert.ok(fs.existsSync(secretKeyPath()), "key file exists after first use");
  const mode = fs.statSync(secretKeyPath()).mode & 0o777;
  assert.equal(mode, 0o600, `key file mode is 0600, got 0${mode.toString(8)}`);
});

void test("legacy plaintext passes through untouched", () => {
  const legacy = "sk-legacy-plaintext-key";
  assert.equal(decryptSecret(legacy), legacy, "unprefixed values are returned as-is");
});

void test("a corrupted payload is rejected without leaking anything", () => {
  const secret = "sk-do-not-leak-me";
  const stored = encryptSecret(secret);
  // Chop the payload: base64 of iv+tag+ciphertext must stay well-formed-ish.
  const truncated = stored.slice(0, stored.length - 8);
  assert.throws(() => decryptSecret(truncated), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.ok(!err.message.includes(secret), "error message never contains the plaintext");
    return /corrupt|could not be decrypted/.test(err.message);
  });
  assert.throws(() => decryptSecret("enc:v1:!!!!not-base64"), Error);
});

void test("a wrong key cannot decrypt; the error names the problem, not the secret", () => {
  const secret = "sk-secret-under-test";
  const homeA = freshHome();
  const previousHome = process.env.HOME;
  process.env.HOME = homeA;
  let stored = "";
  try {
    stored = encryptSecret(secret);
  } finally {
    process.env.HOME = previousHome;
  }

  // A different HOME means a different key file: decryption must fail.
  const homeB = freshHome();
  process.env.HOME = homeB;
  try {
    assert.throws(() => decryptSecret(stored), (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(secret), "error never contains the plaintext");
      assert.ok(!err.message.includes(stored), "error never contains the stored payload");
      return err.message.includes("could not be decrypted");
    });
  } finally {
    process.env.HOME = previousHome;
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
});

void test("an unusable key file (wrong length) is reported, not used", () => {
  const home = freshHome();
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    fs.mkdirSync(path.join(home, ".config", "diakosys"), { recursive: true });
    fs.writeFileSync(path.join(home, ".config", "diakosys", "secret.key"), Buffer.from("short"));
    assert.throws(() => encryptSecret("sk-x"), /unusable|expected 32 bytes/);
  } finally {
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
