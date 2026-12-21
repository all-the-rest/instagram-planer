import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AppError } from "../src/core/errors.ts";
import {
  BWRAP_ENV,
  buildBubblewrapCommand,
  CHILD_SANDBOX_ENV,
  isWithin,
  MASKED_HOST_PATHS,
  resolveBwrapPath,
  wrapChildCommand,
} from "../src/transport/sandbox.ts";

const node = "/usr/bin/node";
const entry = "/app/src/transport/image-child.ts";
const bwrap = "/usr/bin/bwrap";

function argPair(args: string[], flag: string): [string, string] {
  const index = args.indexOf(flag);
  assert.ok(index >= 0, `${flag} present`);
  return [args[index] as string, args[index + 1] as string];
}

/** Every target of a `--tmpfs <path>` pair, in order. */
function tmpfsTargets(args: string[]): string[] {
  return args.flatMap((arg, index) => (arg === "--tmpfs" ? [args[index + 1] as string] : []));
}

/** Every target of a `--ro-bind <source> <target>` triple, in order. */
function roBindTargets(args: string[]): string[] {
  return args.flatMap((arg, index) => (arg === "--ro-bind" ? [args[index + 2] as string] : []));
}

/** Index of the `--flag <target>` pair for `target`, or -1. */
function pairIndex(args: string[], flag: string, target: string): number {
  for (let index = 0; index < args.length - 1; index++) {
    if (args[index] === flag && args[index + 1] === target) return index;
  }
  return -1;
}

test("bubblewrap command isolates mounts, namespaces, capabilities and env", () => {
  const wrapped = buildBubblewrapCommand({
    bwrapPath: bwrap, command: node, args: [entry], pathExists: () => true,
  });
  assert.equal(wrapped.command, bwrap);
  assert.equal(wrapped.warning, undefined);
  const args = wrapped.args;

  const roBindAt = args.indexOf("--ro-bind");
  assert.ok(roBindAt >= 0, "--ro-bind present");
  assert.deepEqual(args.slice(roBindAt, roBindAt + 3), ["--ro-bind", "/", "/"]);
  assert.deepEqual(argPair(args, "--dev"), ["--dev", "/dev"]);
  assert.deepEqual(argPair(args, "--proc"), ["--proc", "/proc"]);
  assert.deepEqual(argPair(args, "--cap-drop"), ["--cap-drop", "ALL"]);
  // Each host-state mask is an empty tmpfs applied after the read-only root
  // bind, so it hides the bound host path instead of being hidden by it.
  for (const mask of MASKED_HOST_PATHS) {
    const at = args.indexOf(mask);
    assert.ok(at > roBindAt, `${mask} after --ro-bind`);
    assert.equal(args[at - 1], "--tmpfs", `${mask} is a tmpfs`);
  }
  assert.deepEqual(tmpfsTargets(args).slice(0, MASKED_HOST_PATHS.length), [...MASKED_HOST_PATHS]);
  assert.ok(tmpfsTargets(args).includes("/tmp"));
  for (const flag of [
    "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    "--die-with-parent", "--new-session", "--clearenv",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  // --clearenv wins over every forwarded variable; PWD is pinned afterwards
  // because bwrap keeps a PWD value of its own.
  const clearenvAt = args.indexOf("--clearenv");
  const setenvAt = args.indexOf("--setenv");
  assert.ok(setenvAt > clearenvAt, "--setenv after --clearenv");
  assert.deepEqual(args.slice(setenvAt, setenvAt + 3), ["--setenv", "PWD", "/"]);
  // `--` terminates bwrap's own options before the child command.
  assert.deepEqual(args.slice(-3), ["--", node, entry]);
  // No writable host path is bound: every mount is read-only, tmpfs or dev.
  assert.ok(!args.includes("--bind"));
  assert.equal(args.filter((arg) => arg === "--ro-bind").length, 1);
});

test("bubblewrap masks every existing host path", () => {
  const existing = new Set(["/run", "/home"]);
  const masked = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: node,
    args: [entry],
    pathExists: (path) => existing.has(path),
  });
  const targets = tmpfsTargets(masked.args);
  assert.ok(targets.includes("/run"));
  assert.ok(targets.includes("/home"));
  assert.ok(!targets.includes("/root"));
  assert.ok(!targets.includes("/srv"));
  // A missing host path cannot be masked; the omission is reported, not silent.
  assert.match(masked.warning ?? "", /mask \/root omitted: host path does not exist/u);
  assert.match(masked.warning ?? "", /mask \/srv omitted/u);
});

