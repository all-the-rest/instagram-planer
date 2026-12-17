/**
 * Test-only OpenTunnel stand-in plus a tiny image fetch client. The SDK surface
 * is structural: no real relay, no credentials, no network beyond loopback URLs
 * handed to the fetch helper by the tests themselves.
 */

import type { TunnelConnectArgs, TunnelConnection, TunnelProvider } from "../../src/transport/tunnel.ts";

export interface TunnelMockOptions {
  /** Override the public base string for a route (default: loopback target). */
  publicBase?: (args: TunnelConnectArgs) => string;
  /** Simulate a failure while connecting. */
  failConnect?: Error;
  /** Simulate a throwing close during teardown. */
  failClose?: Error;
}

export class MockOpenTunnelSdk {
  readonly connectCalls: TunnelConnectArgs[] = [];
  readonly closeCalls: string[] = [];
  readonly removeCalls: string[] = [];
  readonly events: string[] = [];
  disposeCalls = 0;

  private readonly options: TunnelMockOptions;
  private connected = true;

  constructor(options: TunnelMockOptions = {}) {
    this.options = options;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  async connect(args: TunnelConnectArgs): Promise<TunnelConnection> {
    this.connectCalls.push(args);
    args.signal?.addEventListener("abort", () => this.events.push("abort"), { once: true });
    if (this.options.failConnect) throw this.options.failConnect;
    this.connected = true;
    this.events.push("connect");
    const base = this.options.publicBase?.(args) ?? `http://127.0.0.1:${args.localPort}`;
    return {
      urls: { [args.routeName]: base },
      close: async () => {
        this.closeCalls.push(args.routeName);
        this.events.push("close");
        if (this.options.failClose) throw this.options.failClose;
      },
    };
  }

  async remove(options: Record<string, unknown>): Promise<void> {
    this.removeCalls.push(String(options["profile"] ?? ""));
    this.events.push("remove");
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    this.events.push("dispose");
  }

  /** The relay dropped the route; a reconnect must never reuse old ids. */
  simulateDisconnect(): void {
    this.connected = false;
    this.events.push("disconnect");
  }

  simulateReconnect(): void {
    this.connected = true;
    this.events.push("reconnect");
  }

  provider(): TunnelProvider {
    return { connect: (args) => this.connect(args) };
  }
}

export function createTunnelMock(options: TunnelMockOptions = {}): MockOpenTunnelSdk {
  return new MockOpenTunnelSdk(options);
}

export interface FetchedImage {
  status: number;
  headers: Headers;
  bytes: Buffer;
  text: string;
}

/** Fetch images through a route URL; no request is sent by the mock itself. */
export class ImageFetchClient {
  readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async get(path: string, init: RequestInit = {}): Promise<FetchedImage> {
    const response = await fetch(`${this.baseUrl}${path}`, { redirect: "error", ...init });
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      status: response.status,
      headers: response.headers,
      bytes,
      text: bytes.toString("utf8"),
    };
  }

  fetchImage(id: string): Promise<FetchedImage> {
    return this.get(`/m/${id}.jpg`);
  }

  headImage(id: string): Promise<FetchedImage> {
    return this.get(`/m/${id}.jpg`, { method: "HEAD" });
  }

  /** Simulated Meta parallel carousel fetches, `repeats` per id. */
  async parallelImages(ids: readonly string[], repeats = 1): Promise<FetchedImage[][]> {
    return Promise.all(
      ids.map(async (id) => Promise.all(
        Array.from({ length: repeats }, async () => this.fetchImage(id)),
      )),
    );
  }
}
