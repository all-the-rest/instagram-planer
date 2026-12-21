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
 * Temporary name next to the socket for the atomic rename. It must stay
 * within the platform's Unix-socket path limit (104 bytes on macOS, 108 on
 * Linux), which the original socket path already satisfies - so the name is
 * built from the same directory with a bounded stem instead of appending.
 */
function stalePathFor(path: string): string {
  const dir = dirname(path);
  const suffix = `.stale-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const room = 100 - dir.length - 1 - suffix.length;
  if (room < 1) throw new Error(`cannot move the stale socket aside, path too long: ${path}`);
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
  const aside = stalePathFor(path);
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

/**
 * Set the documented 0660 mode and verify the path still names the socket that
 * was bound. lstat, never stat: a directory writer must not be able to swap
 * the socket for a symlink and make us chmod its target (e.g. a token key).
 */
export function secureUnixSocket(path: string, identity: UnixSocketIdentity): void {
  const before = lstatSync(path);
  if (!before.isSocket()) throw new Error(`socket path is no longer a socket: ${path}`);
  chmodSync(path, UNIX_SOCKET_MODE);
  // chmod(2) follows symlinks; verify the path still names the inode we bound
  // so a swap during chmod is detected instead of silently served.
  const after = lstatSync(path);
  if (!after.isSocket() || after.dev !== identity.dev || after.ino !== identity.ino) {
    throw new Error(`socket path changed while setting its mode: ${path}`);
  }
}

/**
 * Prepare a Unix-socket listener for close so a foreign file that replaced the
 * socket path survives. libuv unlinks the bound path when the listener closes -
 * even when another process replaced it in the meantime - so the current entry
 * is removed here when it is our own socket, or moved aside when it is foreign.
 * Returns the restore step; call it after `server.close()` (libuv unlinks
 * synchronously inside close).
 */
export function preserveUnixSocketPath(path: string, identity: UnixSocketIdentity): () => void {
  let aside: string | undefined;
  try {
    const current = lstatSync(path);
    if (current.isSocket() && current.dev === identity.dev && current.ino === identity.ino) {
      unlinkSync(path);
    } else {
      aside = stalePathFor(path);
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
