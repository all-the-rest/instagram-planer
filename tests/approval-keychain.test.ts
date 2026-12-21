import { strict as assert } from "node:assert";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import {
  APPROVAL_KEYCHAIN_ACCOUNT,
  APPROVAL_KEYCHAIN_MARKER,
  approvalKeychainMarkerPath,
  approvalKeychainService,
  KeychainApprovalSigner,
  type KeychainExec,
} from "../src/approval/keychain-signer.ts";
import { loadApprovalSigner } from "../src/approval/signer-factory.ts";
import { fingerprintOfPublicKey, verifyWithPublicKey } from "../src/approval/signer.ts";
import { archivedPublicPath } from "../src/approval/signer-archive.ts";

const NOT_FOUND = "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.";

function withDataDir(fn: (dataDir: string) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), "igplan-kc-signer-"));
  try {
    fn(dataDir);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function pemKey(): string {
  return generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function notFound(): never {
  throw Object.assign(new Error("not found"), { stderr: NOT_FOUND });
}

function marker(dataDir: string): string {
  return join(dataDir, "keys", APPROVAL_KEYCHAIN_MARKER);
}

function writeMarker(dataDir: string, label: string): void {
  mkdirSync(join(dataDir, "keys"), { recursive: true });
  writeFileSync(marker(dataDir), label, { mode: 0o644 });
}

function fakeExec(handlers: {
  find: () => string;
  add?: (args: string[]) => void;
}): { exec: KeychainExec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: KeychainExec = (_file, args) => {
    calls.push(args);
    if (args[0] === "find-generic-password") return { stdout: handlers.find(), stderr: "" };
    handlers.add?.(args);
    return { stdout: "", stderr: "" };
  };
  return { exec, calls };
}

const darwinOnly = { skip: process.platform !== "darwin" };

test("imports the file key into the keychain, then removes the plain key", () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    const plain = join(dataDir, "keys", "approval.key.pem");
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    const pem = pemKey();
    writeFileSync(plain, pem, { mode: 0o600 });
    const original = fingerprintOfPublicKey(
      createPublicKey(pem).export({ type: "spki", format: "pem" }).toString(),
    );
    let added: string[] = [];
    const { exec } = fakeExec({ find: notFound, add: (args) => { added = args; } });
    const signer = KeychainApprovalSigner.loadOrCreate(config, exec);
    assert.equal(signer.kind, "keychain-prompt");
    assert.equal(signer.capabilities.userPresence, true);
    assert.equal(signer.fingerprint, original);
    // -T "" removes the creator's default trust; -A must never appear.
    assert.equal(added[added.indexOf("-T") + 1], "");
    assert.ok(!added.includes("-A"));
    assert.ok(added.includes(approvalKeychainService(dataDir)));
    assert.ok(added.includes(APPROVAL_KEYCHAIN_ACCOUNT));
    assert.equal(existsSync(plain), false);
    const payload = JSON.stringify({ v: 1, draftId: "d", revision: 0 });
    assert.equal(verifyWithPublicKey(payload, signer.sign(payload), signer.publicKeyPem), true);
    assert.ok(existsSync(archivedPublicPath(dataDir, signer.fingerprint)));
    // The marker binds the item's label, not just its existence.
    assert.equal(existsSync(approvalKeychainMarkerPath(dataDir)), true);
  });
});

test("migration refuses a group/world-readable plain key instead of importing it", { skip: process.platform === "win32" }, () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    const plain = join(dataDir, "keys", "approval.key.pem");
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    writeFileSync(plain, pemKey(), { mode: 0o644 });
    chmodSync(plain, 0o644); // the create mode is masked by umask
    let added = false;
    const { exec } = fakeExec({ find: notFound, add: () => { added = true; } });
    assert.throws(
      () => KeychainApprovalSigner.loadOrCreate(config, exec),
      (error: unknown) => error instanceof AppError && error.code === "unavailable",
    );
    // Nothing was imported and the too-open key is left for the operator.
    assert.equal(added, false);
    assert.equal(existsSync(plain), true);
  });
});

test("keychain items are namespaced per data directory", () => {
  withDataDir((first) => {
    withDataDir((second) => {
      assert.notEqual(approvalKeychainService(first), approvalKeychainService(second));
    });
  });
});

test("a later run reads the confirmed item and cleans a lingering plain key", () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    const plain = join(dataDir, "keys", "approval.key.pem");
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    writeFileSync(plain, pemKey(), { mode: 0o600 });
    const pem = pemKey();
    const label = `keychain-prompt:${fingerprintOfPublicKey(
      createPublicKey(pem).export({ type: "spki", format: "pem" }).toString(),
    )}`;
    writeMarker(dataDir, label);
    const { exec, calls } = fakeExec({
      find: () => pem,
      add: () => { throw new Error("must not add"); },
    });
    const signer = KeychainApprovalSigner.loadOrCreate(config, exec);
    assert.equal(signer.label, label);
    assert.ok(calls.every((args) => args[0] === "find-generic-password"));
    // A crash between import and delete must not leave the plain key forever.
    assert.equal(existsSync(plain), false);
  });
});

