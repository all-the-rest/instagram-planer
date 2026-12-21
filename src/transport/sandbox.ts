import { accessSync, constants, existsSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { AppError, ERROR_CODES } from "../core/errors.ts";

/**
 * Best-effort OS wrapping for the image child. On macOS the sandbox-exec
 * profile below is verified by the runtime canaries and the transport tests
 * (issue #3), but it remains best-effort, not a proven sandbox. On Linux the
 * child is wrapped with bubblewrap when it is installed; without bwrap the
 * previous unwrapped behavior is kept, with an explicit warning (never
 * silently).
 */

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DEVICES = ["/dev/null", "/dev/zero", "/dev/urandom", "/dev/random"] as const;

/**
 * Host paths hidden behind an empty tmpfs after the read-only root bind:
 * /run carries D-Bus/systemd sockets (and covers /var/run via its usual
 * symlink), the others carry operator homes and mounted media. The image
 * child needs none of them - it speaks only over inherited stdio pipes and
 * its loopback TCP listener - so every existing mask is applied and only the
 * node/entry subtrees are bound back read-only (see planMounts).
 */
export const MASKED_HOST_PATHS = ["/run", "/home", "/root", "/mnt", "/media", "/srv"] as const;

/** Explicit bwrap binary; otherwise bwrap is searched on PATH. */
export const BWRAP_ENV = "IGPLAN_BWRAP";
/** "off" disables the child sandbox on every platform. */
export const CHILD_SANDBOX_ENV = "IGPLAN_CHILD_SANDBOX";

export type PathExists = (path: string) => boolean;

export interface WrappedCommand {
  command: string;
  args: string[];
  /**
   * Set when a sandbox was expected but could not be applied. Callers must
   * surface it; an unwrapped child is never silent.
   */
  warning?: string;
}

/**
 * Production check: the path is a regular file and executable by this
 * process. A directory (or device) named bwrap must never be selected.
 */
const isExecutableFile: PathExists = (path) => {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * SBPL profile: deny by default, then grant only what the unbundled child
 * plausibly needs — the node binary, system libraries, the transport and core
 * source directories (image-child.ts imports ./image-server.ts which imports
 * ../core/errors.ts), the dyld cache and standard device nodes. Loopback
 * networking (bind + inbound only: the child serves, it never dials out) and
 * the minimal process/IPC calls are kept. No home, Documents, Keychain or
 * other project directories are granted read access; ancestor directories are
 * granted metadata only, because Node's module loader lstat()s them.
 *
 * Operation names and address forms follow what macOS actually accepts
 * (see issue #3: `network-in`/`network-out`/`process-exit` are unknown there,
 * and a network address needs host:port with host `localhost` or `*`).
 * The darwin canary test verifies parse validity and granted reads; whether
 * the loopback listener suffices on macOS is confirmed by the Mac transport
 * tests in the same run.
 */
export function childSandboxProfile(nodePath: string, entryPath: string): string {
  // Fail closed on shapes that would silently widen the profile or hang:
  // a relative path makes the ancestor walk non-terminating (dirname(".") is
  // "."), and an entry directly under "/" would grant (subpath "/") - read
  // access to the whole disk. Normalising also covers "//x" and "/a/../x".
  if (!isAbsolute(entryPath)) {
    throw new AppError(ERROR_CODES.validation, "sandbox entry path must be absolute");
  }
  const transportDir = dirname(resolve(entryPath));
  if (transportDir === "/") {
    throw new AppError(ERROR_CODES.validation, "sandbox entry path must have a parent directory");
  }
  const coreDir = join(dirname(transportDir), "core");
  const projectDir = dirname(dirname(transportDir));
  // Node's loader resolves the entry by walking up to the filesystem root
  // (lstat every ancestor, then the nearest package.json). A sandbox denial
  // there is fatal (EPERM), so ancestors get metadata-only grants - never a
  // subpath that would expose home contents - and the project's package.json
  // is the one file read outside the source directories.
  const ancestorMeta: string[] = [];
  for (let dir = dirname(transportDir); dir !== "/"; dir = dirname(dir)) {
    ancestorMeta.push(`(allow file-read-metadata (literal ${JSON.stringify(dir)}))`);
  }
  const reads = [
    // dyld resolves the shared-cache path relative to the root directory, so
    // opening "/" itself must be granted; this exposes no file below it.
    '(literal "/")',
    `(literal ${JSON.stringify(nodePath)})`,
    '(subpath "/usr/lib")',
    '(subpath "/System/Library")',
    `(subpath ${JSON.stringify(transportDir)})`,
    `(subpath ${JSON.stringify(coreDir)})`,
    ...DEVICES.map((device) => `(literal ${JSON.stringify(device)})`),
  ];
  const lines = [
    "(version 1)",
    "(deny default)",
    `(allow process-exec (literal ${JSON.stringify(nodePath)}))`,
    ...reads.map((grant) => `(allow file-read-data ${grant})`),
    `(allow file-read-metadata (subpath ${JSON.stringify(transportDir)}))`,
    `(allow file-read-metadata (subpath ${JSON.stringify(coreDir)}))`,
    ...ancestorMeta,
    `(allow file-read-data (literal ${JSON.stringify(join(projectDir, "package.json"))}))`,
    "(allow mach-lookup)",
    // The child serves bytes over loopback and never needs Keychain or trust
    // services, so their mach endpoints are denied after the broad grant (the
    // deny is the last matching rule and therefore wins). The Keychain deny
    // is runtime-proven by the darwin canary (see docs/security-model.md).
    // App Sandbox was evaluated for #30 and does not deny the login Keychain.
    '(deny mach-lookup (global-name "com.apple.securityd"))',
    '(deny mach-lookup (global-name "com.apple.securityd.xpc"))',
    '(deny mach-lookup (global-name "com.apple.trustd"))',
    '(deny mach-lookup (global-name "com.apple.trustd.agent"))',
    '(deny mach-lookup (global-name "com.apple.SecurityServer"))',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    "(allow sysctl-read)",
    "(allow signal (target self))",
    "(allow process-fork)",
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Network mode for the bwrap child.
 *
 * "host" (the default) keeps the parent's network namespace. The image child
 * must serve an HTTP port on 127.0.0.1 that the parent's tunnel dials; a
 * private network namespace has its own (unconfigured) loopback and would make
 * the child unreachable, so `--unshare-net` is not usable for it.
 *
 * "isolated" adds `--unshare-net` for children that do not need a loopback
 * handoff to the parent.
 */
export type SandboxNetwork = "host" | "isolated";

export interface BubblewrapCommandOptions {
  bwrapPath: string;
  command: string;
  args: readonly string[];
  network?: SandboxNetwork;
  /** Host-path probe for the mount masks; injectable for tests. */
  pathExists?: PathExists;
  /**
   * Private app data directory (database, media, keys, token store). Masked
   * explicitly when it is not already below a standard host mask; the image
   * child never needs it.
   */
  dataDir?: string;
}

/** True when `path` is `root` itself or lies below it (absolute, normalised). */
export function isWithin(root: string, path: string): boolean {
  const normalRoot = resolve(root);
  const normalPath = resolve(path);
  return normalPath === normalRoot ||
    normalPath.startsWith(normalRoot === "/" ? "/" : `${normalRoot}/`);
}

interface NeededMount {
  root: string;
  reasons: string[];
}

interface MountPlan {
  /** Flat bwrap arguments (mask and rebind mounts) in mount order. */
  args: string[];
  warning?: string;
}

/**
 * Mount order for the bwrap child. bwrap applies mount operations in order,
 * so every mask is mounted first and only then are the subtrees the child
 * needs bound back read-only over the empty tmpfs:
 *
 * 1. an empty tmpfs for every existing MASKED_HOST_PATH (never skipped
 *    because the child lives below it) plus the private /tmp;
 * 2. an explicit tmpfs for the data directory when it lies outside those
 *    masks - the child never needs the database, media or keys;
 * 3. read-only rebinds of the node binary's directory and the entry module's
 *    directory (and the sibling core source directory the entry imports).
 *
 * A rebind never targets a mask root itself, so a checkout below /home does
 * not bring the operator home back. Every omitted or partial mask is
 * collected in the warning: nothing is skipped silently.
 */
function planMounts(
  command: string,
  args: readonly string[],
  pathExists: PathExists,
  dataDir: string | undefined,
): MountPlan {
  const warnings: string[] = [];
  const mounts: string[] = [];
  const hidden: string[] = [];
  for (const mask of MASKED_HOST_PATHS) {
    if (pathExists(mask)) {
      mounts.push("--tmpfs", mask);
      hidden.push(mask);
    } else {
      warnings.push(`mask ${mask} omitted: host path does not exist`);
    }
  }
  // /tmp is always replaced by a private tmpfs; a child living below it has
  // to be rebound after that mount like below any other mask.
  mounts.push("--tmpfs", "/tmp");
  hidden.push("/tmp");

  let dataTarget: string | undefined;
  if (dataDir !== undefined) {
    if (!isAbsolute(dataDir)) {
      warnings.push(`data directory ${dataDir} not masked: not an absolute path`);
    } else if (resolve(dataDir) === "/") {
      warnings.push("data directory / not masked: it would hide the whole root");
    } else {
      const target = resolve(dataDir);
      dataTarget = target;
      // Already hidden behind a standard mask (or the private /tmp): no
      // second tmpfs needed here. Otherwise hide it explicitly - later mounts
      // win, so this has to come after the read-only root bind.
      if (!hidden.some((root) => isWithin(root, target))) {
        if (pathExists(target)) {
          mounts.push("--tmpfs", target);
        } else {
          warnings.push(`data directory ${target} not masked: it does not exist`);
        }
      }
    }
  }

  const needed = new Map<string, NeededMount>();
  const addNeeded = (path: string, kind: "file" | "dir", reason: string): void => {
    if (!isAbsolute(path)) return;
    const normal = resolve(path);
    const root = hidden.find((candidate) => isWithin(candidate, normal));
    if (root === undefined) return;
    const normalRoot = resolve(root);
    if (normal === normalRoot) {
      warnings.push(`mask ${root} cannot be partial: ${normal} is the mask root itself`);
      return;
    }
    // Bind the containing directory, or the file itself when its directory
    // is already the mask root (binding the root would undo the mask).
    let target = normal;
    if (kind === "file") {
      const dir = dirname(normal);
      if (dir !== normalRoot) target = dir;
    }
    const existing = needed.get(target);
    if (existing === undefined) needed.set(target, { root, reasons: [reason] });
    else existing.reasons.push(reason);
  };
  addNeeded(command, "file", "node binary");
  const absoluteArgs = args.filter((arg) => isAbsolute(arg));
  for (const arg of absoluteArgs) addNeeded(arg, "file", "child argument");
  // The image child's entry imports ../core; mirror the darwin profile so a
  // checkout below a masked root stays startable.
  const entry = absoluteArgs[0];
  if (entry !== undefined) {
    const core = join(dirname(dirname(resolve(entry))), "core");
    if (pathExists(core)) addNeeded(core, "dir", "entry imports ../core");
  }

  // Merge nested targets: binding an ancestor already covers a contained
  // directory, so only the smallest sufficient set is mounted.
  const kept: string[] = [];
  for (const target of [...needed.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    const covering = kept.find((existing) => isWithin(existing, target));
    if (covering === undefined) {
      kept.push(target);
    } else {
      needed.get(covering)?.reasons.push(...(needed.get(target)?.reasons ?? []));
    }
  }
  for (const target of kept) {
    const mount = needed.get(target);
    if (mount === undefined) continue;
    const reasons = [...new Set(mount.reasons)].join(", ");
    warnings.push(`mask ${mount.root} is partial: ${target} rebound read-only (${reasons})`);
    mounts.push("--ro-bind", target, target);
  }
  if (dataTarget !== undefined && pathExists(dataTarget) &&
      kept.some((target) => isWithin(target, dataTarget))) {
    // A rebind of a subtree containing the data directory would undo the
    // earlier data mask (later mounts win): re-apply it after the rebinds.
    mounts.push("--tmpfs", dataTarget);
  }

  const plan: MountPlan = { args: mounts };
  if (warnings.length > 0) plan.warning = warnings.join("; ");
  return plan;
}

/**
 * Pure bwrap command construction. Isolation: new mount, PID, IPC and UTS
 * namespaces, read-only root, empty tmpfs masks over /run, /home, /root,
 * /mnt, /media and /srv, a minimal /dev, a fresh /proc and a tmpfs /tmp.
 * There is no writable host path. No capabilities, a new session and death
 * with the parent. The environment is cleared (`--clearenv`) and only
 * `PWD=/` is set (bwrap keeps a PWD value otherwise): no HOME, no tokens,
 * no NODE_OPTIONS, no IGPLAN_* state.
 *
 * The root is bound read-only instead of an allowlist of paths: Node's
 * loader and the dynamic linker touch many distribution-specific paths.
 * Honest limit: everything outside the masks stays readable (read-only), so
 * see docs/security-model.md for the remaining exposure.
 */
export function buildBubblewrapCommand(options: BubblewrapCommandOptions): WrappedCommand {
  const { bwrapPath, command, args } = options;
  if (bwrapPath.trim() === "") {
    throw new AppError(ERROR_CODES.validation, "bwrap path must not be empty");
  }
  if (command.trim() === "") {
    throw new AppError(ERROR_CODES.validation, "sandbox command must not be empty");
  }
  const pathExists = options.pathExists ?? existsSync;
  const plan = planMounts(command, args, pathExists, options.dataDir);
  const bwrapArgs = [
    "--ro-bind", "/", "/",
    ...plan.args,
    "--dev", "/dev",
    "--proc", "/proc",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--cap-drop", "ALL",
    "--clearenv",
    "--setenv", "PWD", "/",
    "--chdir", "/",
  ];
  if (options.network === "isolated") bwrapArgs.push("--unshare-net");
  // `--` ends bwrap's own options: a command or argument that starts with
  // "-" can never be parsed as a bwrap flag.
  bwrapArgs.push("--", command, ...args);
  const wrapped: WrappedCommand = { command: bwrapPath, args: bwrapArgs };
  if (plan.warning !== undefined) wrapped.warning = plan.warning;
  return wrapped;
}

/**
 * The bwrap binary: `IGPLAN_BWRAP` when set, otherwise the first executable
 * `bwrap` on PATH. An explicitly configured but unusable path is not silently
 * replaced by a PATH hit - the caller reports it instead.
 */
export function resolveBwrapPath(env: NodeJS.ProcessEnv, existsFn: PathExists): string | undefined {
  const configured = env[BWRAP_ENV];
  if (configured !== undefined && configured !== "") {
    return existsFn(configured) ? configured : undefined;
  }
  const pathVariable = env["PATH"];
  if (pathVariable === undefined) return undefined;
  for (const dir of pathVariable.split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, "bwrap");
    if (existsFn(candidate)) return candidate;
  }
  return undefined;
}

function linuxCommand(
  cmd: string,
  args: readonly string[],
  existsFn: PathExists,
  env: NodeJS.ProcessEnv,
  sandbox: ChildSandboxOptions,
): WrappedCommand {
  const unwrapped: WrappedCommand = { command: cmd, args: [...args] };
  const bwrapPath = resolveBwrapPath(env, existsFn);
  if (bwrapPath === undefined) {
    const configured = env[BWRAP_ENV];
    const detail = configured !== undefined && configured !== ""
      ? `${BWRAP_ENV}=${configured} is not executable`
      : "bwrap was not found on PATH";
    return {
      ...unwrapped,
      warning: `linux child sandbox unavailable (${detail}); ` +
        `the image child runs unsandboxed - install bubblewrap or set ${BWRAP_ENV}`,
    };
  }
  const wrapped = buildBubblewrapCommand({
    bwrapPath,
    command: cmd,
    args,
    ...(sandbox.dataDir === undefined ? {} : { dataDir: sandbox.dataDir }),
    ...(sandbox.pathExists === undefined ? {} : { pathExists: sandbox.pathExists }),
  });
  // IGPLAN_BWRAP is an operator override: an unusual file name is allowed,
  // but it must be visible because it weakens the "known bwrap" assumption.
  const configured = env[BWRAP_ENV];
  if (configured !== undefined && configured !== "" && basename(bwrapPath) !== "bwrap") {
    const basenameWarning = `${BWRAP_ENV}=${bwrapPath} does not point to a file named "bwrap"; ` +
      "verify it is a trusted bubblewrap binary";
    return {
      ...wrapped,
      warning: wrapped.warning === undefined
        ? basenameWarning
        : `${wrapped.warning}; ${basenameWarning}`,
    };
  }
  return wrapped;
}

/** Extra inputs for the child sandbox that only the Linux builder uses. */
export interface ChildSandboxOptions {
  /** Private app data directory; masked on Linux when it is not already hidden. */
  dataDir?: string | undefined;
  /** Host-path probe for the mount masks; injectable for tests. */
  pathExists?: PathExists | undefined;
}

/**
 * Pure command wrapper. darwin keeps the sandbox-exec profile. On Linux the
 * command is wrapped with bwrap when available; otherwise it stays unwrapped
 * with a warning. Every other platform, an explicit opt-out
 * (`IGPLAN_CHILD_SANDBOX=off`) or a missing sandbox binary keeps the command
 * unchanged. existsFn and env are injected so this is unit-testable on any
 * platform; production uses the real filesystem check and process.env.
 */
export function wrapChildCommand(
  cmd: string,
  args: readonly string[],
  platform: string = process.platform,
  existsFn?: PathExists,
  env: NodeJS.ProcessEnv = process.env,
  sandbox: ChildSandboxOptions = {},
): WrappedCommand {
  // darwin keeps the historical existence check; Linux requires an
  // executable bwrap so a stray file named bwrap cannot select it.
  const exists = existsFn ?? (platform === "linux" ? isExecutableFile : existsSync);
  const unwrapped: WrappedCommand = { command: cmd, args: [...args] };
  if (env[CHILD_SANDBOX_ENV] === "off") return unwrapped;
  if (platform === "linux") return linuxCommand(cmd, args, exists, env, sandbox);
  if (platform !== "darwin") return unwrapped;
  if (!exists(SANDBOX_EXEC)) return unwrapped;
  // Without an entry path the source directories cannot be derived; do not
  // apply a profile that would be too narrow to load the child's modules.
  const entry = args[0];
  if (entry === undefined) return unwrapped;
  return { command: SANDBOX_EXEC, args: ["-p", childSandboxProfile(cmd, entry), cmd, ...args] };
}
