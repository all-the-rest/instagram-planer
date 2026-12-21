import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { wrapChildCommand, type ChildSandboxOptions } from "./sandbox.ts";
import {
  newOpaqueImageId,
  startImageServer,
  type ImageServerOptions,
  type ImageServerStats,
  type RunningImageServer,
} from "./image-server.ts";
import { newRouteName, type TunnelConnectArgs, type TunnelConnection, type TunnelProvider } from "./tunnel.ts";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const READY_TIMEOUT_MS = 5_000;
const CHILD_EXIT_TIMEOUT_MS = 2_000;

/** Harmless, non-private bytes for the temporary public-reachability resource. */
const PREFLIGHT_BYTES = Buffer.from("preflight-ok", "utf8");

/**
 * In-process registry of live sessions. It contains only overview fields,
 * never opaque image ids, public URLs or tunnel tokens: a stop-all command can
 * close this tool's routes without learning what those routes serve.
 */
const activeSessions = new Set<ImageJobSession>();

export interface ActiveImageSession {
  routeName: string;
  imageCount: number;
  deadlineAt: string;
}

export function activeImageSessionCount(): number {
  return activeSessions.size;
}

export function listActiveImageSessions(): ActiveImageSession[] {
  return [...activeSessions].map((session) => ({
    routeName: session.routeName,
    imageCount: session.imageCount,
    deadlineAt: session.deadlineAt.toISOString(),
  }));
}

