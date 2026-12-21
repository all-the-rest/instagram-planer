/**
 * Test-only Meta Graph stand-in. Nothing here performs network I/O: the class
 * implements the same small `GraphClient` surface as `src/archive/meta-graph.ts`
 * and returns scripted JSON. All bytes are synthetic.
 */

import type { GraphClient, GraphPage } from "../../src/archive/meta-graph.ts";
import { AppError, ERROR_CODES } from "../../src/core/errors.ts";

export interface GraphCall {
  method: "get" | "post";
  path: string;
  params: Record<string, string>;
  form: Record<string, string>;
}

export type GetResult = GraphPage | GraphPage[];
export type GetHandler = (call: GraphCall) => GetResult | Promise<GetResult>;
export type PostHandler = (call: GraphCall) => Record<string, unknown> | Promise<Record<string, unknown>>;
export type TokenOperation = "refresh" | "revoke" | "permissions";

/** HTTP-like errors: no URL, token or response body is ever included. */
export function httpGraphError(status: number, label = "graph error"): AppError {
  return new AppError(ERROR_CODES.unavailable, `graph request failed: HTTP ${status} ${label}`);
}

export function rateLimitError(): AppError {
  return httpGraphError(429, "rate limit exceeded");
}

/** 401-style token error, used for refresh/revocation/permission failures. */
export function tokenAuthError(status = 401): AppError {
  return new AppError(ERROR_CODES.unauthorized, `graph request failed: HTTP ${status}`);
}

/** Meta sends quota/status either wrapped in `data[0]` or at the top level. */
export function quotaPage(total: number, usage: number, shape: "data" | "top" = "data"): GraphPage {
  if (shape === "top") return { quota_total: total, quota_usage: usage } as unknown as GraphPage;
  return { data: [{ quota_total: total, quota_usage: usage }] };
}

function errorFactory(value: Error | (() => Error)): () => Error {
  return value instanceof Error ? () => value : value;
}

function getHandler(value: GetHandler | GetResult): GetHandler {
  return typeof value === "function" ? (value as GetHandler) : () => value;
}

function postHandler(value: PostHandler | Record<string, unknown>): PostHandler {
  return typeof value === "function" ? (value as PostHandler) : () => value;
}

const TOKEN_MARKERS: Record<TokenOperation, string> = {
  refresh: "refresh",
  revoke: "revoke",
  permissions: "permissions",
};

/**
 * Configurable GraphClient fake.
 *
 * Defaults: unknown GET paths return `{ data: [] }`, unknown POST paths `{}`,
 * `/{id}/media` returns `cont_N`, `/{id}/media_publish` returns `media_N`,
 * quota is {total:100, usage:3}, container status defaults to `FINISHED`.
 * Register exact paths with `onGet`/`onPost` or the script factory to override.
 */
export class FakeMetaGraph implements GraphClient {
  readonly calls: GraphCall[] = [];

  private readonly getRoutes = new Map<string, GetHandler>();
  private readonly postRoutes = new Map<string, PostHandler>();
  private readonly getFailures = new Map<string, () => Error>();
  private readonly postFailures = new Map<string, () => Error>();
  private readonly tokenFailures = new Map<TokenOperation, () => Error>();
  private readonly details = new Map<string, Record<string, unknown>>();
  private readonly nodeRoutes = new Map<string, Record<string, unknown>>();
  private readonly children = new Map<string, string[]>();

  private statusCodes: string[] = [];
  private statusDefault = "FINISHED";
  private statusTopLevel = false;
  private quota: GraphPage = quotaPage(100, 3);
  private publishExtra: Record<string, unknown> = {};
  private publishShape: "top" | "data" = "top";
  private containerSeq = 0;
  private mediaSeq = 0;

  onGet(path: string, handler: GetHandler): this {
    this.getRoutes.set(path, handler);
    return this;
  }

  /**
   * A single-node answer: Meta returns a flat object for `GET /{id}`.
   * Registered separately from `onGet` so a test cannot accidentally hide the
   * list-vs-node shape difference behind the `{ data: [...] }` wrapper.
   */
  onNode(path: string, record: Record<string, unknown>): this {
    this.nodeRoutes.set(path, record);
    return this;
  }

  onPost(path: string, handler: PostHandler): this {
    this.postRoutes.set(path, handler);
    return this;
  }

