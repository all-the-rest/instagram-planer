/** #69: platform-neutral encrypted token file store (AES-256-GCM). */

import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppError } from "../src/core/errors.ts";
import {
  createTokenStore,
  EncryptedFileTokenStore,
  MacKeychainTokenStore,
  MemoryTokenStore,
  UnsupportedTokenStore,
  type StoredToken,
} from "../src/accounts/token-store.ts";
import {
  TOKEN_DECRYPT_FAILED_MESSAGE,
  TOKEN_KEY_LOCATION_MESSAGE,
  TOKEN_KEY_UNAVAILABLE_MESSAGE,
} from "../src/accounts/token-store-file.ts";

const SECRET = "secret-access-token-DO-NOT-LOG";

function sampleToken(accessToken = SECRET): StoredToken {
  return {
    accessToken,
    expiresAt: "2026-07-01T00:00:00.000Z",
    issuedAt: "2026-06-01T00:00:00.000Z",
    scopes: ["instagram_business_content_publish"],
    tokenType: "long_lived",
    refreshedAt: null,
  };
}

interface Fixture {
  root: string;
  dataDir: string;
  keyFile: string;
  store: EncryptedFileTokenStore;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "igplan-token-file-"));
  const dataDir = join(root, "data");
  const keyFile = join(root, "token.key");
  writeFileSync(keyFile, Buffer.alloc(32, 0x2a), { mode: 0o600 });
  return { root, dataDir, keyFile, store: new EncryptedFileTokenStore({ directory: dataDir, keyFile }) };
}

function cleanup(f: Fixture): void {
  rmSync(f.root, { recursive: true, force: true });
}

function tokenFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".json")).sort();
}

function onlyTokenFile(directory: string): string {
  const files = tokenFiles(directory);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.ok(file);
  return join(directory, file);
}

