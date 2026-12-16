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

export interface GraphClient {
  get(path: string, params?: Record<string, string>): Promise<GraphPage>;
}

export class HttpGraphClient implements GraphClient {
  private readonly baseUrl: string;
  private readonly accessToken: string;
  private readonly fetchFn: typeof fetch;

  constructor(baseUrl: string, accessToken: string, fetchFn: typeof fetch = fetch) {
    this.baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    this.accessToken = accessToken;
    this.fetchFn = fetchFn;
  }

  async get(path: string, params: Record<string, string> = {}): Promise<GraphPage> {
    const url = new URL(path.replace(/^\/+/, ""), this.baseUrl);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    let response: Response;
    try {
      // No redirects: a redirect could move the token-carrying request elsewhere.
      response = await this.fetchFn(url, {
        headers: { authorization: `Bearer ${this.accessToken}`, accept: "application/json" },
        redirect: "error",
      });
    } catch {
      throw new AppError(ERROR_CODES.unavailable, "graph request failed: network error");
    }
    if (!response.ok) {
      throw new AppError(ERROR_CODES.unavailable, `graph request failed: HTTP ${response.status}`);
    }
    const body = (await response.json()) as GraphPage;
    if (!Array.isArray(body.data)) throw new AppError(ERROR_CODES.unavailable, "graph response without data array");
    return body;
  }
}
