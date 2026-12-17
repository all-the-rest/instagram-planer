import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Best-effort OS wrapping for the image child. The profile below is plausibly
 * sufficient for Node's module loads, dyld cache and device reads, but it is
 * NOT a proven sandbox: the runtime canary-file proof on a real Mac is tracked
 * in issue #3 and is explicitly still pending. Linux stays unwrapped.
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
 * other project directories are granted.
 *
 * Operation names and address forms follow what macOS actually accepts
 * (see issue #3: `network-in`/`network-out`/`process-exit` are unknown there,
 * and a network address needs host:port with host `localhost` or `*`).
 * The darwin canary test verifies parse validity and granted reads; whether
 * the loopback listener suffices on macOS is confirmed by the Mac transport
 * tests in the same run.
 */
export function childSandboxProfile(nodePath: string, entryPath: string): string {
  const transportDir = dirname(entryPath);
  const coreDir = join(dirname(transportDir), "core");
  const reads = [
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
    "(allow mach-lookup)",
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