test("a corrupt keychain item fails closed and keeps the plain key", () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    const plain = join(dataDir, "keys", "approval.key.pem");
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    writeFileSync(plain, pemKey(), { mode: 0o600 });
    writeMarker(dataDir, "keychain-prompt:whatever");
    const { exec } = fakeExec({ find: () => "not a pem" });
    assert.throws(
      () => KeychainApprovalSigner.loadOrCreate(config, exec),
      (error: unknown) => error instanceof AppError && error.code === "unavailable",
    );
    assert.equal(existsSync(plain), true);
  });
});

test("a marker whose label does not match the item fails closed", () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    writeMarker(dataDir, "keychain-prompt:different");
    const { exec } = fakeExec({ find: () => pemKey() });
    assert.throws(
      () => KeychainApprovalSigner.loadOrCreate(config, exec),
      (error: unknown) => error instanceof AppError && error.code === "unavailable",
    );
  });
});

test("a dismissed or timed-out confirmation fails closed without creating anything", () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    const plain = join(dataDir, "keys", "approval.key.pem");
    writeFileSync(plain, pemKey(), { mode: 0o600 });
    let addCalls = 0;
    let observedTimeout = 0;
    const exec: KeychainExec = (_file, args, timeoutMs) => {
      observedTimeout = timeoutMs;
      if (args[0] === "add-generic-password") addCalls += 1;
      throw Object.assign(new Error("timed out"), { stderr: "command timed out" });
    };
    assert.throws(
      () => KeychainApprovalSigner.loadOrCreate(config, exec),
      (error: unknown) => error instanceof AppError && error.code === "unavailable",
    );
    assert.equal(addCalls, 0);
    assert.equal(observedTimeout, 120_000);
    // A failed confirmation must never destroy or import the plain key.
    assert.equal(existsSync(plain), true);
    assert.equal(existsSync(marker(dataDir)), false);
  });
});

test("creates a fresh key when neither an item nor a file key exists", () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    let addedPem = "";
    const { exec } = fakeExec({
      find: notFound,
      add: (args) => { addedPem = args[args.indexOf("-w") + 1] as string; },
    });
    const signer = KeychainApprovalSigner.loadOrCreate(config, exec);
    assert.match(addedPem, /BEGIN PRIVATE KEY/);
    const payload = "payload";
    assert.equal(verifyWithPublicKey(payload, signer.sign(payload), signer.publicKeyPem), true);
  });
});

test("a malformed file key is rejected before it is stored or deleted", () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    const plain = join(dataDir, "keys", "approval.key.pem");
    mkdirSync(join(dataDir, "keys"), { recursive: true });
    writeFileSync(plain, "not a pem", { mode: 0o600 });
    let addCalls = 0;
    const { exec } = fakeExec({ find: notFound, add: () => { addCalls += 1; } });
    assert.throws(
      () => KeychainApprovalSigner.loadOrCreate(config, exec),
      (error: unknown) => error instanceof AppError && error.code === "unavailable",
    );
    assert.equal(addCalls, 0);
    assert.equal(existsSync(plain), true);
  });
});

test("the factory fails closed when the marker exists but the item is gone", darwinOnly, () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    writeMarker(dataDir, "keychain-prompt:whatever");
    const { exec } = fakeExec({ find: notFound });
    assert.throws(
      () => loadApprovalSigner(config, { exec }),
      (error: unknown) => error instanceof AppError && error.code === "unavailable",
    );
  });
});

test("the factory refuses an item without a marker unless the operator opts in", darwinOnly, () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    const pem = pemKey();
    // The attribute query ignores stdout; a successful find means "exists".
    const { exec } = fakeExec({ find: () => pem });
    assert.throws(
      () => loadApprovalSigner(config, { exec }),
      (error: unknown) => error instanceof AppError && error.code === "unavailable",
    );
    const signer = loadApprovalSigner(config, { exec, enableKeychain: true });
    assert.equal(signer.kind, "keychain-prompt");
    // Adoption must write the marker, or the next run without the opt-in
    // would refuse the item it just adopted.
    assert.ok(existsSync(approvalKeychainMarkerPath(dataDir)));
    assert.equal(loadApprovalSigner(config, { exec }).kind, "keychain-prompt");
  });
});

test("the factory prefers the keychain once marked", darwinOnly, () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    writeMarker(dataDir, "keychain-prompt:whatever");
    const { exec } = fakeExec({ find: () => pemKey() });
    // The marker label does not match, so the read fails closed: the factory
    // never falls back to a file key just because the item is unusable.
    assert.throws(() => loadApprovalSigner(config, { exec }));
  });
});

test("the factory falls back to the file key only when nothing exists", darwinOnly, () => {
  withDataDir((dataDir) => {
    const config = resolveConfig({ dataDir, create: true });
    const { exec } = fakeExec({ find: notFound });
    const signer = loadApprovalSigner(config, { exec });
    assert.equal(signer.kind, "local-key");
  });
});
