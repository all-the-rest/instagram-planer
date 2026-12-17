import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isValidImageId,
  startImageServer,
  type ImageServerOptions,
  type RunningImageServer,
} from "./image-server.ts";

/**
 * Standalone image child. It receives approved JPEG bytes over stdin and
 * nothing else: no filesystem paths, no tunnel/Meta/agent tokens, no app code.
 * Stdin carries the initial job, then control lines:
 *   {"op":"invalidate"} | {"op":"add","id":...,"dataBase64":...}
 *   {"op":"remove","id":...} | {"op":"shutdown"}
 * Stdout carries {"ready":true,"port":N} once, then one {"ack":op} per state
 * change so the parent can wait until a registration is actually visible.
 * Diagnostics go to stderr without ids/urls.
 */

interface ChildFile {
  id: string;
  dataBase64: string;
}

interface ChildInput {
  files: ChildFile[];
  deadlineAt?: string;
  maxRequests?: number;
  maxBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidDataBase64(data: unknown): data is string {
  return typeof data === "string" && data.length > 0 && data.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(data);
}

/** Only the documented fields are ever read; extras (paths, tokens) are ignored. */
function parseInput(text: string): ChildInput {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("invalid json");
  }
  if (!isRecord(raw) || !Array.isArray(raw["files"])) throw new Error("invalid job");

  const files: ChildFile[] = [];
  for (const entry of raw["files"]) {
    if (!isRecord(entry)) throw new Error("invalid file entry");
    const id = entry["id"];
    const data = entry["dataBase64"];
    if (typeof id !== "string" || !isValidImageId(id)) throw new Error("invalid image id");
    if (!isValidDataBase64(data)) throw new Error("invalid image data");
    files.push({ id, dataBase64: data });
  }

  const result: ChildInput = { files };
  const deadline = raw["deadlineAt"];
  if (deadline !== undefined) {
    if (typeof deadline !== "string" || Number.isNaN(Date.parse(deadline))) throw new Error("invalid deadline");
    result.deadlineAt = deadline;
  }
  const maxRequests = raw["maxRequests"];
  if (maxRequests !== undefined) {
    if (typeof maxRequests !== "number" || !Number.isSafeInteger(maxRequests) || maxRequests < 1) {
      throw new Error("invalid maxRequests");
    }
    result.maxRequests = maxRequests;
  }
  const maxBytes = raw["maxBytes"];
  if (maxBytes !== undefined) {
    if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error("invalid maxBytes");
    }
    result.maxBytes = maxBytes;
  }
  return result;
}

/** Find the first balanced JSON object, tolerating a pretty-printed fragment. */
function extractJsonObject(text: string): { json: string; rest: string } | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return { json: text.slice(start, index + 1), rest: text.slice(index + 1) };
    }
  }
  return undefined;
}

function readInput(
  onControl: (message: Record<string, unknown>) => void,
): { input: Promise<ChildInput>; onData: (chunk: string) => void; onEnd: () => void } {
  let buffered = "";
  let settled = false;
  let resolveInput: (value: ChildInput) => void = () => {};
  let rejectInput: (error: Error) => void = () => {};
  const input = new Promise<ChildInput>((resolveValue, rejectValue) => {
    resolveInput = resolveValue;
    rejectInput = rejectValue;
  });

  const handleControlLines = (): void => {
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line !== "") {
        try {
          const message: unknown = JSON.parse(line);
          if (isRecord(message) && typeof message["op"] === "string") onControl(message);
        } catch {
          // Malformed control input is ignored; it can never select an id/path.
        }
      }
      newline = buffered.indexOf("\n");
    }
  };

  return {
    input,
    onData: (chunk: string) => {
      buffered += chunk;
      if (!settled) {
        const extracted = extractJsonObject(buffered);
        if (extracted) {
          buffered = extracted.rest;
          settled = true;
          try {
            resolveInput(parseInput(extracted.json));
          } catch (error) {
            rejectInput(error instanceof Error ? error : new Error("invalid input"));
          }
        } else if (buffered.length > 1_000_000) {
          settled = true;
          rejectInput(new Error("input too large"));
        }
      }
      if (settled) handleControlLines();
    },
    onEnd: () => {
      if (!settled) {
        settled = true;
        try {
          resolveInput(parseInput(buffered.trim()));
        } catch (error) {
          rejectInput(error instanceof Error ? error : new Error("invalid input"));
        }
      } else {
        onControl({ op: "shutdown" });
      }
    },
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  let server: RunningImageServer | undefined;
  let shutdownStarted = false;
  const shutdown = (): void => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    void (async () => {
      try {
        await server?.close();
      } catch {
        // Best effort: the process is about to exit either way.
      }
      process.exit(0);
    })();
  };

  const ack = (operation: string): void => {
    process.stdout.write(`${JSON.stringify({ ack: operation })}\n`);
  };
  const reader = readInput((message) => {
    const operation = String(message["op"]);
    if (operation === "shutdown") {
      shutdown();
      return;
    }
    if (operation === "invalidate") {
      server?.invalidate();
      ack(operation);
      return;
    }
    if (operation === "add") {
      const id = message["id"];
      const data = message["dataBase64"];
      if (typeof id === "string" && isValidImageId(id) && isValidDataBase64(data)) {
        server?.addFile(id, Buffer.from(data, "base64"));
      }
      ack(operation);
      return;
    }
    if (operation === "remove") {
      const id = message["id"];
      if (typeof id === "string" && isValidImageId(id)) server?.removeFile(id);
      ack(operation);
    }
  });
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => reader.onData(chunk));
  process.stdin.on("end", () => reader.onEnd());
  process.stdin.on("error", () => shutdown());
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // Never leave a backpressured stderr pipe blocking shutdown.
  process.stderr.resume();

  const input = await reader.input;
  const files = new Map<string, Buffer>();
  for (const file of input.files) files.set(file.id, Buffer.from(file.dataBase64, "base64"));

  const options: ImageServerOptions = {};
  if (input.deadlineAt !== undefined) options.deadlineAt = new Date(input.deadlineAt);
  if (input.maxRequests !== undefined) options.maxRequests = input.maxRequests;
  if (input.maxBytes !== undefined) options.maxBytes = input.maxBytes;

  server = await startImageServer(files, options);
  process.stdout.write(`${JSON.stringify({ ready: true, port: server.port })}\n`);

  if (input.deadlineAt !== undefined) {
    const timer = setTimeout(shutdown, Math.max(0, new Date(input.deadlineAt).getTime() - Date.now()));
    timer.unref();
  }
}

if (isMainModule()) {
  main().catch(() => {
    process.stderr.write("image-child: invalid job or startup failure\n");
    process.exit(1);
  });
}
