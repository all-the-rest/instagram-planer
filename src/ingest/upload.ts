import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { createHash } from "node:crypto";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { AppConfig } from "../core/config.ts";
import type { Repository } from "../store/repository.ts";
import type { EligibilityPlugin } from "../policy/contract.ts";
import { ingestFile } from "./ingest.ts";
import { inspectJpeg, sanitizeJpeg } from "./jpeg.ts";

/**
 * Authenticated upload of one image from another device (#52).
 *
 * The bytes are streamed into a private temporary file with a hard size cap,
 * then handed to the exact ingest pipeline (filename rules, classification
 * gate, metadata labels, JPEG sanitizing, volume registration). Client-provided
 * names are metadata for the policy check only: the temporary path is
 * generated here and never derived from the request.
 */

export const UPLOAD_LIMITS = {
  maxBytes: 8 * 1024 * 1024,
  minBytes: 4,
} as const;

export interface UploadOptions {
  repo: Repository;
  config: AppConfig;
  plugin: EligibilityPlugin;
  /** Configured cap; defaults to UPLOAD_LIMITS.maxBytes and is re-validated. */
  maxBytes?: number;
}

export interface UploadOutcome {
  assetId: string;
  classification: "green" | "yellow";
  reasonCode: string;
  /** True when the bytes were already registered and nothing was ingested. */
  reused?: boolean;
}

const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

/**
 * The cap is a configuration value, so it is validated again at the boundary:
 * NaN or a non-positive value must never disable the limits in `receiveBody`.
 * The message is constant and never echoes the value.
 */
function resolveMaxBytes(maxBytes: number | undefined): number {
  if (maxBytes === undefined) return UPLOAD_LIMITS.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new AppError(ERROR_CODES.validation, "upload size limit is invalid");
  }
  return maxBytes;
}

/**
 * Upload idempotency key (#109): the SHA-256 of the file bytes, prefixed.
 * It is only a retry aid - never stored, never part of the asset metadata.
 */
const IDEMPOTENCY_KEY = /^sha256-([0-9a-f]{64})$/u;

/**
 * Reduce an arbitrary client name to one plain file name. It is stored as
 * metadata and used for red/yellow filename rules, never as a path.
 */
export function sanitizeUploadName(raw: string | null): string {
  const lastSegment = (raw ?? "").replace(/\\/gu, "/").split("/").pop() ?? "";
  const cleaned = lastSegment
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim()
    .slice(0, 200);
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "upload.jpg";
  // The bytes are always JPEG (the pipeline sanitizes JPEG only), so the
  // stored name must not claim another format like .png.
  const stem = cleaned.replace(/\.[A-Za-z0-9]+$/u, "");
  return `${stem === "" ? "upload" : stem}.jpg`;
}

/**
 * Stream the request body to `path`, enforcing the cap without buffering it all.
 * When an idempotency hash is expected, the same chunks are hashed on the way
 * through and the digest is returned (and checked against the expected one).
 */
async function receiveBody(
  req: IncomingMessage,
  path: string,
  maxBytes: number,
  expectedHash: string | null,
): Promise<string | null> {
  const stream = createWriteStream(path, { flags: "wx", mode: 0o600 });
  // A write stream can fail at any time (ENOSPC, EMFILE). Without a listener
  // that is an uncaught 'error' event that kills the whole server, so one stays
  // attached for the stream's lifetime and the error is surfaced afterwards.
  let streamError: Error | null = null;
  stream.on("error", (error: Error) => {
    streamError ??= error;
  });
  const hash = expectedHash === null ? null : createHash("sha256");
  let total = 0;
  let tooLarge = false;
  let magic = Buffer.alloc(0);
  try {
    for await (const chunk of req) {
      if (streamError !== null) break;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buffer.length;
      if (total > maxBytes) {
        // Keep draining (bounded memory) so the client still gets a clear
        // answer instead of a reset connection.
        tooLarge = true;
        continue;
      }
      if (magic.length < JPEG_MAGIC.length) {
        magic = Buffer.concat([magic, buffer]).subarray(0, JPEG_MAGIC.length);
      }
      hash?.update(buffer);
      if (!stream.write(buffer)) await once(stream, "drain");
    }
    if (streamError !== null) throw streamError;
    await new Promise<void>((resolveEnd, rejectEnd) => {
      stream.once("error", rejectEnd);
      stream.end(resolveEnd);
    });
  } catch (error) {
    stream.destroy();
    throw error;
  }
  if (tooLarge) {
    throw new AppError(ERROR_CODES.validation, `upload exceeds the size limit of ${maxBytes} bytes`);
  }
  if (total < UPLOAD_LIMITS.minBytes) {
    throw new AppError(ERROR_CODES.validation, "upload is empty or truncated");
  }
  if (!JPEG_MAGIC.every((byte, index) => magic[index] === byte)) {
    throw new AppError(ERROR_CODES.validation, "upload content is not a JPEG image");
  }
  const contentHash = hash?.digest("hex") ?? null;
  // The key is a claim about the bytes: a key that does not match the body is
  // refused before anything is ingested, so it can never suppress or redirect
  // an ingest.
  if (expectedHash !== null && contentHash !== expectedHash) {
    throw new AppError(ERROR_CODES.validation, "x-idempotency-key does not match the uploaded bytes");
  }
  return contentHash;
}