test("a child below a mask keeps the mask and rebinds only the needed dirs", () => {
  const nodePath = "/home/operator/.nvm/versions/node/v24/bin/node";
  const entryPath = "/home/operator/dev/instagram-planer/src/transport/image-child.ts";
  const wrapped = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: nodePath,
    args: [entryPath],
    pathExists: () => true,
  });
  const args = wrapped.args;
  // The mask is applied, not dropped because the child lives below it.
  assert.ok(pairIndex(args, "--tmpfs", "/home") >= 0);
  const rebound = roBindTargets(args).filter((target) => target !== "/");
  assert.deepEqual(rebound.sort(), [
    "/home/operator/.nvm/versions/node/v24/bin",
    "/home/operator/dev/instagram-planer/src/core",
    "/home/operator/dev/instagram-planer/src/transport",
  ].sort());
  // Never the mask root or the operator home itself.
  for (const forbidden of ["/home", "/home/operator", "/home/operator/dev", "/home/operator/dev/instagram-planer"]) {
    assert.ok(!rebound.includes(forbidden), forbidden);
  }
  // Mount order: the tmpfs mask comes before every rebind over it.
  const maskAt = pairIndex(args, "--tmpfs", "/home");
  for (const target of rebound) {
    const bindAt = args.indexOf(target);
    assert.ok(bindAt > maskAt, `${target} rebound after the /home mask`);
    assert.equal(args[bindAt - 1], "--ro-bind");
  }
  // The partial mask is reported with path and reason.
  assert.match(wrapped.warning ?? "", /mask \/home is partial/u);
  assert.match(wrapped.warning ?? "", /node binary/u);
  assert.match(wrapped.warning ?? "", /entry imports/u);
});

test("a needed file directly below a mask root is rebound as a file, not the root", () => {
  const wrapped = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: "/home/node",
    args: [entry],
    pathExists: () => true,
  });
  assert.deepEqual(roBindTargets(wrapped.args).filter((target) => target !== "/"), ["/home/node"]);
  assert.ok(tmpfsTargets(wrapped.args).includes("/home"));
  assert.match(wrapped.warning ?? "", /mask \/home is partial/u);
});

test("the private data directory is masked outside the standard masks", () => {
  const dataDir = "/data/instagram-planer";
  const wrapped = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: node,
    args: [entry],
    pathExists: () => true,
    dataDir,
  });
  const targets = tmpfsTargets(wrapped.args);
  assert.ok(targets.includes(dataDir));
  // After the read-only root bind, else the bind would shadow the mask.
  assert.ok(pairIndex(wrapped.args, "--tmpfs", dataDir) > wrapped.args.indexOf("--ro-bind"));
  // Below a standard mask no second mask is needed (and the mask root stays).
  const underHome = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: node,
    args: [entry],
    pathExists: () => true,
    dataDir: "/home/operator/.local/share/instagram-planer",
  });
  assert.ok(!tmpfsTargets(underHome.args).includes("/home/operator/.local/share/instagram-planer"));
  assert.ok(tmpfsTargets(underHome.args).includes("/home"));
  // A data directory that does not exist has nothing to hide.
  const missing = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: node,
    args: [entry],
    pathExists: (path) => path !== dataDir,
    dataDir,
  });
  assert.ok(!tmpfsTargets(missing.args).includes(dataDir));
});

test("the data mask is ordered after the root bind and before a node/entry rebind", () => {
  const dataDir = "/data/instagram-planer";
  const nodeDir = "/home/operator/node/bin";
  const wrapped = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: `${nodeDir}/node`,
    args: ["/home/operator/app/src/transport/image-child.ts"],
    pathExists: () => true,
    dataDir,
  });
  const args = wrapped.args;
  const rootBindAt = args.indexOf("--ro-bind");
  const dataAt = pairIndex(args, "--tmpfs", dataDir);
  const rebindAt = args.indexOf(nodeDir);
  assert.ok(rootBindAt >= 0 && dataAt > rootBindAt, "data mask after --ro-bind / /");
  assert.ok(rebindAt > dataAt, "rebind after the data mask");
});

