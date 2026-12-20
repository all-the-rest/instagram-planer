import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentToken } from "../app/routes.ts";
import type { RequestAccess } from "../app/access.ts";
import { findTool, toolsForCapabilities, type McpTool } from "./tools.ts";

/**
 * MCP Streamable HTTP endpoint (#54).
 *
 * This is a transport adapter, not a second permission system: every tool call
 * is forwarded to the existing Agent API with the same bearer capability token,
 * so the route checks stay the source of truth. No approval, publish, settings
 * or source-expansion tool exists here.
 *
 * Stateless-friendly: one POST endpoint, no server-initiated stream, no state
 * beyond the request. `Mcp-Session-Id` is accepted but not required or echoed.
 */

export interface McpContext {
  agentTokens?: Map<string, AgentToken>;
  access: RequestAccess;
  /** Loopback port of this server, for forwarding to the Agent API. */
  port: number;
}

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26"] as const;
const MAX_MCP_BODY = 1_000_000;
/** Reported to clients; kept in step with package.json instead of a literal. */
const SERVER_VERSION = (() => {
  try {
    const raw = readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** Distinguishes a capped body from a broken stream, so the status can differ. */
class BodyTooLarge extends Error {}

type JsonRpcId = string | number | null;

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function rpcError(id: JsonRpcId, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function rpcResult(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function toolError(id: JsonRpcId, text: string): Record<string, unknown> {
  return rpcResult(id, { content: [{ type: "text", text }], isError: true });
}

function bearerOf(req: IncomingMessage): string {
  const authorization = req.headers.authorization;
  return typeof authorization === "string" && authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (tooLarge) return; // keep consuming so the client is not reset
      if (size > MAX_MCP_BODY) {
        tooLarge = true;
        chunks.length = 0;
        rejectBody(new BodyTooLarge("too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!tooLarge) resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (!tooLarge) rejectBody(error);
    });
  });
}

function respond(req: IncomingMessage, res: ServerResponse, payload: Record<string, unknown>): void {
  const accept = String(req.headers.accept ?? "");
  const wantsSse = accept.includes("text/event-stream") && !accept.includes("application/json");
  if (wantsSse) {
    const json = JSON.stringify(payload);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.end(`event: message\ndata: ${json}\n\n`);
    return;
  }
  sendJson(res, 200, payload);
}

async function forward(
  ctx: McpContext,
  bearer: string,
  request: { method: "GET" | "POST"; path: string; body?: unknown },
): Promise<{ ok: boolean; status: number; text: string }> {
  // Loopback only: the public proxy path never re-enters here. The token is
  // forwarded as a header and never logged or returned.
  const response = await fetch(`http://127.0.0.1:${ctx.port}${request.path}`, {
    method: request.method,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  });
  return { ok: response.ok, status: response.status, text: await response.text() };
}

function toolDefinitions(tools: McpTool[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

export async function handleMcpRequest(req: IncomingMessage, res: ServerResponse, ctx: McpContext): Promise<void> {
  if (req.method !== "POST") {
    res.writeHead(405, { allow: "POST", "cache-control": "no-store" });
    res.end();
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== ctx.access.origin) {
    sendJson(res, 403, { error: { code: "policy", message: "cross-origin MCP request rejected" } });
    return;
  }
  const bearer = bearerOf(req);
  const entry = bearer === "" ? undefined : ctx.agentTokens?.get(bearer);
  if (!entry) {
    sendJson(res, 401, { error: { code: "unauthorized", message: "agent capability token required" } }, {
      "www-authenticate": "Bearer",
    });
    return;
  }
  const protocolHeader = req.headers["mcp-protocol-version"];
  if (typeof protocolHeader === "string" && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(protocolHeader)) {
    sendJson(res, 400, { error: { code: "validation", message: "unsupported MCP protocol version" } });
    return;
  }
  const contentType = String(req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    sendJson(res, 415, { error: { code: "validation", message: "MCP requests must be JSON" } });
    return;
  }
  const declaredLength = Number(req.headers["content-length"] ?? Number.NaN);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_MCP_BODY) {
    req.resume();
    sendJson(res, 413, { error: { code: "validation", message: "MCP request body too large" } }, { connection: "close" });
    return;
  }

  let raw: string;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      sendJson(res, 413, { error: { code: "validation", message: "MCP request body too large" } }, { connection: "close" });
    } else {
      sendJson(res, 400, { error: { code: "validation", message: "MCP request could not be read" } });
    }
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 200, rpcError(null, -32700, "parse error"));
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 200, rpcError(null, -32600, "invalid request"));
    return;
  }
  const message = parsed as JsonRpcMessage;
  const id: JsonRpcId = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
  const method = typeof message.method === "string" ? message.method : "";
  const params = message.params !== null && typeof message.params === "object" && !Array.isArray(message.params)
    ? message.params as Record<string, unknown>
    : {};
  if (message.jsonrpc !== "2.0" || method === "") {
    sendJson(res, 200, rpcError(id, -32600, "invalid request"));
    return;
  }
  if (method.startsWith("notifications/") || message.id === undefined) {
    // A message without an id is a notification: no response body at all.
    res.writeHead(202, { "cache-control": "no-store" });
    res.end();
    return;
  }

  if (method === "initialize") {
    const requested = typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "";
    const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    respond(req, res, rpcResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "instagram-planer", version: SERVER_VERSION },
    }));
    return;
  }
  if (method === "ping") {
    respond(req, res, rpcResult(id, {}));
    return;
  }
  if (method === "tools/list") {
    respond(req, res, rpcResult(id, { tools: toolDefinitions(toolsForCapabilities(entry.capabilities)) }));
    return;
  }
  if (method === "tools/call") {
    const name = params["name"];
    if (typeof name !== "string" || name === "") {
      respond(req, res, rpcError(id, -32602, "tool name required"));
      return;
    }
    const tool = findTool(name);
    if (!tool) {
      respond(req, res, rpcError(id, -32602, `unknown tool: ${name}`));
      return;
    }
    if (!entry.capabilities.includes(tool.capability)) {
      // Hidden from tools/list, so "not available" is a protocol error, not a
      // tool execution failure; the capability name stays server-side.
      respond(req, res, rpcError(id, -32602, `tool not available: ${name}`));
      return;
    }
    const args = params["arguments"] !== null && typeof params["arguments"] === "object" && !Array.isArray(params["arguments"])
      ? params["arguments"] as Record<string, unknown>
      : {};
    let request: { method: "GET" | "POST"; path: string; body?: unknown };
    try {
      request = tool.request(args);
    } catch (error) {
      respond(req, res, rpcError(id, -32602, error instanceof Error ? error.message : "invalid arguments"));
      return;
    }
    try {
      const inner = await forward(ctx, bearer, request);
      respond(req, res, rpcResult(id, {
        content: [{ type: "text", text: inner.text === "" ? `HTTP ${inner.status}` : inner.text }],
        isError: !inner.ok,
      }));
    } catch {
      respond(req, res, toolError(id, "local Agent API is unreachable"));
    }
    return;
  }

  respond(req, res, rpcError(id, -32601, `method not found: ${method}`));
}
