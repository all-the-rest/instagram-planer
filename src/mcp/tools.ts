import type { AgentCapability } from "../agent/tokens.ts";

/**
 * MCP tool catalog (#54): a thin adapter over a subset of the Agent API
 * surface - draft reads and changes, comments and suggestions. Each tool names
 * the capability it needs and the exact Agent API request it forwards. There
 * is deliberately no approval, publish, settings or source expansion tool, no
 * archive tool, and no tool that creates a draft directly.
 */

export interface McpTool {
  name: string;
  description: string;
  /** Agent capability required for both listing and calling. */
  capability: AgentCapability;
  inputSchema: Record<string, unknown>;
  request: (args: Record<string, unknown>) => { method: "GET" | "POST"; path: string; body?: unknown };
}

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
}

function draftPath(args: Record<string, unknown>, suffix = ""): string {
  return `/api/v1/drafts/${encodeURIComponent(requireString(args, "draftId"))}${suffix}`;
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: "draft_list",
    description: "List local drafts (id, format, status, caption, revision).",
    capability: "draft:read",
    inputSchema: objectSchema({}),
    request: () => ({ method: "GET", path: "/api/v1/drafts" }),
  },
  {
    name: "draft_get",
    description: "Read one draft with its ordered images, people and policy warnings.",
    capability: "draft:read",
    inputSchema: objectSchema({ draftId: { type: "string" } }, ["draftId"]),
    request: (args) => ({ method: "GET", path: draftPath(args) }),
  },
  {
    name: "draft_changes",
    description: "List change events of a draft after a sequence cursor.",
    capability: "draft:read",
    inputSchema: objectSchema({
      draftId: { type: "string" },
      after: { type: "number", description: "Last seen sequence number (default 0)." },
    }, ["draftId"]),
    request: (args) => {
      const after = args["after"];
      if (after !== undefined && typeof after !== "number") throw new Error("after must be a number");
      return { method: "GET", path: draftPath(args, `/changes${after === undefined ? "" : `?after=${after}`}`) };
    },
  },
  {
    name: "draft_comments",
    description: "List comments of a draft.",
    capability: "draft:read",
    inputSchema: objectSchema({ draftId: { type: "string" } }, ["draftId"]),
    request: (args) => ({ method: "GET", path: draftPath(args, "/comments") }),
  },
  {
    name: "comment_create",
    description: "Write a comment on a draft (optionally on an image or field). Use an idempotencyKey so a retry does not duplicate it.",
    capability: "comment:write",
    inputSchema: objectSchema({
      draftId: { type: "string" },
      body: { type: "string" },
      targetKind: { type: "string", enum: ["post", "image", "field"] },
      assetId: { type: "string" },
      field: { type: "string" },
      replyTo: { type: "string" },
      idempotencyKey: { type: "string" },
    }, ["draftId", "body"]),
    request: (args) => {
      const body: Record<string, unknown> = {
        body: requireString(args, "body"),
        targetKind: optionalString(args, "targetKind") ?? "post",
      };
      for (const name of ["assetId", "field", "replyTo", "idempotencyKey"]) {
        const value = optionalString(args, name);
        if (value !== undefined) body[name] = value;
      }
      return { method: "POST", path: draftPath(args, "/comments"), body };
    },
  },
  {
    name: "suggestion_list",
    description: "List field-level suggestions of a draft.",
    capability: "draft:read",
    inputSchema: objectSchema({ draftId: { type: "string" } }, ["draftId"]),
    request: (args) => ({ method: "GET", path: draftPath(args, "/suggestions") }),
  },
  {
    name: "suggestion_create",
    description: "Propose field-level changes against a known draft revision. The human accepts or discards it; the agent never applies it.",
    capability: "suggest:write",
    inputSchema: objectSchema({
      draftId: { type: "string" },
      baseRevision: { type: "number" },
      changes: { type: "object" },
      commentId: { type: "string" },
    }, ["draftId", "baseRevision", "changes"]),
    request: (args) => {
      const baseRevision = args["baseRevision"];
      if (typeof baseRevision !== "number") throw new Error("baseRevision must be a number");
      const changes = args["changes"];
      if (changes === null || typeof changes !== "object" || Array.isArray(changes)) {
        throw new Error("changes must be an object");
      }
      const body: Record<string, unknown> = { baseRevision, changes };
      const commentId = optionalString(args, "commentId");
      if (commentId !== undefined) body["commentId"] = commentId;
      return { method: "POST", path: draftPath(args, "/suggestions"), body };
    },
  },
];

export function toolsForCapabilities(capabilities: readonly string[]): McpTool[] {
  return MCP_TOOLS.filter((tool) => capabilities.includes(tool.capability));
}

export function findTool(name: string): McpTool | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