export async function receiveUpload(
  req: IncomingMessage,
  clientName: string | null,
  options: UploadOptions,
): Promise<UploadOutcome> {
  const maxBytes = resolveMaxBytes(options.maxBytes);
  const declared = String(req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (declared !== "image/jpeg") {
    throw new AppError(ERROR_CODES.validation, "upload must be sent as image/jpeg");
  }
  const rawKey = req.headers["x-idempotency-key"];
  let expectedHash: string | null = null;
  if (rawKey !== undefined) {
    const match = typeof rawKey === "string" ? IDEMPOTENCY_KEY.exec(rawKey) : null;
    if (match === null) {
      // Drain the body so the client gets the 400 instead of a reset connection.
      req.resume();
      throw new AppError(ERROR_CODES.validation, "x-idempotency-key must be sha256-<64 lowercase hex>");
    }
    expectedHash = match[1] as string;
  }
  const declaredLength = Number(req.headers["content-length"] ?? Number.NaN);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    // Drain what the client is still sending; otherwise a large in-flight body
    // turns the clear 400 into a connection reset.
    req.resume();
    throw new AppError(ERROR_CODES.validation, `upload exceeds the size limit of ${maxBytes} bytes`);
  }

  const { config } = options;
  const name = sanitizeUploadName(clientName);
  // Devices are not local volumes: one stable archive-owned identity keeps the
  // register consistent without trusting a client path. It also scopes the
  // retry lookup, so an upload never reuses an asset from another volume.
  const uploadVolumeIdentity = `upload:${config.dataDir}`;
  // Cheap filename pre-check before the body arrives (I1). Only a red name is
  // acted on; metadata cannot be read yet, so the callback throws and a plugin
  // that follows the contract never reaches it.
  const preCheck = options.plugin.evaluate({
    assetId: "pending",
    filename: name,
    metadataLabels: () => { throw new Error("content not received"); },
    provenanceKnown: true,
  });
  mkdirSync(config.stagingDir, { recursive: true, mode: 0o700 });
  const tempDir = mkdtempSync(join(config.stagingDir, "upload-"));
  const tempPath = join(tempDir, "incoming.jpg");
  try {
    // A red name is never hashed: the key is only a retry aid and the ingest
    // path below rejects the name without reading the content. The body is
    // still drained to the temporary file so the client gets the clear answer.
    const contentHash = await receiveBody(
      req,
      tempPath,
      maxBytes,
      preCheck.classification === "red" ? null : expectedHash,
    );
    if (contentHash !== null) {
      // A retry after a lost response: the bytes may already be registered.
      // The name is policy-checked first with the same lazy metadata access as
      // the ingest pipeline - red or unknown skips every read, sanitize and
      // lookup below and falls through to the normal ingest pipeline.
      let tempBytes: Buffer<ArrayBufferLike> | null = null;
      const readTemp = (): Buffer<ArrayBufferLike> => (tempBytes ??= readFileSync(tempPath));
      const retry = options.plugin.evaluate({
        assetId: "pending",
        filename: name,
        metadataLabels: () => inspectJpeg(readTemp()).xmpLabels,
        provenanceKnown: true,
      });
      if (retry.classification === "green" || retry.classification === "yellow") {
        // An upload is stored under the hash of its sanitized derivative (its
        // only archived copy), so resolve by the derivative hash the same bytes
        // deterministically produce - the raw-byte hash above only verifies the
        // client's claim.
        let lookupHash: string | null = null;
        try {
          lookupHash = createHash("sha256").update(sanitizeJpeg(readTemp()).data).digest("hex");
        } catch {
          // Malformed bytes: no reuse; the ingest pipeline reports the hold.
        }
        const existing = lookupHash === null
          ? null
          : options.repo.findAssetByContentHash(lookupHash, uploadVolumeIdentity);
        if (existing !== null) {
          return {
            assetId: existing.id,
            classification: existing.classification,
            reasonCode: existing.reasonCode,
            reused: true,
          };
        }
      }
    }
    const outcome = ingestFile(
      {
        repo: options.repo,
        plugin: options.plugin,
        mediaDir: config.mediaDir,
        volumeIdentity: () => uploadVolumeIdentity,
      },
      {
        sourcePath: tempPath,
        volumeRoot: config.dataDir,
        volumeLabel: "Upload",
        volumeKind: "other",
        provenance: "manual",
        originalName: name,
        relativePath: null,
      },
    );
    if (
      outcome.status !== "accepted" || outcome.assetId === undefined ||
      (outcome.classification !== "green" && outcome.classification !== "yellow")
    ) {
      throw new AppError(
        outcome.classification === "red" ? ERROR_CODES.blocked : ERROR_CODES.policy,
        `upload ${outcome.status} by policy`,
        { classification: outcome.classification, reasonCode: outcome.reasonCode },
      );
    }
    return {
      assetId: outcome.assetId,
      classification: outcome.classification,
      reasonCode: outcome.reasonCode,
    };
  } finally {
    // The temporary copy is never the archive: it goes away on every path.
    rmSync(tempDir, { recursive: true, force: true });
  }
}
