import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentToken } from "../app/routes.ts";
import type { RequestAccess } from "../app/access.ts";
import { resolveAgentToken, type AgentTokenStore } from "../agent/tokens.ts";
import { McpGuard, normalizeSourceAddress } from "./guard.ts";
import { findTool, toolsForCapabilities, type McpTool } from "./tools.ts";

/**
 * MCP Streamable HTTP endpoint (#54, #66, #120).
 *
 * This is a transport adapter, not a second permission system: every tool call
 * is forwarded to the existing Agent API with the same capability token, so the
 * route checks stay the source of truth. No approval, publish, settings or
 * source-expansion tool exists here.
 *
 * Two credential forms resolve through the same `McpGuard` and token store:
 * `Authorization: Bearer <token>` (takes precedence whenever the header is
 * present) and `?access=<secret>` on the POST URL for `agent connect` capability
 * URLs (#120). Both are secrets; the audit trail records only the non-secret
 * token row id, never the presented value. A browser cookie or UI session
 * header never authenticates MCP.
 *
 * Stateless-friendly: one POST endpoint, no server-initiated stream, no state
 * beyond the request. `Mcp-Session-Id` is accepted but not required or echoed.
 */

/**
 * How the MCP adapter reaches the Agent API of the server that hosts it: the
 * loopback TCP port, or the Unix socket the request arrived on (#86).
 */
export type McpAgentApiTarget = { port: number } | { socketPath: string };

export interface McpContext {
  agentTokens?: Map<string, AgentToken>;
  /** Persistent tokens from SQLite; resolved after the environment map. */
  agentTokenStore?: AgentTokenStore;
  access: RequestAccess;
  /** This server's own Agent API, for forwarding tool calls. */
  agentApi: McpAgentApiTarget;
  /** In-memory throttle/lockout; one instance per server process. */
  guard?: McpGuard;
  /** One non-secret audit row per `tools/call`; never receives arguments. */
  audit?: (event: McpAuditEvent) => void;
}

/** Deliberately argument-free: no tool arguments, captions or file names. */
export interface McpAuditEvent {
  /** Non-secret token identity (row id, or the hash for env tokens). */
  tokenId: string;
  capabilities: string[];
  tool: string;
  /** Capability the tool requires; null for an unknown tool. */
  capability: string | null;
  outcome: "allowed" | "denied" | "failed";
  result: "ok" | "error";
}

/** Fallback for direct callers; the app server passes one shared instance. */
const DEFAULT_GUARD = new McpGuard();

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

/**
 * Resolve the presented credential. `Authorization` takes precedence: any
 * Authorization header suppresses `?access`, so an invalid Bearer never falls
 * back to a valid URL secret. Only when the header is absent is `access` read
 * from the request URL query.
 */
