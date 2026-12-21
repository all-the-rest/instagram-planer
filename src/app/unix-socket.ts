/**
 * Shared Unix-domain socket setup (#86 serve, #88 OAuth callback).
 *
 * The socket file is the trust boundary: it is created under a temporary 0077
 * umask and then set to 0660, so only the serving user and its group can
 * connect. A stale socket left by a crash is replaced only after proving that
 * nothing listens on it; a live socket or any non-socket file is never
 * deleted. Cleanup removes only the inode this process bound.
 */

import { chmodSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";
import { AppError, ERROR_CODES } from "../core/errors.ts";

/** Mode of the created Unix socket: owner + group only, never others. */
export const UNIX_SOCKET_MODE = 0o660;

/** The socket inode a process bound; used to never remove a foreign file. */
export interface UnixSocketIdentity {
  dev: number;
  ino: number;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Is a process accepting connections on this socket path? A connect that is
 * refused proves the file is stale; every other answer (success, permission
 * error, timeout on a full backlog) keeps the file - we never delete what we
 * cannot verify as unused.
 */
async function unixSocketIsLive(path: string): Promise<boolean> {
  return new Promise((resolveLive) => {
    const probe = connect(path);
    let settled = false;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolveLive(live);
    };
    probe.once("connect", () => finish(true));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
    });
    probe.setTimeout(1_000, () => finish(true));
  });
}

/** Start listening on the Unix socket path; rejects with the raw listen error. */
function listenUnix(server: Server, path: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen(path);
    } catch (error) {
      server.off("error", onError);
      server.off("listening", onListening);
      rejectListen(error);
    }
  });
}

/**
 * Usable sockaddr_un budget for a socket path (macOS allows 104 bytes, Linux
 * 108; 100 keeps it portable). Only paths handed to bind()/connect() must stay
 * under it.
 */
const SOCKET_ADDRESS_BUDGET = 100;

/** PATH_MAX for plain path calls (rename/lstat) - not a sockaddr_un. */
const PATH_MAX_BUDGET = process.platform === "darwin" ? 1024 : 4096;

/** NAME_MAX of common filesystems: one path component is at most this long. */
const NAME_MAX_BUDGET = 255;

/**
 * Temporary name next to the socket for the atomic rename. `pathBudget` is the
 * maximum length of the result: the stale-probe path must remain a valid
 * sockaddr_un because it is passed to connect() (the kernel rejects longer
 * socket paths), while the close-path preservation only renames and restores,
 * so PATH_MAX is its only limit. The directory is never shortened - the stem
 * is truncated instead.
 */
