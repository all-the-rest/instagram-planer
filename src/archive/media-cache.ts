import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { GraphClient } from "./meta-graph.ts";
import type { AppConfig } from "../core/config.ts";

/**
 * Local cache for the images of already published Instagram media (#102).
 *
 * The operator deliberately relaxed the "no external assets" rule for this
 * one path: the bytes are fetched from Instagram's CDN (the URL comes from the
 * Graph API for our own media) and then cached under the private data
 * directory. Only Instagram/Meta CDN hosts are accepted, the transfer has a
 * timeout and a size limit, and every failure degrades to "no thumbnail"
 * instead of an error or a half-written file.
 */

export const MEDIA_CACHE_DIR = "media-cache";
export const MEDIA_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const MEDIA_CACHE_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

const FETCH_TIMEOUT_MS = 15_000;
/** A failed id is not retried on every page render; one minute is enough. */
const FAILURE_TTL_MS = 60_000;
const FAILURES_MAX = 1000;
const CACHE_FILE = /^[0-9]{1,64}\.bin$/u;
/** Half-written files from an aborted fetch: `<id>.bin.<uuid>.tmp`. */
const CACHE_TEMP_FILE = /^[0-9]{1,64}\.bin\.[0-9a-f-]+\.tmp$/u;

const failures = new Map<string, number>();

/** Test seam: forget remembered failures. */
export function resetMediaCacheFailures(): void {
  failures.clear();
}

function failedRecently(mediaId: string): boolean {
  const until = failures.get(mediaId);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  failures.delete(mediaId);
  return false;
}

function rememberFailure(mediaId: string): void {
  if (failures.size >= FAILURES_MAX) {
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) failures.delete(oldest);
  }
  failures.set(mediaId, Date.now() + FAILURE_TTL_MS);
}

/** Meta serves media from these CDN families; anything else is refused. */
export function allowedMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "cdninstagram.com" || host.endsWith(".cdninstagram.com")
    || host === "fbcdn.net" || host.endsWith(".fbcdn.net");
}

/** Instagram media ids are numeric; anything else could escape the cache dir. */
export function validMediaId(id: string): boolean {
  return /^[0-9]{1,64}$/u.test(id);
}

export type CachedImageType = "image/jpeg" | "image/png" | "image/webp";

/** Only real image bytes are cached; the type is sniffed, never trusted from a header. */
export function sniffImageType(bytes: Buffer): CachedImageType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

export interface MediaCacheOptions {
  config: AppConfig;
  graph: GraphClient;
  /** Test seam; production uses the global fetch. */
  fetchFn?: typeof fetch;
  maxBytes?: number;
  maxTotalBytes?: number;
}

export interface CachedMedia {
  path: string;
  contentType: CachedImageType;
  bytes: number;
  /** True when the file already existed and no network was touched. */
  fromCache: boolean;
}

function cacheDir(config: AppConfig): string {
  return join(config.dataDir, MEDIA_CACHE_DIR);
}

function cachePath(config: AppConfig, mediaId: string): string {
  return join(cacheDir(config), `${mediaId}.bin`);
}

function readCached(path: string, maxBytes: number): { contentType: CachedImageType; bytes: number } | null {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
    const contentType = sniffImageType(readFileSync(path));
    return contentType === null ? null : { contentType, bytes: info.size };
  } catch {
    return null;
  }
}

function parseMediaUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !allowedMediaHost(url.hostname)) return null;
  return url.toString();
}

/**
 * Read a response body with a running limit: the transfer stops as soon as
 * the limit is crossed instead of buffering everything first.
 */
async function readLimited(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Buffer | null> {
  if (body === null) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let result: Awaited<ReturnType<typeof reader.read>>;
    try {
      result = await reader.read();
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    }
    if (result.done) break;
    const chunk = result.value;
    if (!chunk) continue;
    total += chunk.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(chunk);
  }
  return total === 0 ? null : Buffer.concat(chunks, total);
}

/**
 * Keep the cache directory bounded: the oldest files (by mtime) are removed
 * until the total fits, never the file that was just written. Races with a
 * concurrent request are harmless - a missing file is simply re-fetched.
 */
function evictOldest(directory: string, keepPath: string, maxTotalBytes: number): void {
  try {
    const entries: { full: string; size: number; mtime: number }[] = [];
    for (const name of readdirSync(directory)) {
      // Aborted writes leave `.tmp` files behind; they are evicted like any
      // other cache entry instead of staying forever.
      if (!CACHE_FILE.test(name) && !CACHE_TEMP_FILE.test(name)) continue;
      const full = join(directory, name);
      try {
        const info = statSync(full);
        if (info.isFile()) entries.push({ full, size: info.size, mtime: info.mtimeMs });
      } catch {
        // vanished meanwhile
      }
    }
    entries.sort((a, b) => a.mtime - b.mtime);
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    for (const item of entries) {
      if (total <= maxTotalBytes) break;
      if (item.full === keepPath) continue;
      try {
        unlinkSync(item.full);
        total -= item.size;
      } catch {
        // raced with another request
      }
    }
  } catch {
    // no cache directory yet
  }
}

/**
 * Resolve the local file for one archived media id, fetching and caching it
 * once when needed. Returns null for an unknown id, a missing Graph
 * credential, a non-Instagram URL, a too large/foreign response or any
 * network error - the caller serves a placeholder in that case.
 */
export async function cachedMedia(
  options: MediaCacheOptions,
  mediaId: string,
): Promise<CachedMedia | null> {
  if (!validMediaId(mediaId)) return null;
  const maxBytes = options.maxBytes ?? MEDIA_CACHE_MAX_BYTES;
  const path = cachePath(options.config, mediaId);
  const cached = readCached(path, maxBytes);
  if (cached) return { path, contentType: cached.contentType, bytes: cached.bytes, fromCache: true };
  if (failedRecently(mediaId)) return null;

  let mediaUrl: string | null = null;
  try {
    // A node read answers a flat object; the list envelope of get() would
    // always be empty here.
    const node = await options.graph.getNode(`/${mediaId}`, {
      fields: "media_url,thumbnail_url,media_type",
    });
    // Videos have no media_url for the still; the thumbnail is the preview.
    mediaUrl = parseMediaUrl(node["media_url"]) ?? parseMediaUrl(node["thumbnail_url"]);
  } catch {
    rememberFailure(mediaId);
    return null;
  }
  if (mediaUrl === null) {
    rememberFailure(mediaId);
    return null;
  }

  const fetchFn = options.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(mediaUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "image/*" },
    });
  } catch {
    rememberFailure(mediaId);
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    rememberFailure(mediaId);
    return null;
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    rememberFailure(mediaId);
    return null;
  }
  const bytes = await readLimited(response.body, maxBytes);
  if (bytes === null) {
    rememberFailure(mediaId);
    return null;
  }
  const contentType = sniffImageType(bytes);
  if (contentType === null) {
    rememberFailure(mediaId);
    return null;
  }

  let temporary: string | null = null;
  try {
    const directory = cacheDir(options.config);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, bytes, { mode: 0o600 });
    renameSync(temporary, path);
    evictOldest(directory, path, options.maxTotalBytes ?? MEDIA_CACHE_MAX_TOTAL_BYTES);
  } catch {
    // Never delete the destination: a concurrent request may have cached it.
    if (temporary !== null) { try { unlinkSync(temporary); } catch { /* already gone */ } }
    return null;
  }
  return { path, contentType, bytes: bytes.length, fromCache: false };
}
