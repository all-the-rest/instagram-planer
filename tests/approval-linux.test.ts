/** #69: the file approval signer is the Linux default and fails closed safely. */

import { strict as assert } from "node:assert";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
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
import {
  APPROVAL_KEY_MISSING_MESSAGE,
  APPROVAL_KEY_PERMISSIONS_MESSAGE,
  APPROVAL_KEY_UNAVAILABLE_MESSAGE,
  FileKeyStore,
} from "../src/approval/keystore.ts";
import { approvalKeychainMarkerPath, type KeychainExec } from "../src/approval/keychain-signer.ts";
import { loadApprovalSigner } from "../src/approval/signer-factory.ts";
import { fingerprintOfPublicKey, verifyWithPublicKey } from "../src/approval/signer.ts";
import { resolveConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";

interface Fixture {
  root: string;
  dataDir: string;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "igplan-approval-linux-"));
  return { root, dataDir: join(root, "data") };
}

function cleanup(f: Fixture): void {
  rmSync(f.root, { recursive: true, force: true });
}

function keyPath(f: Fixture): string {
  return join(f.dataDir, "keys", "approval.key.pem");
}

function isFailure(message: string): (error: unknown) => boolean {
  return (error: unknown) =>
    error instanceof AppError && error.code === "unavailable" && error.message === message;
}

const PAYLOAD = JSON.stringify({ v: 1, draftId: "draft", revision: 3 });

test("the file signer round-trips sign/verify and reuses the same key", () => {
  const f = fixture();
  try {
    const signer = FileKeyStore.fromDataDir(f.dataDir);
    assert.equal(signer.kind, "local-key");
    assert.equal(signer.label, `local-key:${signer.fingerprint}`);
    assert.deepEqual(signer.capabilities, { userPresence: false, exportable: true });
    assert.equal(Object.isFrozen(signer.capabilities), true);
    assert.equal(verifyWithPublicKey(PAYLOAD, signer.sign(PAYLOAD), signer.publicKeyPem), true);

    // A second process reads the same key instead of generating another one.
    const second = FileKeyStore.fromDataDir(f.dataDir);
    assert.equal(second.fingerprint, signer.fingerprint);
    assert.equal(verifyWithPublicKey(PAYLOAD, second.sign(PAYLOAD), signer.publicKeyPem), true);

    const keysDir = join(f.dataDir, "keys");
    assert.equal(statSync(keysDir).mode & 0o777, 0o700);
    assert.equal(statSync(keyPath(f)).mode & 0o777, 0o600);
    // The atomic first write leaves no temporary file behind.
    assert.deepEqual(readdirSync(keysDir).filter((name) => name.startsWith(".tmp-")), []);
    // Only the public half is archived.
    assert.ok(existsSync(join(keysDir, "approval.pub.pem")));
    assert.ok(existsSync(join(keysDir, "approval.signer")));
  } finally {
    cleanup(f);
  }
});

test("a group/world-readable key is refused, never silently chmodded", () => {
  const f = fixture();
  try {
    FileKeyStore.fromDataDir(f.dataDir);
    const before = readFileSync(keyPath(f), "utf8");
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      chmodSync(keyPath(f), mode);
      assert.throws(
        () => FileKeyStore.fromDataDir(f.dataDir),
        isFailure(APPROVAL_KEY_PERMISSIONS_MESSAGE),
        mode.toString(8),
      );
      assert.equal(statSync(keyPath(f)).mode & 0o777, mode, "the mode is left untouched");
      assert.equal(readFileSync(keyPath(f), "utf8"), before);
    }
    // A private mode without group/world bits is accepted again.
    chmodSync(keyPath(f), 0o400);
    assert.doesNotThrow(() => FileKeyStore.fromDataDir(f.dataDir));
  } finally {
    cleanup(f);
  }
});

test("a key file owned by another user is refused", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  const original = process.getuid;
  try {
    FileKeyStore.fromDataDir(f.dataDir);
    process.getuid = () => (original?.() ?? 0) + 4242;
    assert.throws(
      () => FileKeyStore.fromDataDir(f.dataDir),
      isFailure(APPROVAL_KEY_PERMISSIONS_MESSAGE),
    );
  } finally {
    if (original === undefined) delete process.getuid;
    else process.getuid = original;
    cleanup(f);
  }
});