  /** Inject an HTTP-like AppError for one exact GET path. */
  failGet(path: string, error: Error | (() => Error)): this {
    this.getFailures.set(path, errorFactory(error));
    return this;
  }

  failPost(path: string, error: Error | (() => Error)): this {
    this.postFailures.set(path, errorFactory(error));
    return this;
  }

  rateLimit(path: string): this {
    return this.failGet(path, rateLimitError());
  }

  failToken(operation: TokenOperation, error: Error | (() => Error)): this {
    this.tokenFailures.set(operation, errorFactory(error));
    return this;
  }

  /** Cursor-driven pages: an `after` cursor selects the following page. */
  addPaged(path: string, pages: readonly GraphPage[]): this {
    const byCursor = new Map<string, number>();
    pages.forEach((page, index) => {
      const after = page.paging?.cursors?.after;
      if (after !== undefined) byCursor.set(after, index + 1);
    });
    return this.onGet(path, (call) => {
      const after = call.params["after"];
      const index = after === undefined ? 0 : byCursor.get(after) ?? pages.length;
      return pages[index] ?? { data: [] };
    });
  }

  setChildren(mediaId: string, ids: readonly string[], pageSize = 4): this {
    const path = `/${mediaId}/children`;
    const pages: GraphPage[] = [];
    for (let i = 0; i < ids.length; i += pageSize) {
      const chunk = ids.slice(i, i + pageSize);
      const after = i + pageSize < ids.length ? `child-${i + pageSize}` : undefined;
      pages.push({
        data: chunk.map((id) => ({ id })),
        ...(after === undefined ? {} : { paging: { cursors: { after } } }),
      });
    }
    if (pages.length === 0) pages.push({ data: [] });
    return this.addPaged(path, pages);
  }

  setStatusSequence(codes: readonly string[], topLevel = false): this {
    this.statusCodes = [...codes];
    this.statusTopLevel = topLevel;
    return this;
  }

  setStatusDefault(code: string): this {
    this.statusDefault = code;
    return this;
  }

  setQuota(page: GraphPage): this {
    this.quota = page;
    return this;
  }

  setDetails(path: string, record: Record<string, unknown>): this {
    this.details.set(path, record);
    return this;
  }

  /** `data`-shaped warnings/config_issue are parsed just like top-level ones. */
  setPublishResponse(extra: Record<string, unknown>, shape: "top" | "data" = "top"): this {
    this.publishExtra = extra;
    this.publishShape = shape;
    return this;
  }

  setPublishWarnings(warnings: readonly string[]): this {
    return this.setPublishResponse({ warnings: [...warnings] });
  }

  setConfigIssue(issue: unknown): this {
    return this.setPublishResponse({ config_issue: issue });
  }

  private tokenFailure(operation: TokenOperation): Error | undefined {
    return this.tokenFailures.get(operation)?.();
  }

  async get(path: string, params: Record<string, string> = {}): Promise<GraphPage> {
    this.calls.push({ method: "get", path, params, form: {} });

    const injected = this.getFailures.get(path);
    if (injected) throw injected();
    for (const [operation, marker] of Object.entries(TOKEN_MARKERS) as [TokenOperation, string][]) {
      if (operation !== "permissions" && path.includes(marker)) {
        const failure = this.tokenFailure(operation);
        if (failure) throw failure;
      }
    }
    if (path.includes("permissions")) {
      const failure = this.tokenFailure("permissions");
      if (failure) throw failure;
    }
    const handler = this.getRoutes.get(path);
    if (handler) {
      const result = await handler({ method: "get", path, params, form: {} });
      if (!Array.isArray(result)) return result;
      // A custom handler may return raw pages; numeric `after` selects the
      // page index, otherwise the first page is used.
      const after = params["after"];
      const index = after === undefined ? 0 : Number.parseInt(after, 10);
      return (Number.isInteger(index) ? result[index] : result[0]) ?? { data: [] };
    }

    const fields = params["fields"] ?? "";
    if (fields.includes("status_code")) {
      const status = this.statusCodes.shift() ?? this.statusDefault;
      if (this.statusTopLevel) return { status_code: status } as unknown as GraphPage;
      return { data: [{ status_code: status }] };
    }
    if (path.includes("content_publishing_limit")) return this.quota;
    if (path.endsWith("/children")) {
      return { data: (this.children.get(path) ?? []).map((id) => ({ id })) };
    }
    const detail = this.details.get(path);
    if (detail !== undefined) return { data: [detail] };
    return { data: [] };
  }

