/**
 * Test-only OpenTunnel SDK stand-in. The CLI loads it through
 * IGPLAN_OPENTUNNEL_SPECIFIER; every connect/close/dispose is appended to
 * IGPLAN_FAKE_TUNNEL_LOG as JSONL so a spawned CLI test can assert the route,
 * target port and teardown. IGPLAN_FAKE_TUNNEL_URL overrides the public URL to
 * exercise the validation path.
 */

import { appendFileSync } from "node:fs";

function record(event: Record<string, unknown>): void {
  const file = process.env["IGPLAN_FAKE_TUNNEL_LOG"];
  if (file === undefined) throw new Error("IGPLAN_FAKE_TUNNEL_LOG is required");
  appendFileSync(file, `${JSON.stringify(event)}\n`);
}

export function create(): unknown {
  return {
    tunnel: {
      connect: async (options: {
        routes?: Record<string, string>;
        profile?: string;
        onRouteConflict?: string;
        signal?: unknown;
      }) => {
        const routes = options.routes ?? {};
        const route = Object.keys(routes)[0] ?? "";
        record({
          event: "connect",
          route,
          target: routes[route] ?? null,
          profile: options.profile ?? null,
          onRouteConflict: options.onRouteConflict ?? null,
          signal: options.signal !== undefined,
        });
        return {
          urls: { [route]: process.env["IGPLAN_FAKE_TUNNEL_URL"] ?? `https://${route}.example.org` },
          close: async () => record({ event: "close" }),
        };
      },
      remove: async () => record({ event: "remove" }),
    },
    dispose: async () => record({ event: "dispose" }),
  };
}
