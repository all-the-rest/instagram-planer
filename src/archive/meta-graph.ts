import { AppError, ERROR_CODES } from "../core/errors.ts";

/**
 * Minimal Meta Graph client. The access token is sent in the Authorization
 * header (never in a URL), and errors never include the URL or token, so
 * nothing secret can reach logs.
 */

export interface GraphPaging {
  cursors?: { after?: string; before?: string };
  next?: string;
}

export interface GraphPage {
  data: Record<string, unknown>[];
  paging?: GraphPaging;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface GraphClient {
  get(path: string, params?: Record<string, string>): Promise<GraphPage>;
  /**
   * Single-node read (`GET /{id}`). Meta answers a node with a flat JSON
   * object, not the `{ data: [...] }` list envelope, so this must not go
   * through `get()`.
   */
  getNode(path: string, params?: Record<string, string>): Promise<Record<string, unknown>>;
  /**
   * Form-encoded POST. Callers supply only the path and API form fields; the
   * access token stays in the Authorization header and is never placed in a
   * URL, query string or form field.
   */
  post(path: string, form: Record<string, string>): Promise<Record<string, unknown>>;
}

export class HttpGraphClient implements GraphClient {
  private readonly baseUrl: string;
  readonly #accessToken: string;
  private readonly fetchFn: typeof fetch;

  constructor(baseUrl: string, accessToken: string, fetchFn: typeof fetch = fetch) {
    this.baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    this.#accessToken = accessToken;
    this.fetchFn = fetchFn;
  }

  /**
   * Relative API path to URL. An absolute path (or a protocol-relative one)
   * would resolve to another host and carry the bearer token there, so only
   * `/...` paths are accepted.
   */
  private urlFor(path: string): URL {
    if (!path.startsWith("/") || path.startsWith("//")) {
      throw new AppError(ERROR_CODES.validation, "graph path must be a relative API path");
    }
    const url = new URL(path.replace(/^\/+/, ""), this.baseUrl);
    // WHATWG URL normalizes tabs and backslashes, so a crafted path component
    // can still escape to another host: pin the origin after parsing.
    if (url.origin !== new URL(this.baseUrl).origin) {
      throw new AppError(ERROR_CODES.validation, "graph path must stay on the Graph host");
    }
    return url;
  }

  async get(path: string, params: Record<string, string> = {}): Promise<GraphPage> {
    const body = await this.fetchJson(path, params);
    if (!isRecord(body) || !Array.isArray(body["data"])) {
      throw new AppError(ERROR_CODES.unavailable, "graph response without data array");
    }
    return body as unknown as GraphPage;
  }

  async getNode(path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const body = await this.fetchJson(path, params);
    if (!isRecord(body)) throw new AppError(ERROR_CODES.unavailable, "graph response without JSON object");
    return body;
  }

  /** One authenticated JSON read; the token never leaves the header. */
  private async fetchJson(path: string, params: Record<string, string>): Promise<unknown> {
    const url = this.urlFor(path);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response: Response;
    try {
      // No redirects: a redirect could move the token-carrying request elsewhere.
      response = await this.fetchFn(url, {
        headers: { authorization: `Bearer ${this.#accessToken}`, accept: "application/json" },
        redirect: "error",
      });
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "graph request failed: network error");
    }
    if (!response.ok) {
      throw new AppError(ERROR_CODES.unavailable, `graph request failed: HTTP ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "graph response was not JSON");
    }
  }

  async post(path: string, form: Record<string, string>): Promise<Record<string, unknown>> {
    // Deliberately no query params: neither the token nor any form value is
    // ever copied into the URL (URLs can end up in logs and redirect targets).
    const url = this.urlFor(path);
    const body = new URLSearchParams(form).toString();
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.#accessToken}`,
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
        redirect: "error",
      });
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "graph request failed: network error");
    }
    if (!response.ok) {
      throw new AppError(ERROR_CODES.unavailable, `graph request failed: HTTP ${response.status}`);
    }
    // Errors are generic on purpose: no URL, token or response body is echoed.
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "graph response was not JSON");
    }
    if (!isRecord(parsed)) throw new AppError(ERROR_CODES.unavailable, "graph response without JSON object");
    return parsed;
  }
}
