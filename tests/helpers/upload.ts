/**
 * Shared world for the upload test files: a real app server on a loopback
 * port, an in-memory repository and a temporary data directory, plus the
 * small request/assert helpers both upload suites use.
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAppServer } from "../../src/app/server.ts";
import type { AgentToken } from "../../src/app/routes.ts";
import { resolveConfig } from "../../src/core/config.ts";
import { sanitizeJpeg } from "../../src/ingest/jpeg.ts";
import { ReferenceProtectPlugin } from "../../src/policy/reference-plugin.ts";
import { openDatabase } from "../../src/store/db.ts";
import { Repository } from "../../src/store/repository.ts";
import { testClassification } from "./jpeg.ts";

const TOKEN = "upload-session-token";

type Database = ReturnType<typeof openDatabase>;

export interface World {
  url: string;
  repo: Repository;
  db: Database;
  config: ReturnType<typeof resolveConfig>;
  call: (path: string, options?: RequestInit & { token?: string | null }) => Promise<Response>;
}

export async function withWorld(
  run: (world: World) => Promise<void>,
  options: {
    /** `null` starts a server without upload configuration. */
    upload?: { plugin: ReferenceProtectPlugin; maxBytes?: number } | null;
    agentTokens?: Map<string, AgentToken>;
  } = {},
): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-upload-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const upload = options.upload === undefined ? { plugin: new ReferenceProtectPlugin(testClassification, false) } : options.upload;
  const running = await startAppServer({
    config,
    repo,
    sessionToken: TOKEN,
    ...(upload === null ? {} : { upload }),
    ...(options.agentTokens === undefined ? {} : { agentTokens: options.agentTokens }),
  });
  const call = (path: string, request: RequestInit & { token?: string | null } = {}) => {
    const { token = TOKEN, headers, ...rest } = request;
    return fetch(`${running.url}${path}`, {
      ...rest,
      headers: {
        ...(token === null ? {} : { "x-session-token": token }),
        ...(headers as Record<string, string> | undefined),
      },
    });
  };
  try {
    await run({ url: running.url, repo, db, config, call });
  } finally {
    await running.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

export function upload(
  call: World["call"],
  name: string | null,
  body: Uint8Array,
  options: { contentType?: string; token?: string | null; bearer?: string; access?: string; idempotencyKey?: string } = {},
): Promise<Response> {
  const params = new URLSearchParams();
  if (name !== null) params.set("name", name);
  if (options.access !== undefined) params.set("access", options.access);
  const query = params.size > 0 ? `?${params.toString()}` : "";
  const token = options.bearer === undefined && options.access === undefined ? options.token : null;
  return call(`/api/v1/assets/upload${query}`, {
    method: "POST",
    headers: {
      "content-type": options.contentType ?? "image/jpeg",
      ...(options.idempotencyKey === undefined ? {} : { "x-idempotency-key": options.idempotencyKey }),
      ...(options.bearer === undefined ? {} : { authorization: `Bearer ${options.bearer}` }),
    },
    body: body as NonNullable<RequestInit["body"]>,
    ...(token === undefined ? {} : { token }),
  });
}

/** The client-side key for these bytes: sha256-<lowercase hex>. */
export function idempotencyKey(body: Uint8Array): string {
  return `sha256-${createHash("sha256").update(body).digest("hex")}`;
}

/** The hash an upload stores for these bytes: sha256 of the sanitized derivative. */
export function storedContentHash(body: Buffer<ArrayBufferLike>): string {
  return createHash("sha256").update(sanitizeJpeg(body).data).digest("hex");
}

export function assetCount(world: World): number {
  const row = world.db.prepare("SELECT COUNT(*) AS c FROM assets").get() as { c: number };
  return Number(row.c);
}

export function mediaEntries(world: World): string[] {
  return existsSync(world.config.mediaDir) ? readdirSync(world.config.mediaDir) : [];
}

export function stagingEntries(world: World): string[] {
  return existsSync(world.config.stagingDir) ? readdirSync(world.config.stagingDir) : [];
}

export function assertNothingStored(world: World): void {
  assert.equal(assetCount(world), 0);
  assert.deepEqual(mediaEntries(world), []);
  assert.deepEqual(stagingEntries(world), []);
}