function credentialOf(req: IncomingMessage): string {
  const authorization = req.headers.authorization;
  if (authorization !== undefined) {
    return typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : "";
  }
  try {
    return new URL(req.url ?? "/", "http://localhost").searchParams.get("access") ?? "";
  } catch {
    return "";
  }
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

/** One constant answer for missing, unknown, expired and revoked tokens. */
function sendUnauthorized(res: ServerResponse): void {
  sendJson(res, 401, { error: { code: "unauthorized", message: "agent capability token required" } }, {
    "www-authenticate": "Bearer",
  });
}

/** Same body for the token throttle and the source lockout: no side channel. */
function sendRateLimited(res: ServerResponse, retryAfterSeconds: number): void {
  sendJson(res, 429, { error: { code: "rate_limited", message: "too many requests" } }, {
    "retry-after": String(retryAfterSeconds),
  });
}

function auditToolCall(
  ctx: McpContext,
  entry: { id: string; capabilities: string[] },
  tool: string,
  capability: string | null,
  outcome: McpAuditEvent["outcome"],
  result: McpAuditEvent["result"],
): void {
  if (ctx.audit === undefined) return;
  try {
    ctx.audit({
      tokenId: entry.id,
      capabilities: [...entry.capabilities],
      tool: tool.length > 100 ? tool.slice(0, 100) : tool,
      capability,
      outcome,
      result,
    });
  } catch (error) {
    // The audit trail must never turn a tool answer into a transport error.
    console.error("mcp audit write failed:", error);
  }
}

async function forward(
  ctx: McpContext,
  bearer: string,
  request: { method: "GET" | "POST"; path: string; body?: unknown },
): Promise<{ ok: boolean; status: number; text: string }> {
  // Local only: the public proxy path never re-enters here. The token is
  // forwarded as a header and never logged or returned. Over a Unix socket the
  // inner request goes to the same socket the MCP request arrived on, so the
  // peer stays host-local instead of pretending to be TCP 127.0.0.1 (#86).
  const payload = request.body === undefined ? undefined : JSON.stringify(request.body);
  const headers: Record<string, string | number> = {
    authorization: `Bearer ${bearer}`,
    "content-type": "application/json",
  };
  if (payload !== undefined) headers["content-length"] = Buffer.byteLength(payload);
  return new Promise((resolveForward, rejectForward) => {
    const inner = httpRequest({
      method: request.method,
      path: request.path,
      headers,
      ...("socketPath" in ctx.agentApi
        ? { socketPath: ctx.agentApi.socketPath }
        : { host: "127.0.0.1", port: ctx.agentApi.port }),
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolveForward({
        ok: (response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 300,
        status: response.statusCode ?? 0,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", rejectForward);
    });
    inner.on("error", rejectForward);
    inner.end(payload);
  });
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
  const guard = ctx.guard ?? DEFAULT_GUARD;
  // The source bucket is the TCP peer (or its normalized IPv4 form), never a
  // forwarded header. Checked before the credential lookup so a blocked source
  // gets the same 429 for valid and invalid tokens.
  const source = normalizeSourceAddress(req.socket?.remoteAddress);
  const sourceDecision = guard.checkSource(source);
  if (!sourceDecision.allowed) {
    sendRateLimited(res, sourceDecision.retryAfterSeconds);
    return;
  }
  // Bearer header or capability URL `?access`: a browser cookie (or
  // x-session-token) never authenticates MCP.
  const bearer = credentialOf(req);
  const entry = resolveAgentToken(ctx.agentTokens, ctx.agentTokenStore, bearer);
  if (entry === null) {
    guard.recordFailure(source);
    sendUnauthorized(res);
    return;
  }
  guard.recordSuccess(source);
  const tokenDecision = guard.checkToken(entry.id);
  if (!tokenDecision.allowed) {
    sendRateLimited(res, tokenDecision.retryAfterSeconds);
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
      auditToolCall(ctx, entry, typeof name === "string" ? name : "invalid", null, "denied", "error");
      respond(req, res, rpcError(id, -32602, "tool name required"));
      return;
    }
    const tool = findTool(name);
    if (!tool) {
      auditToolCall(ctx, entry, name, null, "denied", "error");
      respond(req, res, rpcError(id, -32602, `unknown tool: ${name}`));
      return;
    }
    if (!entry.capabilities.includes(tool.capability)) {
      // Hidden from tools/list, so "not available" is a protocol error, not a
      // tool execution failure; the capability name stays server-side.
      auditToolCall(ctx, entry, name, tool.capability, "denied", "error");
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
      auditToolCall(ctx, entry, name, tool.capability, "failed", "error");
      respond(req, res, rpcError(id, -32602, error instanceof Error ? error.message : "invalid arguments"));
      return;
    }
    try {
      const inner = await forward(ctx, bearer, request);
      auditToolCall(ctx, entry, name, tool.capability, inner.ok ? "allowed" : "failed", inner.ok ? "ok" : "error");
      respond(req, res, rpcResult(id, {
        content: [{ type: "text", text: inner.text === "" ? `HTTP ${inner.status}` : inner.text }],
        isError: !inner.ok,
      }));
    } catch {
      auditToolCall(ctx, entry, name, tool.capability, "failed", "error");
      respond(req, res, toolError(id, "local Agent API is unreachable"));
    }
    return;
  }

  respond(req, res, rpcError(id, -32601, `method not found: ${method}`));
}
