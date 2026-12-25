/**
 * CLI helpers for `igplan agent connect` (#120).
 *
 * Keeps interactive permission selection, base-URL resolution, the copyable
 * OpenCode MCP config snippet and the macOS clipboard step out of the central
 * command dispatcher. Prompts and the generated config never contain an
 * Authorization header, env var reference or stored secret other than the
 * capability URL itself.
 */

import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { AppError, ERROR_CODES } from "../core/errors.ts";
import { AGENT_CAPABILITIES, validateAgentCapabilities } from "./tokens.ts";
import { normalizeMcpBaseUrl } from "./url-links.ts";

/** Minimum capabilities an agent normally needs, named like the portal's presets. */
export const CONNECT_PRESETS: Record<string, readonly string[]> = {
  read: ["draft:read", "archive:read"],
  propose: ["draft:read", "draft:propose", "suggest:write", "comment:write", "asset:upload"],
  all: [...AGENT_CAPABILITIES],
};

export const CONNECT_PRESET_NAMES = Object.keys(CONNECT_PRESETS);
export const DEFAULT_CONNECT_PORT = 5173;
export const DEFAULT_CONNECT_NAME = "opencode";

function envValue(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

/** Accept capability names or 1-based positions from the numbered menu. */
export function parseCapabilitySelection(raw: string): string[] {
  const entries = raw.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  const capabilities = entries.map((entry) => {
    if (/^[0-9]+$/u.test(entry)) {
      const index = Number(entry) - 1;
      if (index >= 0 && index < AGENT_CAPABILITIES.length) {
        return AGENT_CAPABILITIES[index] as string;
      }
    }
    return entry;
  });
  return validateAgentCapabilities(capabilities);
}

export function parseConnectPreset(name: string): string[] {
  const preset = CONNECT_PRESETS[name.trim().toLowerCase()];
  if (preset === undefined) {
    throw new AppError(ERROR_CODES.usage, `unknown permission preset: ${name} (use ${CONNECT_PRESET_NAMES.join(", ")})`);
  }
  return [...preset];
}

export function parseExpiresInDays(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/u.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) {
    throw new AppError(ERROR_CODES.usage, "--expires-in-days must be a positive integer");
  }
  return Number(raw);
}

/**
 * Explicit `--base-url` wins, then the first `IGPLAN_PUBLIC_HOSTS` entry
 * (HTTPS via the reverse proxy), then the local loopback fallback. Any base is
 * normalized so the resulting URL path is exactly `/mcp`.
 */
export function resolveConnectBaseUrl(override?: string): string {
  if (override !== undefined) return normalizeMcpBaseUrl(override);
  const hosts = (envValue("IGPLAN_PUBLIC_HOSTS") ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");
  if (hosts.length > 0) {
    const host = hosts[0] as string;
    if (/[\s/\\@?#]/u.test(host) || host.includes("://")) {
      throw new AppError(ERROR_CODES.usage, `IGPLAN_PUBLIC_HOSTS must be a hostname (optionally host:port): ${host}`);
    }
    return normalizeMcpBaseUrl(`https://${host}`);
  }
  const portRaw = envValue("IGPLAN_PORT");
  let port = DEFAULT_CONNECT_PORT;
  if (portRaw !== undefined) {
    if (!/^[0-9]+$/u.test(portRaw)) {
      throw new AppError(ERROR_CODES.usage, "IGPLAN_PORT must be a TCP port (1-65535)");
    }
    port = Number(portRaw);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new AppError(ERROR_CODES.usage, "IGPLAN_PORT must be a TCP port (1-65535)");
    }
  }
  return `http://127.0.0.1:${port}/mcp`;
}

/** OpenCode config with the secret only in the URL; no headers or env var. */
export function opencodeMcpConfig(url: string): Record<string, unknown> {
  return {
    mcp: {
      servers: {
        igplan: {
          type: "remote",
          url,
          oauth: false,
          protocol: "legacy",
        },
      },
    },
  };
}

export interface ConnectAnswers {
  name: string;
  capabilities: string[];
  expiresInDays?: number;
}

/** Interactive TTY setup: name, capability preset/selection, optional expiry. */
export async function promptConnectSetup(): Promise<ConnectAnswers> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new AppError(
      ERROR_CODES.usage,
      "agent connect requires a TTY or non-interactive --name with --preset/--capability",
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const name = (await rl.question(`Name [${DEFAULT_CONNECT_NAME}]: `)).trim() || DEFAULT_CONNECT_NAME;
    process.stderr.write(
      "Permissions:\n" +
      "  1) read    = draft:read, archive:read\n" +
      "  2) propose = draft:read, draft:propose, suggest:write, comment:write, asset:upload\n" +
      `  3) all     = all ${AGENT_CAPABILITIES.length} capabilities\n` +
      "  4) custom  = numbered or comma-separated capabilities\n",
    );
    for (const [index, capability] of AGENT_CAPABILITIES.entries()) {
      process.stderr.write(`     ${index + 1}) ${capability}\n`);
    }
    const selected = (await rl.question("Select [propose]: ")).trim() || "propose";
    let capabilities: string[];
    if (selected === "1" || selected.toLowerCase() === "read") capabilities = parseConnectPreset("read");
    else if (selected === "2" || selected.toLowerCase() === "propose") capabilities = parseConnectPreset("propose");
    else if (selected === "3" || selected.toLowerCase() === "all") capabilities = parseConnectPreset("all");
    else if (selected === "4" || selected.toLowerCase() === "custom") {
      capabilities = parseCapabilitySelection(
        await rl.question(`Capabilities (names or 1-${AGENT_CAPABILITIES.length}, comma-separated): `),
      );
    } else {
      capabilities = parseCapabilitySelection(selected);
    }
    const expiresRaw = (await rl.question("Expires in days (empty = never): ")).trim();
    const expiresInDays = parseExpiresInDays(expiresRaw === "" ? undefined : expiresRaw);
    return {
      name,
      capabilities,
      ...(expiresInDays === undefined ? {} : { expiresInDays }),
    };
  } finally {
    rl.close();
  }
}

/** Copy to the macOS clipboard; fail closed with an actionable message. */
export function copyToClipboard(text: string, copy?: (value: string) => void): void {
  const run = copy ?? ((value: string) => {
    if (process.platform !== "darwin") {
      throw new Error("pbcopy is only available on macOS");
    }
    execFileSync("pbcopy", [], { input: value, stdio: ["pipe", "ignore", "pipe"] });
  });
  try {
    run(text);
  } catch {
    throw new AppError(
      ERROR_CODES.unavailable,
      "clipboard copy requires pbcopy on macOS; copy the printed URL manually",
    );
  }
}