test("a rebind containing the data directory re-applies the data mask last", () => {
  const entryPath = "/home/operator/app/src/transport/image-child.ts";
  const dataDir = "/home/operator/app/src/transport/data";
  const wrapped = buildBubblewrapCommand({
    bwrapPath: bwrap,
    command: "/usr/bin/node",
    args: [entryPath],
    pathExists: () => true,
    dataDir,
  });
  const args = wrapped.args;
  const entryDir = "/home/operator/app/src/transport";
  const masks = args.flatMap((arg, index) => (arg === "--tmpfs" && args[index + 1] === dataDir ? [index] : []));
  assert.equal(masks.length, 1);
  assert.ok((masks[0] as number) > args.indexOf(entryDir), "data mask after the rebind");
});

test("isWithin compares path segments, not string prefixes", () => {
  assert.equal(isWithin("/", "/"), true);
  assert.equal(isWithin("/", "/etc/passwd"), true);
  assert.equal(isWithin("/home", "/home"), true);
  assert.equal(isWithin("/home/", "/home/operator"), true);
  assert.equal(isWithin("/home", "/home/operator/file"), true);
  assert.equal(isWithin("/home", "/home2/operator"), false);
  assert.equal(isWithin("/home", "/home/../etc"), false);
  assert.equal(isWithin("/home/operator", "/home/operator/../operator/x"), true);
  assert.equal(isWithin("/home/operator", "/home/operator2"), false);
});

test("bubblewrap keeps the host network by default; isolated adds --unshare-net", () => {
  // The image child serves loopback to the parent tunnel: a private network
  // namespace would make it unreachable, so --unshare-net is opt-in.
  const shared = buildBubblewrapCommand({ bwrapPath: bwrap, command: node, args: [entry] });
  assert.ok(!shared.args.includes("--unshare-net"));
  assert.ok(!buildBubblewrapCommand({
    bwrapPath: bwrap, command: node, args: [entry], network: "host",
  }).args.includes("--unshare-net"));
  const isolated = buildBubblewrapCommand({
    bwrapPath: bwrap, command: node, args: [entry], network: "isolated",
  });
  assert.ok(isolated.args.includes("--unshare-net"));
});

test("bubblewrap clears the environment and pins PWD instead of forwarding host values", () => {
  const secret = "igplan-secret-canary-value";
  const hostPwd = "/home/operator/private-project";
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin",
    HOME: "/home/operator",
    PWD: hostPwd,
    [BWRAP_ENV]: bwrap,
    [CHILD_SANDBOX_ENV]: "",
    IGPLAN_TEST_SECRET: secret,
    NODE_OPTIONS: "--require=/home/operator/evil.js",
  };
  const wrapped = wrapChildCommand(node, [entry], "linux", (path) => path === bwrap, env);
  assert.equal(wrapped.command, bwrap);
  assert.ok(wrapped.args.includes("--clearenv"));
  const setenvAt = wrapped.args.indexOf("--setenv");
  assert.deepEqual(wrapped.args.slice(setenvAt, setenvAt + 3), ["--setenv", "PWD", "/"]);
  const joined = wrapped.args.join("\n");
  for (const forbidden of [secret, "HOME=", "/home/operator", hostPwd, "NODE_OPTIONS", BWRAP_ENV]) {
    assert.ok(!joined.includes(forbidden), forbidden);
  }
});

test("IGPLAN_BWRAP with a non-bwrap basename wraps but warns", () => {
  const helper = "/opt/helpers/sandbox-helper";
  const wrapped = wrapChildCommand(node, [entry], "linux", (path) => path === helper, {
    [BWRAP_ENV]: helper,
  });
  assert.equal(wrapped.command, helper);
  assert.deepEqual(wrapped.args.slice(-3), ["--", node, entry]);
  assert.match(wrapped.warning ?? "", /does not point to a file named "bwrap"/u);
  assert.match(wrapped.warning ?? "", /trusted bubblewrap binary/u);
  // A normal binary name stays warning-free, set explicitly or found on PATH.
  const allHostPaths = (path: string): boolean =>
    path === bwrap || (MASKED_HOST_PATHS as readonly string[]).includes(path);
  assert.equal(wrapChildCommand(node, [entry], "linux", allHostPaths, {
    [BWRAP_ENV]: bwrap,
  }, { pathExists: allHostPaths }).warning, undefined);
  assert.equal(wrapChildCommand(node, [entry], "linux", allHostPaths, {
    PATH: "/usr/bin",
  }, { pathExists: allHostPaths }).warning, undefined);
});