function envelopeOf(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function writeEnvelope(file: string, envelope: Record<string, unknown>): void {
  writeFileSync(file, `${JSON.stringify(envelope)}\n`, { mode: 0o600 });
}

function flipBase64Byte(value: unknown): string {
  assert.equal(typeof value, "string");
  const bytes = Buffer.from(value as string, "base64");
  bytes.writeUInt8(bytes.readUInt8(0) ^ 0xff, 0);
  return bytes.toString("base64");
}

function isConstantFailure(message: string): (error: unknown) => boolean {
  return (error: unknown) =>
    error instanceof AppError && error.code === "unavailable" && error.message === message;
}

test("encrypted file store round-trips and rewrites with a fresh nonce", async () => {
  const f = fixture();
  try {
    assert.equal(await f.store.get("ac_1"), null);
    await f.store.set("ac_1", sampleToken());
    assert.deepEqual(await f.store.get("ac_1"), sampleToken());

    const file = onlyTokenFile(f.dataDir);
    const first = envelopeOf(file);
    assert.deepEqual(Object.keys(first).sort(), ["alg", "ciphertext", "nonce", "tag", "v"]);
    assert.equal(first["v"], 1);
    assert.equal(first["alg"], "aes-256-gcm");

    await f.store.set("ac_1", sampleToken("rotated-token"));
    const second = envelopeOf(file);
    assert.notEqual(second["nonce"], first["nonce"]);
    assert.equal((await f.store.get("ac_1"))?.accessToken, "rotated-token");
  } finally {
    cleanup(f);
  }
});

test("tampered ciphertext, tag or unknown version fails closed", async () => {
  const f = fixture();
  try {
    for (const field of ["ciphertext", "tag"]) {
      await f.store.set("ac_1", sampleToken());
      const file = onlyTokenFile(f.dataDir);
      const envelope = envelopeOf(file);
      envelope[field] = flipBase64Byte(envelope[field]);
      writeEnvelope(file, envelope);
      await assert.rejects(f.store.get("ac_1"), isConstantFailure(TOKEN_DECRYPT_FAILED_MESSAGE));
    }

    await f.store.set("ac_1", sampleToken());
    const file = onlyTokenFile(f.dataDir);
    writeEnvelope(file, { ...envelopeOf(file), v: 2 });
    await assert.rejects(f.store.get("ac_1"), isConstantFailure(TOKEN_DECRYPT_FAILED_MESSAGE));

    writeFileSync(file, "not json");
    await assert.rejects(f.store.get("ac_1"), isConstantFailure(TOKEN_DECRYPT_FAILED_MESSAGE));
  } finally {
    cleanup(f);
  }
});

test("a wrong key never yields a token", async () => {
  const f = fixture();
  try {
    await f.store.set("ac_1", sampleToken());
    writeFileSync(f.keyFile, Buffer.alloc(32, 0x7f));
    await assert.rejects(f.store.get("ac_1"), isConstantFailure(TOKEN_DECRYPT_FAILED_MESSAGE));

    // Nothing was silently re-encrypted under the new key.
    writeFileSync(f.keyFile, Buffer.alloc(32, 0x2a));
    assert.deepEqual(await f.store.get("ac_1"), sampleToken());
  } finally {
    cleanup(f);
  }
});

test("missing or short key files fail closed and never create state", async () => {
  const f = fixture();
  try {
    rmSync(f.keyFile);
    assert.equal(await f.store.status(), "unsupported");
    // Only a missing token file means "no token"; the missing key itself is
    // reported for every operation that would need it.
    assert.equal(await f.store.get("ac_1"), null);
    await assert.rejects(f.store.set("ac_1", sampleToken()), isConstantFailure(TOKEN_KEY_UNAVAILABLE_MESSAGE));
    assert.equal(existsSync(f.dataDir), false);

    // An already stored token becomes unreadable when the key disappears.
    writeFileSync(f.keyFile, Buffer.alloc(32, 0x2a));
    await f.store.set("ac_1", sampleToken());
    rmSync(f.keyFile);
    await assert.rejects(f.store.get("ac_1"), isConstantFailure(TOKEN_KEY_UNAVAILABLE_MESSAGE));

    writeFileSync(f.keyFile, Buffer.alloc(31, 1));
    assert.equal(await f.store.status(), "unsupported");
    await assert.rejects(f.store.get("ac_1"), isConstantFailure(TOKEN_KEY_UNAVAILABLE_MESSAGE));
    await assert.rejects(f.store.set("ac_1", sampleToken()), isConstantFailure(TOKEN_KEY_UNAVAILABLE_MESSAGE));
  } finally {
    cleanup(f);
  }
});

test("a token file copied to another account does not decrypt (AAD)", async () => {
  const f = fixture();
  try {
    await f.store.set("ac_a", sampleToken());
    const source = onlyTokenFile(f.dataDir);
    const target = join(
      f.dataDir,
      `token-${createHash("sha256").update("ac_b", "utf8").digest("hex")}.json`,
    );
    copyFileSync(source, target);
    await assert.rejects(f.store.get("ac_b"), isConstantFailure(TOKEN_DECRYPT_FAILED_MESSAGE));
    assert.deepEqual(await f.store.get("ac_a"), sampleToken());
  } finally {
    cleanup(f);
  }
});

test("token directory is 0700 and token files are 0600", async () => {
  const f = fixture();
  try {
    // A pre-existing, too-open directory is tightened on write.
    mkdirSync(f.dataDir, { recursive: true, mode: 0o755 });
    await f.store.set("ac_1", sampleToken());
    assert.equal(statSync(f.dataDir).mode & 0o777, 0o700);
    assert.equal(statSync(onlyTokenFile(f.dataDir)).mode & 0o777, 0o600);
  } finally {
    cleanup(f);
  }
});

test("no account id or plaintext token reaches the disk", async () => {
  const f = fixture();
  try {
    await f.store.set("ac_private", sampleToken());
    const names = readdirSync(f.dataDir);
    assert.equal(names.some((name) => name.includes("ac_private")), false);
    assert.deepEqual(names, [
      `token-${createHash("sha256").update("ac_private", "utf8").digest("hex")}.json`,
    ]);
    const raw = readFileSync(onlyTokenFile(f.dataDir), "utf8");
    for (const plaintext of [SECRET, "accessToken", "ac_private", "instagram_business_content_publish"]) {
      assert.equal(raw.includes(plaintext), false);
    }
  } finally {
    cleanup(f);
  }
});

test("delete is idempotent", async () => {
  const f = fixture();
  try {
    await f.store.set("ac_1", sampleToken());
    await f.store.delete("ac_1");
    assert.equal(await f.store.get("ac_1"), null);
    await f.store.delete("ac_1"); // no throw
  } finally {
    cleanup(f);
  }
});

test("a key file inside the token directory is refused", () => {
  const f = fixture();
  try {
    assert.throws(
      () => new EncryptedFileTokenStore({ directory: f.dataDir, keyFile: join(f.dataDir, "token.key") }),
      (error: unknown) => error instanceof AppError && error.message === TOKEN_KEY_LOCATION_MESSAGE,
    );
    assert.doesNotThrow(
      () => new EncryptedFileTokenStore({ directory: f.dataDir, keyFile: join(f.root, "data.key") }),
    );
  } finally {
    cleanup(f);
  }
});

test("createTokenStore keeps its platform rules", () => {
  const f = fixture();
  try {
    const encryptedFile = { directory: f.dataDir, keyFile: f.keyFile };
    assert.ok(createTokenStore("auto", { platform: "linux", encryptedFile }) instanceof EncryptedFileTokenStore);
    assert.ok(createTokenStore("auto", { platform: "linux" }) instanceof UnsupportedTokenStore);
    assert.ok(createTokenStore("unsupported", { platform: "linux", encryptedFile }) instanceof UnsupportedTokenStore);
    assert.ok(createTokenStore("memory", { platform: "linux", encryptedFile }) instanceof MemoryTokenStore);
    // macOS keeps the Keychain even when a file key is configured.
    assert.ok(createTokenStore("auto", { platform: "darwin", encryptedFile }) instanceof MacKeychainTokenStore);
  } finally {
    cleanup(f);
  }
});