test("a missing key with a recorded signer fails closed and is not recreated", () => {
  const f = fixture();
  try {
    FileKeyStore.fromDataDir(f.dataDir);
    rmSync(keyPath(f));
    assert.throws(
      () => FileKeyStore.fromDataDir(f.dataDir),
      isFailure(APPROVAL_KEY_MISSING_MESSAGE),
    );
    assert.equal(existsSync(keyPath(f)), false, "no replacement identity is minted");
    assert.equal(existsSync(join(f.dataDir, "keys", "approval.pub.pem")), true, "the archive is intact");
  } finally {
    cleanup(f);
  }
});

test("an existing but malformed key is never overwritten", () => {
  const f = fixture();
  try {
    FileKeyStore.fromDataDir(f.dataDir);
    writeFileSync(keyPath(f), "not a pem", { mode: 0o600 });
    assert.throws(
      () => FileKeyStore.fromDataDir(f.dataDir),
      isFailure(APPROVAL_KEY_UNAVAILABLE_MESSAGE),
    );
    assert.equal(readFileSync(keyPath(f), "utf8"), "not a pem");
  } finally {
    cleanup(f);
  }
});

test("a flipped signature, changed payload or wrong key never verifies", () => {
  const f = fixture();
  const other = fixture();
  try {
    const signer = FileKeyStore.fromDataDir(f.dataDir);
    const signature = signer.sign(PAYLOAD);
    const flipped = `${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}`;
    assert.equal(verifyWithPublicKey(PAYLOAD, flipped, signer.publicKeyPem), false);
    assert.equal(verifyWithPublicKey(`${PAYLOAD} `, signature, signer.publicKeyPem), false);
    const stranger = FileKeyStore.fromDataDir(other.dataDir);
    assert.equal(verifyWithPublicKey(PAYLOAD, signature, stranger.publicKeyPem), false);
  } finally {
    cleanup(f);
    cleanup(other);
  }
});

test("the factory selects the Keychain only on macOS and the file key elsewhere", () => {
  // A non-macOS host ignores the macOS opt-in and never runs `security`.
  const linux = fixture();
  try {
    let calls = 0;
    const never: KeychainExec = () => {
      calls += 1;
      throw new Error("security must not run on Linux");
    };
    const signer = loadApprovalSigner(resolveConfig({ dataDir: linux.dataDir }), {
      platform: "linux",
      exec: never,
      enableKeychain: true,
    });
    assert.equal(signer.kind, "local-key");
    assert.equal(calls, 0);
    assert.equal(verifyWithPublicKey(PAYLOAD, signer.sign(PAYLOAD), signer.publicKeyPem), true);
  } finally {
    cleanup(linux);
  }

  // macOS without a Keychain item keeps the file key ...
  const mac = fixture();
  try {
    const notFound: KeychainExec = () => {
      throw Object.assign(new Error("not found"), {
        stderr: "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.",
      });
    };
    const config = resolveConfig({ dataDir: mac.dataDir });
    assert.equal(loadApprovalSigner(config, { platform: "darwin", exec: notFound }).kind, "local-key");

    // ... and a recorded marker makes the Keychain authoritative.
    const privatePem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicPem = createPublicKey(privatePem).export({ type: "spki", format: "pem" }).toString();
    mkdirSync(join(mac.dataDir, "keys"), { recursive: true });
    writeFileSync(
      approvalKeychainMarkerPath(mac.dataDir),
      `keychain-prompt:${fingerprintOfPublicKey(publicPem)}`,
      { mode: 0o644 },
    );
    const keychainExec: KeychainExec = (_file, args) =>
      args[0] === "find-generic-password" ? { stdout: privatePem, stderr: "" } : { stdout: "", stderr: "" };
    assert.equal(loadApprovalSigner(config, { platform: "darwin", exec: keychainExec }).kind, "keychain-prompt");
  } finally {
    cleanup(mac);
  }
});

test("constant approval error messages contain no path or key material", () => {
  const messages = [
    APPROVAL_KEY_UNAVAILABLE_MESSAGE,
    APPROVAL_KEY_PERMISSIONS_MESSAGE,
    APPROVAL_KEY_MISSING_MESSAGE,
  ];
  for (const message of messages) {
    assert.doesNotMatch(message, /BEGIN|PRIVATE KEY|PEM|\/tmp|\/Users/u);
  }
});