test("a directory named bwrap is not accepted as the sandbox binary", () => {
  const dir = mkdtempSync(join(tmpdir(), "igplan-bwrap-dir-"));
  try {
    const wrapped = wrapChildCommand(node, [entry], "linux", undefined, { [BWRAP_ENV]: dir });
    assert.equal(wrapped.command, node);
    assert.deepEqual(wrapped.args, [entry]);
    assert.match(wrapped.warning ?? "", /is not executable/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bwrap is resolved from IGPLAN_BWRAP first, then PATH", () => {
  assert.equal(
    resolveBwrapPath({ [BWRAP_ENV]: "/opt/bwrap", PATH: "/usr/bin" }, () => true),
    "/opt/bwrap",
  );
  assert.equal(
    resolveBwrapPath({ PATH: "/usr/local/bin:/usr/bin" }, (path) => path === "/usr/bin/bwrap"),
    "/usr/bin/bwrap",
  );
  // Empty PATH entries (a leading/trailing/double colon) never become "/bwrap".
  assert.equal(
    resolveBwrapPath({ PATH: "::/usr/bin:" }, (path) => path === "/usr/bin/bwrap"),
    "/usr/bin/bwrap",
  );
  // An explicitly configured but unusable path is reported, not replaced.
  assert.equal(
    resolveBwrapPath({ [BWRAP_ENV]: "/opt/bwrap", PATH: "/usr/bin" }, (path) => path === "/usr/bin/bwrap"),
    undefined,
  );
  assert.equal(resolveBwrapPath({}, () => true), undefined);
  assert.equal(resolveBwrapPath({ [BWRAP_ENV]: "", PATH: "/usr/bin" }, (path) => path === "/usr/bin/bwrap"), "/usr/bin/bwrap");
});

test("linux selection wraps with bwrap and keeps darwin untouched", () => {
  const exists = (path: string): boolean =>
    path === bwrap || (MASKED_HOST_PATHS as readonly string[]).includes(path);
  const linux = wrapChildCommand(node, [entry], "linux", exists, { PATH: "/usr/bin" }, { pathExists: exists });
  assert.equal(linux.command, bwrap);
  assert.equal(linux.warning, undefined);
  assert.deepEqual(linux.args.slice(-2), [node, entry]);

  const darwin = wrapChildCommand(node, [entry], "darwin", exists, { PATH: "/usr/bin" });
  assert.deepEqual(darwin, { command: node, args: [entry] });

  // Other platforms keep the previous behavior.
  assert.deepEqual(wrapChildCommand(node, [entry], "win32", exists, { PATH: "/usr/bin" }), {
    command: node,
    args: [entry],
  });
});

test("missing bwrap falls back to the unwrapped child with an explicit warning", () => {
  const wrapped = wrapChildCommand(node, [entry], "linux", () => false, { PATH: "/usr/bin:/bin" });
  assert.equal(wrapped.command, node);
  assert.deepEqual(wrapped.args, [entry]);
  assert.match(wrapped.warning ?? "", /sandbox unavailable/u);
  assert.match(wrapped.warning ?? "", /unsandboxed/u);
  assert.match(wrapped.warning ?? "", /bwrap/u);
  // A configured path that does not exist is named in the warning.
  const configured = wrapChildCommand(node, [entry], "linux", () => false, { [BWRAP_ENV]: "/opt/missing-bwrap" });
  assert.match(configured.warning ?? "", /IGPLAN_BWRAP=\/opt\/missing-bwrap/u);
});

test("IGPLAN_CHILD_SANDBOX=off disables the Linux sandbox without a warning", () => {
  const wrapped = wrapChildCommand(node, [entry], "linux", () => true, {
    PATH: "/usr/bin",
    [CHILD_SANDBOX_ENV]: "off",
  });
  assert.deepEqual(wrapped, { command: node, args: [entry] });
});

test("bubblewrap construction fails closed on empty paths", () => {
  for (const options of [
    { bwrapPath: "", command: node, args: [entry] },
    { bwrapPath: "  ", command: node, args: [entry] },
    { bwrapPath: bwrap, command: "", args: [entry] },
  ]) {
    assert.throws(
      () => buildBubblewrapCommand(options),
      (error: unknown) => error instanceof AppError && error.code === "validation",
    );
  }
});