  /**
   * Node reads answer a flat object, exactly like Meta's `GET /{id}`. Only
   * routes registered with `onNode` (or `setDetails`) exist; anything else is
   * an unexpected read and fails loudly instead of returning an empty list.
   */
  async getNode(path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    this.calls.push({ method: "get", path, params, form: {} });
    const injected = this.getFailures.get(path);
    if (injected) throw injected();
    const node = this.nodeRoutes.get(path) ?? this.details.get(path);
    if (node === undefined) throw new Error(`unexpected node read: ${path}`);
    return { ...node };
  }

  async post(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    this.calls.push({ method: "post", path, params: {}, form });

    const injected = this.postFailures.get(path);
    if (injected) throw injected();
    for (const [operation, marker] of Object.entries(TOKEN_MARKERS) as [TokenOperation, string][]) {
      if (operation === "permissions") continue;
      if (path.includes(marker)) {
        const failure = this.tokenFailure(operation);
        if (failure) throw failure;
      }
    }

    const handler = this.postRoutes.get(path);
    if (handler) return await handler({ method: "post", path, params: {}, form });

    if (path.includes("refresh")) return { access_token: "long-token", token_type: "Bearer", expires_in: 5_184_000 };
    if (path.includes("revoke")) return {};
    if (path.endsWith("/media_publish")) {
      this.mediaSeq += 1;
      const extra = this.publishExtra;
      if (this.publishShape === "data") return { id: `media_${this.mediaSeq}`, data: [extra] };
      return { id: `media_${this.mediaSeq}`, ...extra };
    }
    if (path.endsWith("/media")) {
      this.containerSeq += 1;
      return { id: `cont_${this.containerSeq}` };
    }
    return {};
  }

  callsFor(method: GraphCall["method"]): GraphCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  containerPosts(): GraphCall[] {
    return this.calls.filter((call) => call.method === "post" && call.path.endsWith("/media"));
  }

  publishPosts(): GraphCall[] {
    return this.calls.filter((call) => call.method === "post" && call.path.endsWith("/media_publish"));
  }
}

export interface GraphScript {
  get?: Record<string, GetHandler | GetResult>;
  post?: Record<string, PostHandler | Record<string, unknown>>;
  failGet?: Record<string, Error | (() => Error)>;
  failPost?: Record<string, Error | (() => Error)>;
  pages?: Record<string, readonly GraphPage[]>;
  children?: Record<string, readonly string[]>;
  details?: Record<string, Record<string, unknown>>;
  quota?: GraphPage;
  statusCodes?: readonly string[];
  statusDefault?: string;
  statusTopLevel?: boolean;
  publishResponse?: { extra: Record<string, unknown>; shape?: "top" | "data" };
  tokenFailures?: Partial<Record<TokenOperation, Error>>;
}

/** Factory for short, declarative test scripts. */
export function createMetaGraphMock(script: GraphScript = {}): FakeMetaGraph {
  const mock = new FakeMetaGraph();
  for (const [path, value] of Object.entries(script.get ?? {})) mock.onGet(path, getHandler(value));
  for (const [path, value] of Object.entries(script.post ?? {})) mock.onPost(path, postHandler(value));
  for (const [path, value] of Object.entries(script.failGet ?? {})) mock.failGet(path, value);
  for (const [path, value] of Object.entries(script.failPost ?? {})) mock.failPost(path, value);
  for (const [path, value] of Object.entries(script.pages ?? {})) mock.addPaged(path, value);
  for (const [mediaId, value] of Object.entries(script.children ?? {})) mock.setChildren(mediaId, value);
  for (const [path, value] of Object.entries(script.details ?? {})) mock.setDetails(path, value);
  if (script.quota !== undefined) mock.setQuota(script.quota);
  if (script.statusCodes !== undefined) mock.setStatusSequence(script.statusCodes, script.statusTopLevel === true);
  if (script.statusDefault !== undefined) mock.setStatusDefault(script.statusDefault);
  if (script.publishResponse !== undefined) {
    mock.setPublishResponse(script.publishResponse.extra, script.publishResponse.shape ?? "top");
  }
  for (const [operation, value] of Object.entries(script.tokenFailures ?? {}) as [TokenOperation, Error | undefined][]) {
    if (value !== undefined) mock.failToken(operation, value);
  }
  return mock;
}
