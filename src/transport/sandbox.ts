import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { AppError, ERROR_CODES } from "../core/errors.ts";

/**
 * Best-effort OS wrapping for the image child. The profile below is verified
 * by the runtime canary and the transport tests on macOS 27 (issue #3), but it
 * remains best-effort, not a proven sandbox. Linux stays unwrapped.
 */

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DEVICES = ["/dev/null", "/dev/zero", "/dev/urandom", "/dev/random"] as const;

export type PathExists = (path: string) => boolean;

export interface WrappedCommand {
  command: string;
  args: string[];
}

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
    // deny is the last matching rule and therefore wins). This
    // narrows the IPC surface; the Keychain deny is policy-level, not yet
    // runtime-proven (see docs/security-model.md). App Sandbox was evaluated
    // for #30 and does not deny the login Keychain.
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
 * Pure command wrapper: same command on non-darwin, on an explicit opt-out,
 * or when sandbox-exec is absent. existsFn is injected so this is unit-testable
 * on Linux CI; production uses the real filesystem check.
 */
export function wrapChildCommand(
  cmd: string,
  args: readonly string[],
  platform: string = process.platform,
  existsFn: PathExists = existsSync,
): WrappedCommand {
  const unwrapped: WrappedCommand = { command: cmd, args: [...args] };
  if (platform !== "darwin") return unwrapped;
  if (process.env["IGPLAN_CHILD_SANDBOX"] === "off") return unwrapped;
  if (!existsFn(SANDBOX_EXEC)) return unwrapped;
  // Without an entry path the source directories cannot be derived; do not
  // apply a profile that would be too narrow to load the child's modules.
  const entry = args[0];
  if (entry === undefined) return unwrapped;
  return { command: SANDBOX_EXEC, args: ["-p", childSandboxProfile(cmd, entry), cmd, ...args] };
}