function stalePathFor(path: string, pathBudget: number): string {
  const dir = dirname(path);
  const suffix = `.stale-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const room = Math.min(pathBudget - dir.length - 1 - suffix.length, NAME_MAX_BUDGET - suffix.length);
  if (room < 1) throw new Error(`cannot move the socket aside, path too long: ${path}`);
  return join(dir, `${basename(path).slice(0, room)}${suffix}`);
}

/** Put a moved socket back; false when a new file already occupies the path. */
function restoreUnixSocket(aside: string, path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  renameSync(aside, path);
  return true;
}

/**
 * Move a verified-dead socket out of the way after a bind failed with
 * EADDRINUSE (#86). The file is renamed atomically instead of unlinked in
 * place, so a listener that appears concurrently keeps its inode - a live
 * socket is put back (or reported) and never deleted. The caller retries the
 * bind exactly once.
 */
async function clearStaleUnixSocket(path: string): Promise<void> {
  const existing = lstatSync(path);
  if (!existing.isSocket()) {
    throw new Error(`Unix socket path exists and is not a socket: ${path}`);
  }
  if (await unixSocketIsLive(path)) {
    throw new Error(`Unix socket is already in use: ${path}`);
  }
  // The moved socket is probed with connect() below, so the aside path must
  // still fit into sockaddr_un (a plain rename would allow PATH_MAX).
  const aside = stalePathFor(path, SOCKET_ADDRESS_BUDGET);
  renameSync(path, aside);
  // The random name cannot be bound by anyone else, so checks on it are
  // race-free. Restore the file whenever it turns out not to be the dead
  // socket that was probed (a concurrent swap between probe and rename).
  try {
    const moved = lstatSync(aside);
    if (!moved.isSocket() || moved.dev !== existing.dev || moved.ino !== existing.ino) {
      throw new Error(`Unix socket path changed while checking it: ${path}`);
    }
    if (await unixSocketIsLive(aside)) {
      throw new Error(`Unix socket is already in use: ${path}`);
    }
  } catch (error) {
    const restored = restoreUnixSocket(aside, path);
    if (restored) throw error;
    throw new Error(`${errorMessage(error)}; the moved file stays at ${aside}`);
  }
  unlinkSync(aside);
}

/**
 * Run `run` under a temporary 0077 umask. umask is process-global, so the
 * windows are serialized: with two concurrent binds one would otherwise
 * restore the old umask while the other is still binding, leaving its socket
 * briefly world-accessible.
 *
 * The window cannot be narrowed to the bind(2) call itself: umask is per
 * process, not per thread, and the bind happens inside the asynchronous
 * listen. It therefore also covers unrelated file creation that runs in this
 * process while a bind is pending (the UI login binds during normal request
 * handling). That is fail-safe - such files get the stricter 0077 mode, never
 * a looser one - and only lasts for the bind. See docs/security-model.md.
 */
let umaskQueue: Promise<void> = Promise.resolve();
async function withSocketUmask<T>(run: () => Promise<T>): Promise<T> {
  const previous = umaskQueue;
  let release!: () => void;
  umaskQueue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
  await previous;
  const saved = process.umask(0o077);
  try {
    return await run();
  } finally {
    process.umask(saved);
    release();
  }
}

/**
 * Bind `server` to the Unix socket path. A verified-dead stale socket is
 * replaced after EADDRINUSE; a live socket or a non-socket file rejects and is
 * kept. Returns the identity of the file at the path after binding.
 */
export async function bindUnixSocket(server: Server, path: string): Promise<UnixSocketIdentity> {
  await withSocketUmask(async () => {
    try {
      await listenUnix(server, path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
        throw new Error(`cannot listen on Unix socket ${path}: ${errorMessage(error)}`);
      }
    }
    // Something is at the path. Only a socket without a listener is replaced,
    // then the bind is retried once; a concurrent listener wins that retry with
    // EADDRINUSE and is reported, never deleted.
    try {
      await clearStaleUnixSocket(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`cannot listen on Unix socket ${path}: ${errorMessage(error)}`);
      }
      // The stale file vanished on its own; retry directly.
    }
    try {
      await listenUnix(server, path);
    } catch (error) {
      throw new Error(`cannot listen on Unix socket ${path}: ${errorMessage(error)}`);
    }
  });
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (error) {
    // The path vanished right after the bind: never leave a listener on an
    // unlinked inode without reporting it.
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw new Error(`cannot listen on Unix socket ${path}: ${errorMessage(error)}`);
  }
  return { dev: stats.dev, ino: stats.ino };
}

/** Setup failure after the bind: sanitized, actionable, never a secret. */
function socketSetupError(path: string, detail: string): AppError {
  return new AppError(
    ERROR_CODES.unavailable,
    `cannot secure Unix socket ${path}: ${detail}; check the socket directory (owner-writable, not group/world-writable)`,
  );
}

/**
 * Set the documented 0660 mode and verify the path still names the socket that
 * was bound. lstat, never stat: a directory writer must not be able to swap
 * the socket for a symlink and make us chmod its target (e.g. a token key).
 * Failures are AppErrors: the UI shows their message instead of the generic
 * "details in the server log" (nothing is logged there).
 */
export function secureUnixSocket(path: string, identity: UnixSocketIdentity): void {
  let before: ReturnType<typeof lstatSync>;
  try {
    before = lstatSync(path);
  } catch (error) {
    throw socketSetupError(path, errorMessage(error));
  }
  if (!before.isSocket()) throw socketSetupError(path, "the path is no longer a socket");
  // Verify the inode BEFORE touching the mode: a swapped-in socket (or a
  // symlink, which lstat reports as such) must never be chmodded.
  if (before.dev !== identity.dev || before.ino !== identity.ino) {
    throw socketSetupError(path, "the path changed before setting its mode");
  }
  // chmod(2) follows symlinks and is the only portable way to change a
  // socket's mode: a socket inode cannot be opened (EOPNOTSUPP on macOS,
  // ENXIO on Linux), so there is no O_NOFOLLOW descriptor to fchmod, and Node
  // exposes no public descriptor of the listener (fchmod on its internal fd is
  // EINVAL on macOS). The non-writable parent directory
  // (docs/security-model.md) is what bounds the remaining window; the
  // post-check detects a swap during the chmod instead of silently serving it.
  try {
    chmodSync(path, UNIX_SOCKET_MODE);
  } catch (error) {
    throw socketSetupError(path, errorMessage(error));
  }
  let after: ReturnType<typeof lstatSync>;
  try {
    after = lstatSync(path);
  } catch (error) {
    throw socketSetupError(path, errorMessage(error));
  }
  if (!after.isSocket() || after.dev !== identity.dev || after.ino !== identity.ino) {
    throw socketSetupError(path, "the path changed while setting its mode");
  }
}

/**
 * Prepare a Unix-socket listener for close so a foreign file that replaced the
 * socket path survives. libuv unlinks the bound path when the listener closes -
 * even when another process replaced it in the meantime - so the current entry
 * is removed here when it is our own socket, or moved aside when it is foreign.
 * Returns the restore step; call it after `server.close()` (libuv unlinks
 * synchronously inside close).
 *
 * This is best effort: if lstat/rename fails the error is thrown (callers on a
 * close path use preserveUnixSocketPathBestEffort) and the listener close still
 * wins - libuv then unlinks the foreign path. The aside name only has to fit
 * PATH_MAX: unlike the stale-probe path it is never passed to connect().
 */
export function preserveUnixSocketPath(path: string, identity: UnixSocketIdentity): () => void {
  let aside: string | undefined;
  try {
    const current = lstatSync(path);
    if (current.isSocket() && current.dev === identity.dev && current.ino === identity.ino) {
      unlinkSync(path);
    } else {
      aside = stalePathFor(path, PATH_MAX_BUDGET);
      renameSync(path, aside);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return () => {
    if (aside === undefined) return;
    try {
      renameSync(aside, path);
    } catch {
      // The path was re-created meanwhile; keep the preserved file under its
      // random name instead of deleting it.
    }
  };
}

/**
 * Close-path wrapper around preserveUnixSocketPath: preserving the path is
 * best effort and must never keep the listener open or escape a finish/timer/
 * abort handler. The socket path is not a secret, so the reason goes to
 * stderr instead of vanishing. If preservation fails, the listener still
 * closes and libuv unlinks the path - the close wins over the foreign file.
 */
export function preserveUnixSocketPathBestEffort(
  path: string,
  identity: UnixSocketIdentity,
): () => void {
  try {
    return preserveUnixSocketPath(path, identity);
  } catch (error) {
    process.stderr.write(`warning: cannot preserve Unix socket path ${path}: ${errorMessage(error)}\n`);
    return () => undefined;
  }
}