/** Best-effort shutdown of every session in this process; idempotent. */
export async function stopAllImageSessions(): Promise<{ stopped: number }> {
  const sessions = [...activeSessions];
  await Promise.all(sessions.map(async (session) => {
    try {
      await session.stop();
    } catch {
      // Teardown is deliberately best effort; all sessions get a turn.
    }
  }));
  return { stopped: sessions.length };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface ImageChildInput {
  files: { id: string; dataBase64: string }[];
  deadlineAt?: string;
  maxRequests?: number;
  maxBytes?: number;
}

export interface ImageChild {
  readonly pid: number;
  readonly port: number;
  readonly exit: Promise<number | null>;
  /** Add/remove the ephemeral preflight mapping; resolves after the child ack. */
  addFile(id: string, bytes: Buffer): Promise<void>;
  removeFile(id: string): Promise<void>;
  /** Tell the child to drop ids now, before the tunnel and process go away. */
  invalidate(): Promise<void>;
  kill(): Promise<void>;
}

/**
 * Spawn the image child (OS-isolated only where a platform sandbox is
 * available). The parent passes only PATH to spawn(); on Linux bubblewrap
 * additionally clears the child's environment (`--clearenv`) and pins
 * `PWD=/`, so no Meta/agent token, home directory or app state reaches the
 * child. On macOS a sandbox-exec profile is applied, on Linux bubblewrap
 * when installed (see sandbox.ts); the $HOME and Keychain runtime canaries are
 * verified on macOS 27 (#3, #30). A missing Linux sandbox is reported on
 * stderr, never silently.
 */
export async function spawnImageChild(
  input: ImageChildInput,
  timeoutMs = READY_TIMEOUT_MS,
  sandbox: ChildSandboxOptions = {},
): Promise<ImageChild> {
  const entry = fileURLToPath(new URL("./image-child.ts", import.meta.url));
  const env: NodeJS.ProcessEnv = {};
  if (process.env["PATH"] !== undefined) env.PATH = process.env["PATH"];
  const wrapped = wrapChildCommand(process.execPath, [entry], process.platform, undefined, process.env, sandbox);
  if (wrapped.warning !== undefined) process.stderr.write(`image-child sandbox: ${wrapped.warning}\n`);
  const child: ChildProcessWithoutNullStreams = spawn(wrapped.command, wrapped.args, {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pid = child.pid ?? -1;
  const exit = new Promise<number | null>((resolveExit) => {
    child.once("exit", (code) => resolveExit(code));
  });
  child.stderr.resume(); // diagnostics only, never ids or urls

  const pendingAcks: Array<() => void> = [];
  const ready = new Promise<number>((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new AppError(ERROR_CODES.unavailable, "image child did not become ready")),
      timeoutMs,
    );
    timer.unref();
    const fail = (): void => {
      clearTimeout(timer);
      rejectReady(new AppError(ERROR_CODES.unavailable, "image child failed to start"));
    };
    let buffered = "";
    let readySeen = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line !== "") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            if (!readySeen) rejectReady(new AppError(ERROR_CODES.unavailable, "image child ready line was invalid"));
          }
          if (!readySeen) {
            const keys = isRecord(parsed) ? Object.keys(parsed).sort().join(",") : "";
            const message = parsed as Record<string, unknown> | null;
            if (keys !== "port,ready" || message === null || message["ready"] !== true ||
                typeof message["port"] !== "number" || !Number.isInteger(message["port"])) {
              rejectReady(new AppError(ERROR_CODES.unavailable, "image child ready line was invalid"));
              return;
            }
            clearTimeout(timer);
            readySeen = true;
            resolveReady(message["port"] as number);
          } else if (isRecord(parsed) && typeof parsed["ack"] === "string") {
            const acknowledge = pendingAcks.shift();
            acknowledge?.();
          }
        }
        newline = buffered.indexOf("\n");
      }
    });
    child.once("error", fail);
    child.once("exit", fail);
  });

  try {
    const line = `${JSON.stringify(input)}\n`;
    await new Promise<void>((resolveWrite, rejectWrite) => {
      child.stdin.write(line, (error) => (error ? rejectWrite(error) : resolveWrite()));
    });
    const port = await ready;
    const sendControl = async (message: Record<string, unknown>): Promise<void> => {
      if (!child.stdin.writable) return;
      const acknowledged = new Promise<void>((resolveAck) => pendingAcks.push(resolveAck));
      await new Promise<void>((resolveWrite) => {
        child.stdin.write(`${JSON.stringify(message)}\n`, () => resolveWrite());
      });
      // An ack means the child applied the change. Exit/timeout are fallbacks
      // so teardown can never hang on a dying child.
      await Promise.race([
        acknowledged,
        exit.then(() => undefined),
        new Promise<undefined>((resolveTimeout) => {
          const timer = setTimeout(() => resolveTimeout(undefined), READY_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
    };
    return {
      pid,
      port,
      exit,
      addFile: (id, bytes) => sendControl({ op: "add", id, dataBase64: bytes.toString("base64") }),
      removeFile: (id) => sendControl({ op: "remove", id }),
      invalidate: () => sendControl({ op: "invalidate" }),
      kill: async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGTERM");
        const outcome = await Promise.race([
          exit.then(() => "exited" as const),
          new Promise<"timeout">((resolveTimeout) => {
            const timer = setTimeout(() => resolveTimeout("timeout"), CHILD_EXIT_TIMEOUT_MS);
            timer.unref();
          }),
        ]);
        if (outcome === "timeout" && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await exit;
      },
    };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
    throw error instanceof AppError
      ? error
      : new AppError(ERROR_CODES.unavailable, "image child failed to start");
  }
}

/** Environment variable the node test runner sets in every test process it spawns. */
export const TEST_RUNNER_ENV = "NODE_TEST_CONTEXT";

/**
 * Test-only session overrides. `inProcess` keeps the image listener in the
 * calling process and `startSession` replaces the starter; both bypass the
 * image child that production always uses. They stay part of the dependency
 * types for tests, but are honoured only while the node test runner context is
 * present (`NODE_TEST_CONTEXT`, set by `node --test` with its default process
 * isolation).
 *
 * This is a tripwire against accidental production use, not a trust boundary:
 * whoever controls the environment can set the variable. With
 * `--test-isolation=none` the runner leaves it unset (not empty), so the
 * overrides are refused there as well - the supported test entry is
 * `node --test` / `pnpm test`. An empty value still counts as present: it is a
 * deliberate marker, and dropping it would not rescue isolation=none anyway.
 */
export interface SessionOverrides {
  sessionOptions?: { inProcess?: boolean } | undefined;
  startSession?: typeof startImageJobSession | undefined;
}

function assertTestOnly(name: string): void {
  if (process.env[TEST_RUNNER_ENV] !== undefined) return;
  throw new AppError(
    ERROR_CODES.validation,
    `${name} is test-only; production always uses the image child (OS-sandboxed only where available)`,
  );
}

/** Refuse session overrides outside the node test runner. */
export function assertTestOnlySessionOverrides(overrides: SessionOverrides): void {
  if (overrides.sessionOptions !== undefined || overrides.startSession !== undefined) {
    assertTestOnly("sessionOptions/startSession");
  }
}

export interface StartImageJobSessionOptions {
  images: readonly Buffer[];
  provider: TunnelProvider;
  ttlMs?: number;
  maxRequests?: number;
  maxBytes?: number;
  /**
   * Explicit test opt-in: keeps the listener in the calling process. The
   * publish pipelines never set it in production, where the image child
   * is always used.
   */
  inProcess?: boolean;
  /** Injectable clock for deadline tests. */
  now?: () => Date;
  /**
   * Private app data directory. The Linux child sandbox masks it when it is
   * not already behind a standard host mask; the image child never needs it.
   */
  dataDir?: string;
}

export interface ImageJobSession {
  readonly routeName: string;
  readonly imageCount: number;
  readonly publicUrls: readonly string[];
  readonly port: number;
  readonly deadlineAt: Date;
  /** Id of the temporary harmless resource; removed after every preflight. */
  readonly preflightId: string;
  stats(): ImageServerStats;
  /** GET the temporary resource through the public URL and verify it byte-for-byte. */
  preflight(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Per-job lifecycle: ids -> listener (child or in-process) -> tunnel route.
 * Nothing is persisted here and no old route is ever restored.
 */
export async function startImageJobSession(
  options: StartImageJobSessionOptions,
): Promise<ImageJobSession> {
  if (options.inProcess === true) assertTestOnly("inProcess");
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? (() => new Date());
  const deadlineAt = new Date(now().getTime() + ttlMs);
  const routeName = newRouteName();
  const ids = options.images.map(() => newOpaqueImageId());
  const files = new Map<string, Buffer>();
  ids.forEach((id, index) => files.set(id, options.images[index] as Buffer));

  const serverOptions: ImageServerOptions = { deadlineAt };
  if (options.maxRequests !== undefined) serverOptions.maxRequests = options.maxRequests;
  if (options.maxBytes !== undefined) serverOptions.maxBytes = options.maxBytes;

  let server: RunningImageServer | undefined;
  let child: ImageChild | undefined;
  if (options.inProcess === true) {
    server = await startImageServer(files, serverOptions);
  } else {
    const input: ImageChildInput = {
      files: ids.map((id, index) => ({
        id,
        dataBase64: (options.images[index] as Buffer).toString("base64"),
      })),
      deadlineAt: deadlineAt.toISOString(),
    };
    if (options.maxRequests !== undefined) input.maxRequests = options.maxRequests;
    if (options.maxBytes !== undefined) input.maxBytes = options.maxBytes;
    child = await spawnImageChild(input, undefined, { dataDir: options.dataDir });
  }
  const port = server?.port ?? (child as ImageChild).port;

  const controller = new AbortController();
  let connection: TunnelConnection | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let stopPromise: Promise<void> | undefined;
  let registered: ImageJobSession | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) return stopPromise;
    stopPromise = (async () => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      // 1. Ids die first, so no URL can serve bytes after teardown starts.
      if (server) server.invalidate();
      else if (child) {
        try {
          await child.invalidate();
        } catch {
          // The kill below is the final invalidation for a child process.
        }
      }
      // 2. Stop any reconnect attempt.
      controller.abort();
      // 3. Close the tunnel connection (and dispose the SDK client).
      try {
        await connection?.close();
      } catch {
        // Teardown is best effort and idempotent.
      }
      // 4. Kill the listener; its close/exit callback means the port is free.
      await teardownListener(server, child);
    })().finally(() => {
      if (registered !== undefined) activeSessions.delete(registered);
    });
    return stopPromise;
  };

  // Arm the budget BEFORE connecting: a slow or hung provider must never
  // outlive the job. A deadline firing mid-connect still tears everything down.
  deadlineTimer = setTimeout(
    () => void stop(),
    Math.max(0, deadlineAt.getTime() - now().getTime()),
  );
  deadlineTimer.unref();

  try {
    const args: TunnelConnectArgs = { routeName, localPort: port };
    args.signal = controller.signal;
    connection = await options.provider.connect(args);
  } catch (error) {
    await stop();
    throw error;
  }
  if (stopPromise !== undefined) {
    // The deadline already ran before this late connection existed.
    try {
      await connection.close();
    } catch {
      // Teardown is best effort.
    }
  }

  const baseUrl = connection.urls[routeName];
  if (typeof baseUrl !== "string" || baseUrl === "") {
    await stop();
    throw new AppError(ERROR_CODES.unavailable, "tunnel did not return a public url for the route");
  }
  const base = baseUrl.replace(/\/+$/, "");
  const publicUrls: string[] = ids.map((id) => `${base}/m/${id}.jpg`);
  const preflightId = newOpaqueImageId();

  const addPreflightFile = async (): Promise<void> => {
    if (server) server.addFile(preflightId, PREFLIGHT_BYTES);
    else if (child) await child.addFile(preflightId, PREFLIGHT_BYTES);
  };
  const removePreflightFile = async (): Promise<void> => {
    if (server) server.removeFile(preflightId);
    else if (child) await child.removeFile(preflightId);
  };

  const session: ImageJobSession = {
    routeName,
    imageCount: options.images.length,
    publicUrls,
    port,
    deadlineAt,
    preflightId,
    stats: () => server
      ? server.stats()
      // Child counters are process-local; detailed stats are covered with
      // inProcess mode in tests. The child still enforces the same caps.
      : { requestsServed: 0, bytesServed: 0, rejected: 0 },
    preflight: async () => {
      // A harmless, non-private resource is registered just for this check,
      // fetched through the public URL, sha256-verified byte-for-byte and
      // removed in finally. No image bytes or private identifiers are used.
      const url = `${base}/m/${preflightId}.jpg`;
      const expected = createHash("sha256").update(PREFLIGHT_BYTES).digest("hex");
      try {
        await addPreflightFile();
        const response = await fetch(url, {
          method: "GET",
          redirect: "error",
          signal: controller.signal,
        });
        const body = Buffer.from(await response.arrayBuffer());
        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (response.status !== 200 || !contentType.includes("image/jpeg") ||
            createHash("sha256").update(body).digest("hex") !== expected) {
          throw new AppError(ERROR_CODES.unavailable, "public reachability preflight failed");
        }
      } catch {
        throw new AppError(ERROR_CODES.unavailable, "public reachability preflight failed");
      } finally {
        try {
          await removePreflightFile();
        } catch {
          // The resource is also dropped by invalidate()/stop() at job end.
        }
      }
    },
    stop,
  };

  registered = session;
  // A deadline can fire before construction finishes; never re-register a
  // session that is already stopping.
  if (stopPromise === undefined) activeSessions.add(session);
  return session;
}

async function teardownListener(server: RunningImageServer | undefined, child: ImageChild | undefined): Promise<void> {
  if (server) {
    try {
      await server.close();
    } catch {
      // Port is still freed by closeAllConnections().
    }
  }
  if (child) {
    try {
      await child.kill();
    } catch {
      // SIGKILL fallback inside kill() is the last resort.
    }
  }
}
