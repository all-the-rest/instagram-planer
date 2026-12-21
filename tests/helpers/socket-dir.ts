import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A socket directory long enough that the random aside name used when a
 * foreign file replaces the socket no longer fits into the platform's
 * Unix-socket path limit (stalePathFor throws), while the socket path itself
 * stays bindable (104 bytes on macOS, 108 on Linux).
 */
export function longSocketDir(prefix: string): { base: string; dir: string } {
  const base = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const pad = 88 - base.length - 1;
  const dir = pad > 0 ? join(base, "d".repeat(pad)) : base;
  mkdirSync(dir, { recursive: true });
  return { base, dir };
}
