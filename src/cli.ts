#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { approvalPreview, createApproval } from "./approval/approve.ts";
import { operatorOverview, stopAll } from "./approval/stop-all.ts";
import { AppError, EXIT_CODES, ERROR_CODES } from "./core/errors.ts";
import { resolveConfig } from "./core/config.ts";
import { loadEnvFile } from "./core/env-file.ts";
import { GRAPH_API_BASE } from "./core/meta.ts";
import { DEFAULT_TIMEZONE, scheduleWarnings } from "./core/time.ts";
import { startAppServer, UNIX_SOCKET_MODE } from "./app/server.ts";
import type { AgentToken } from "./app/routes.ts";
import { normalizeHost, type AccessOptions } from "./app/access.ts";
import { SessionStore } from "./app/sessions.ts";
import { parseRoleMap } from "./app/roles.ts";
import type { AccountOAuthSettings } from "./app/oauth-flow.ts";
import { HttpGraphClient } from "./archive/meta-graph.ts";
import { AGENT_CAPABILITIES, AgentTokenStore } from "./agent/tokens.ts";
import {
  CONNECT_PRESET_NAMES,
  copyToClipboard,
  opencodeMcpConfig,
  parseCapabilitySelection,
  parseConnectPreset,
  parseExpiresInDays,
  promptConnectSetup,
  resolveConnectBaseUrl,
} from "./agent/connect-cli.ts";
import { AgentUrlLinkStore, mcpUrlFor, urlLinkStatus } from "./agent/url-links.ts";
import { openDatabase } from "./store/db.ts";
import { Repository, type RightsScopeKind } from "./store/repository.ts";
import { ReferenceProtectPlugin, ReloadingReferenceProtectPlugin, referencePluginFor } from "./policy/reference-plugin.ts";
import { grantConsent, listConsent, requireConsent, revokeConsent } from "./policy/consent.ts";
import {
  capabilitiesFor,
  connectAccount,
  createGraphIdentityFetcher,
  createManagedPagesFetcher,
  disconnectAccount,
  listAccountsWithStatus,
  refreshAccount,
  resolvePageToken,
  switchAccount,
} from "./accounts/service.ts";
import {
  assertRedirectUri,
  DEFAULT_CALLBACK_PATH,
  DEFAULT_OAUTH_CALLBACK_PORT,
  isLoopbackHost,
  LOGIN_METHODS,
  type LoginMethod,
} from "./accounts/oauth.ts";
import { createTokenStore, MemoryTokenStore, UNSUPPORTED_TOKEN_STORE_MESSAGE, type TokenStore, type TokenStoreOptions } from "./accounts/token-store.ts";
import {
  classificationVersion,
  eligibilityVersion,
  loadClassificationSettings,
  parseClassificationDocument,
  resetClassification,
  saveClassification,
  saveHoldUnlabeled,
} from "./policy/classification.ts";
import { ingestFile, revalidateAsset, revalidationAllowsPublish, type IngestOutcome } from "./ingest/ingest.ts";
import { diagnoseAssets, listPrivateAssets } from "./ingest/private-view.ts";
import { repairUploads } from "./ingest/upload-derivative.ts";
import { checkDraftOffline, exportDraft, simulateDraft } from "./export/offline.ts";
import { fetchWebsiteFeed } from "./sources/website.ts";
import { listSourceSnapshots, syncWebsiteFeed } from "./sources/website-sync.ts";
import { openOAuthTunnel, OpenTunnelProvider, type OAuthTunnel } from "./transport/tunnel.ts";
import { runPublishTarget } from "./publish/target-pipeline.ts";
import { nextDue, nextDueTarget } from "./scheduler/due-times.ts";
import { runDueJobs } from "./scheduler/run-due.ts";
import type { RevalidationVerdict } from "./scheduler/source-check.ts";

const USAGE = `Usage: igplan <command> [options]

Commands
  serve                          Start the local preview/API server (loopback or
                                 Unix socket only)
  ingest --path <p> --volume-root <r> --volume-label <l>
                                 Check, sanitize and register assets (host only)
  ingest revalidate --asset <id> --volume-root <r>
                                 Re-check one asset against its source (an
                                 upload against its stored derivative); a red
                                 decision revokes the derivative, changed bytes
                                 or an unknown source are held
  ingest repair-uploads [--dry-run]
                                 One-time TOFU repair of legacy upload hashes:
                                 recompute the stored hash from the single
                                 archived derivative (numbers only)
  private list                   Show original names (private host terminal only)
  private diagnose               Show blocked/allowed counts by reason
  classification show            Show the stored photo classification config
  classification set --file <json>
                                 Validate and store a classification config (host only)
  classification reset           Restore the default config and hold setting
  classification hold-unlabeled on|off
                                 Hold unmarked images as unknown (default on)
  check --offline [--draft <id>] Validate drafts offline (no network; all drafts if omitted)
  export --draft <id>            Write sanitized JPEGs and texts for manual posting
  simulate --draft <id>          Show the planned handoff sequence without doing it
  approve --draft <id> --account <id> [--schedule-local <iso>]
                                  Private host terminal: "Jetzt veröffentlichen" by
                                  default, "Terminieren für <local>" with --schedule-local;
                                  [--yellow-confirmed] [--manual-finish]
                                  [--rights-unverified]
                                  --export-only prints "Nur exportieren" and creates
                                  no approval/job; --publish-now is explicit
                                  --rights-unverified records that rights were
                                  cleared externally (unknown rights only)
  approval-preview --draft <id>  Private host terminal: original names beside the
                                  planned public version (never on the HTTP API)
  rights list [--asset <id>|--article <id>]
                                  Show rights decisions (all scopes if omitted)
  rights set --asset|--article <id> --rights <state> [--instagram] [--ai]
              [--external <state>] [--accreditation <text>] [--embargo-until <iso>]
              [--note <text>]       Human-confirmed rights decision (host only)
  rights import --file <json>     Import decisions as proposals (never effective)
  rights confirm <id>             Human confirms a proposed decision
  rights reject <id>              Human rejects a proposed decision
  consent list                   Show the six consent actions and their state
  consent grant <action>         Persist operator consent (host CLI only)
  consent revoke <action>        Remove a stored consent (host CLI only)
  accounts list                  Show connected accounts and token states
  accounts status                Show login-path capability matrix and token states
  accounts connect               Official OAuth connect, loopback or HTTPS tunnel (consent-gated)
  accounts pages                 List assigned Facebook Pages (never prints Page tokens)
  accounts switch <id>           Select the active account
  accounts disconnect <id>       Delete the stored token/metadata, keep drafts/jobs
  accounts refresh <id>          Refresh a near-expiry token where the login path allows
  agent token create --name <n> --capability <c> [--capability ...] [--expires-in-days <n>]
                                 Issue a persistent MCP/Agent bearer token (stored
                                 as a hash; the token is printed once)
  agent token list               List stored tokens (id, name, capabilities,
                                 expiry, last use, revocation - never the token)
  agent token rotate <id>        Replace the secret; the old token stops working
  agent token revoke <id>        Revoke immediately, no server restart needed
  agent connect [--name <n>] [--preset <read|propose|all>] [--capability <c>]...
                [--expires-in-days <n>] [--base-url <url>] [--json]
                                  Interactive permission selection by default;
                                  with flags, non-interactive. Prints a copyable
                                  MCP capability URL and header-free OpenCode
                                  config (recommended setup)
  agent connect list [--json]    List capability URLs (id, name, capabilities,
                                  expiry, status, last use, full copyable URL)
  agent connect show <id> [--copy] [--json]
                                  Print the copyable URL again; --copy uses pbcopy
  agent connect revoke <id> [--json]
                                  Revoke immediately, no server restart needed
  stop-all                       Park unsent jobs in the DB; closes image routes
                                  only when run in the same process as the server
                                  (a CLI invocation has no live routes)
  run-due [--json] [--tolerance-minutes <n>] [--once] [--volume-root <r>]
                                   Publish due approved jobs and publish targets,
                                   mark late runs as missed (one pass; --once is
                                   the default — continuous triggering is
                                   launchd's job)
  next-due [--json]              Show the earliest approved/scheduled job and target
  status                         Print the operator overview as JSON
                                   (includes attention, nextDue, nextDueTarget,
                                   scheduleWarnings)
  archive link-manual --article <id> --media <id>
                                 Link a manual post in the archive (never verified published)
  sources fetch --url <feed>      Read a website RSS/Atom feed and turn new posts into
                                  draft proposals (needs local archive media).
                                  Also IGPLAN_WEBSITE_FEED_URL; --timeout-ms,
                                  --max-bytes tune the limits
  sources list                   Show stored website posts and their proposal state
  tunnel remove-profile           Remove this tool's dedicated OpenTunnel profile (never foreign)
  version                        Print the version
  help                           Show this help

Options
  --data-dir <path>    Override the local data directory
  --draft <id>         Restrict check/export/simulate to one draft
  --json               Machine-readable output
  --yes                Non-interactive operator confirmation (consent-gated actions)
  --scheduler-env-file <path>
                       Load KEY=value settings from this file before the
                       command runs (owner-only mode 0600 or stricter; values
                       are literal - no shell expansion, quotes or inline
                       comments). Not Node's built-in --env-file: that one
                       bypasses this owner/mode check.
  accounts flags
    --login-method <instagram_login|unified_login>
    --app-id <id>       Meta app id (never the secret)
    --app-secret-env <NAME>
                        Read the app secret from this environment variable; never from argv
    --config-id <id>    Facebook Login for Business configuration id
                        (unified_login only; replaces the scope list)
    --ig-user-id <id>   Explicit Meta IG user id for the unified_login OAuth
                        identity lookup (digits only; also
                        IGPLAN_IG_USER_ID, the flag wins)
    --no-browser        Print the authorize URL and wait on the loopback callback
    --port <n>           Fixed loopback callback port (default: OS-assigned;
                         8090 for --tunnel or a public --redirect-uri;
                         a loopback --redirect-uri uses its own port)
    --tunnel             Start an OpenTunnel HTTPS route for the OAuth callback
                         and print its URL for registration in the Meta app
                         (requires the start_tunnel consent; port 8090)
    --redirect-uri <url> Exact redirect URI already registered at Meta
                         (HTTPS unless loopback; starts no tunnel;
                         incompatible with --tunnel; also
                         IGPLAN_OAUTH_REDIRECT_URI)
    --callback-socket <path>
                         Listen for the OAuth callback on a Unix socket instead
                         of loopback TCP (requires --redirect-uri; also
                         IGPLAN_OAUTH_CALLBACK_SOCKET)
    --token-store memory
                        Test-only store; requires IGPLAN_ALLOW_MEMORY_TOKENS=1
  agent connect flags
    --name <n>          Link name (default "opencode" when interactive)
    --preset <name>     Permission preset: read, propose or all
    --capability <c>    Repeatable/comma-separated capability (added to --preset)
    --expires-in-days <n>
                        Optional hard expiry in days (default: never)
    --base-url <url>    Override public base URL (default: first
                        IGPLAN_PUBLIC_HOSTS as https://<host>, else
                        http://127.0.0.1:<IGPLAN_PORT or 5173>)
    --copy              For 'agent connect show <id>': copy URL via pbcopy

serve flags
  --unix-socket <path>
                        Listen on a Unix-domain socket instead of TCP
                        (also IGPLAN_UNIX_SOCKET); the socket is 0660 and
                        the proxy must share the serving group. --port/
                        IGPLAN_PORT are then ignored (not an error)
  --callback-socket <path>
                        OAuth callback on a Unix socket instead of TCP 8090
                        (also IGPLAN_OAUTH_CALLBACK_SOCKET; a redirect URI
                        is still required or derived from --public-host)
  --port <n>           Fixed loopback port 1-65535 (default: OS-assigned;
                        also IGPLAN_PORT). serve never binds a non-loopback
                        address, so this is the port a container or proxy
                        forwards to on 127.0.0.1
  --public-host <hosts>
                        Comma-separated public hostnames accepted besides loopback
                        (opt-in reverse-proxy mode; also IGPLAN_PUBLIC_HOSTS)
  --trust-proxy         Honour X-Forwarded-Proto/Host and identity headers, but
                        only from a local proxy - loopback TCP or Unix socket
                        (also IGPLAN_TRUST_PROXY=1)
  --identity-header <name>
                        Forward-auth identity header (default
                        x-authentik-username; also IGPLAN_IDENTITY_HEADER)
  --groups-header <name>
                        Forward-auth groups header read per request for the
                        role mapping; default x-authentik-groups
                        (also IGPLAN_GROUPS_HEADER)
  --role-map <map>      Comma-separated group=role pairs, e.g.
                        admins=operator,editors=editor; unmapped = viewer
                        (also IGPLAN_ROLE_MAP)
  --upload-max-bytes <n>
                        Upload size cap in bytes (default 8388608;
                        also IGPLAN_UPLOAD_MAX_BYTES)

serve environment (values are operator secrets, never logged)
  IGPLAN_UNIX_SOCKET      Unix socket path; replaces the TCP listener (a
                           Unix-socket peer counts as host-local, like
                           loopback). IGPLAN_PORT is then ignored
  IGPLAN_AGENT_TOKEN       One bearer token with all seven agent capabilities
  IGPLAN_AGENT_TOKENS      JSON object mapping bearer tokens to capability arrays;
                           takes precedence over IGPLAN_AGENT_TOKEN
  IGPLAN_APP_ID            Meta app id for the "Instagram verbinden" button
  IGPLAN_APP_SECRET        App secret for that login; stays in the server
                           process, never in the browser. Both missing =
                           the UI login stays disabled with a clear message
  IGPLAN_OAUTH_LOGIN_METHOD
                           instagram_login (default) or unified_login
  IGPLAN_OAUTH_REDIRECT_URI Exact redirect URI registered at Meta (loopback
                           or an HTTPS tunnel); without it the loopback
                           callback uses port 8090
  IGPLAN_OAUTH_CALLBACK_SOCKET
                           Unix socket for the OAuth callback listener instead
                           of TCP 8090 (Caddy forwards /callback to it); the
                           redirect URI stays the public HTTPS URL
  IGPLAN_OAUTH_CONFIG_ID   Facebook Login for Business configuration id
                           (unified_login only)
  IGPLAN_IG_USER_ID        Meta IG user id (digits only): Graph target for
                           sync/jobs (also needs the next variable) and, with
                           IGPLAN_OAUTH_LOGIN_METHOD=unified_login, the
                           explicit account for the OAuth identity lookup
  IGPLAN_META_ACCESS_TOKEN Meta Graph access token (jobs also need
                           IGPLAN_IG_USER_ID; Page targets do not)
  IGPLAN_ACCOUNT_ID        Account id for sync (default "default")
`;

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | true>;
  /** Every occurrence of a flag, in order (the last one wins in `flags`). */
  flagValues: Map<string, (string | true)[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "help", ...rest] = argv;
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const flagValues = new Map<string, (string | true)[]>();
  const record = (name: string, value: string | true): void => {
    flags.set(name, value);
    const values = flagValues.get(name) ?? [];
    values.push(value);
    flagValues.set(name, values);
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg) continue;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const raw = arg.slice(2);
    // Both `--flag value` and `--flag=value` are accepted; an empty value
    // stays an empty string so a value-needing flag reports a usage error
    // instead of being silently ignored.
    const equals = raw.indexOf("=");
    if (equals !== -1) {
      record(raw.slice(0, equals), raw.slice(equals + 1));
      continue;
    }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      record(raw, next);
      i++;
    } else {
      record(raw, true);
    }
  }
  return { command, positionals, flags, flagValues };
}

function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

/** Every value of a repeatable flag; comma-separated values are split too. */
function repeatedStringFlag(args: ParsedArgs, name: string): string[] {
  const values = args.flagValues.get(name) ?? [];
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value === "") {
      throw new AppError(ERROR_CODES.usage, `--${name} requires a value`);
    }
    result.push(...value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== ""));
  }
  return result;
}

/** A flag that needs a value: `--name` alone is a usage error, never silently ignored. */
function optionalStringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    throw new AppError(ERROR_CODES.usage, `--${name} requires a value`);
  }
  return value;
}

/**
 * Environment value with "" treated as unset. Shell defaults (`FOO=""`) and
 * env templates that spell out optional variables must not turn into a
 * "present but empty" setting - the Docker template used to do exactly that
 * for IGPLAN_APP_ID/SECRET (#86).
 */
function envValue(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Explicit Meta IG user id, digits only. It becomes a Graph URL path segment,
 * so anything else (a path, query or host) is refused instead of normalized.
 */
function parseIgUserId(
  raw: string | undefined,
  source = "--ig-user-id/IGPLAN_IG_USER_ID",
): string | undefined {
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/u.test(raw)) {
    throw new AppError(ERROR_CODES.usage, `${source} must be a numeric Meta IG user id`);
  }
  return raw;
}

/** `--ig-user-id` wins over the `IGPLAN_IG_USER_ID` default. */
function igUserIdOption(args: ParsedArgs): string | undefined {
  return parseIgUserId(optionalStringFlag(args, "ig-user-id") ?? envValue("IGPLAN_IG_USER_ID"));
}

/**
 * Fixed loopback port for `serve`. An empty environment value means "not set",
 * like the other optional settings, and keeps the OS-assigned default; 0 is
 * rejected because a container healthcheck or proxy cannot discover an
 * OS-assigned port. A malformed value fails at startup instead of silently
 * listening elsewhere.
 */
function servePort(args: ParsedArgs): number | undefined {
  const raw = optionalStringFlag(args, "port") ?? envValue("IGPLAN_PORT");
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/u.test(raw)) {
    throw new AppError(ERROR_CODES.usage, "--port/IGPLAN_PORT must be a TCP port (1-65535)");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value === 0 || value > 65_535) {
    throw new AppError(ERROR_CODES.usage, "--port/IGPLAN_PORT must be a TCP port (1-65535)");
  }
  return value;
}

/**
 * Unix-domain socket for `serve` (#86), from the flag or the environment.
 * An empty value means "not set". When a socket is configured the TCP port is
 * ignored rather than rejected: the Docker image ships IGPLAN_PORT=8091, and
 * a stale port must not stop the socket deployment; serve prints a notice.
 */
function serveUnixSocket(args: ParsedArgs): string | undefined {
  return optionalStringFlag(args, "unix-socket") ?? envValue("IGPLAN_UNIX_SOCKET");
}

/**
 * `--data-dir` must never be empty or valueless: `resolve("")` would silently
 * pick the current directory and put the database inside the repository.
 */
function dataDirFlag(args: ParsedArgs): string | undefined {
  const value = args.flags.get("data-dir");
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value === "") {
    throw new AppError(ERROR_CODES.usage, "--data-dir requires a value");
  }
  return value;
}

/**
 * Positive byte count from a flag or environment value. Anything else -
 * including zero, fractions, units and sign prefixes - is a usage error:
 * a silently ignored limit would be worse than a refusal.
 */
function positiveByteCount(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/u.test(raw)) {
    throw new AppError(ERROR_CODES.usage, `${label} must be a positive integer byte count`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AppError(ERROR_CODES.usage, `${label} must be a positive integer byte count`);
  }
  return value;
}

const ALL_AGENT_CAPABILITIES = [...AGENT_CAPABILITIES];

/** Operator-issued capability tokens. Never logs token values, even on error. */
function agentTokensFromEnv(): Map<string, AgentToken> {
  const json = envValue("IGPLAN_AGENT_TOKENS");
  if (json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw new AppError(ERROR_CODES.usage, "IGPLAN_AGENT_TOKENS must be valid JSON");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AppError(ERROR_CODES.usage, "IGPLAN_AGENT_TOKENS must be an object");
    }
    const tokens = new Map<string, AgentToken>();
    for (const [token, capabilities] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(capabilities) || !capabilities.every((capability) => typeof capability === "string")) {
        throw new AppError(ERROR_CODES.usage, "IGPLAN_AGENT_TOKENS capabilities must be string arrays");
      }
      tokens.set(token, { capabilities: capabilities as string[] });
    }
    return tokens;
  }
  const token = process.env["IGPLAN_AGENT_TOKEN"];
  return token === undefined || token === ""
    ? new Map()
    : new Map([[token, { capabilities: [...ALL_AGENT_CAPABILITIES] }]]);
}

/**
 * OAuth settings for the UI login (#36). The app secret is read once from the
 * serve environment and only passed along as a value; it is never printed.
 * Missing app id/secret keeps the UI login disabled instead of failing.
 *
 * The `--callback-socket` flag (or IGPLAN_OAUTH_CALLBACK_SOCKET, #88) makes the
 * callback listen on a Unix socket instead of TCP 8090. The browser still
 * needs a public HTTPS redirect: IGPLAN_OAUTH_REDIRECT_URI wins, otherwise
 * exactly one configured public host gives https://<host>/callback; several or
 * none are a usage error. The public host is normalized exactly like the
 * access layer normalizes the incoming Host. The callback Host allowlist is
 * derived from that one redirect host - never from the whole public host list.
 */
function oauthSettingsFromEnv(
  publicHosts: readonly string[] = [],
  callbackSocketFlag?: string,
): AccountOAuthSettings | undefined {
  // Empty values count as unset (#86): a template line `IGPLAN_APP_ID=` must
  // not turn into "half configured". One real value and one empty still fails
  // - the pair stays both-or-neither.
  const appId = envValue("IGPLAN_APP_ID");
  const appSecret = envValue("IGPLAN_APP_SECRET");
  if (appId === undefined && appSecret === undefined) return undefined;
  if (appId === undefined || appSecret === undefined) {
    throw new AppError(ERROR_CODES.usage, "IGPLAN_APP_ID and IGPLAN_APP_SECRET must both be set (or both unset)");
  }
  const rawMethod = envValue("IGPLAN_OAUTH_LOGIN_METHOD") ?? "instagram_login";
  if (!(LOGIN_METHODS as readonly string[]).includes(rawMethod)) {
    throw new AppError(ERROR_CODES.usage, `unknown IGPLAN_OAUTH_LOGIN_METHOD: ${rawMethod}`);
  }
  const loginMethod = rawMethod as LoginMethod;
  const configId = process.env["IGPLAN_OAUTH_CONFIG_ID"];
  if (configId !== undefined && configId !== "" && loginMethod !== "unified_login") {
    throw new AppError(ERROR_CODES.usage,
      "IGPLAN_OAUTH_CONFIG_ID is only supported with IGPLAN_OAUTH_LOGIN_METHOD=unified_login");
  }
  // Explicit account for the identity lookup (#90): a Unified Login user token
  // often sees no assigned account, but can read the IG user id directly.
  // IGPLAN_IG_USER_ID is also the Graph target for sync/jobs, so only
  // unified_login passes it into the OAuth flow - instagram_login keeps its
  // discovery lookup (and its account_type field).
  const igUserId = loginMethod === "unified_login"
    ? parseIgUserId(envValue("IGPLAN_IG_USER_ID"))
    : undefined;
  const callbackSocket = callbackSocketFlag ?? envValue("IGPLAN_OAUTH_CALLBACK_SOCKET");
  // Name the source that actually configured the socket in usage errors.
  const callbackSocketSource = callbackSocketFlag !== undefined ? "--callback-socket" : "IGPLAN_OAUTH_CALLBACK_SOCKET";
  const redirectRaw = process.env["IGPLAN_OAUTH_REDIRECT_URI"];
  let redirectUri = redirectRaw === undefined || redirectRaw === ""
    ? undefined
    : assertRedirectUri(redirectRaw, true).toString();
  if (callbackSocket !== undefined && redirectUri === undefined) {
    // The browser cannot open a socket: keep a real HTTP(S) redirect. One
    // exact public host is unambiguous; several (or none) would silently pick
    // or guess one.
    const rawSingle = publicHosts.length === 1 ? publicHosts[0] : undefined;
    // The same normalization as the access layer (lowercase, no root dot, no
    // userinfo/path): the derived URI's host is the callback's exact Host
    // allowlist, so "planner.example." must become "planner.example" - the
    // browser sends the normalized form and would otherwise get a 421.
    const single = rawSingle === undefined ? undefined : normalizeHost(rawSingle);
    if (single !== undefined && single !== "") {
      // A loopback public host (local proxy) must stay plain HTTP: the
      // callback listener has no TLS, and connectAccount rejects https
      // loopback redirects.
      const scheme = isLoopbackHost(single) ? "http" : "https";
      redirectUri = assertRedirectUri(`${scheme}://${single}/callback`, true).toString();
    } else if (publicHosts.length > 1) {
      throw new AppError(ERROR_CODES.usage,
        `${callbackSocketSource} with several public hosts requires IGPLAN_OAUTH_REDIRECT_URI`);
    } else {
      throw new AppError(ERROR_CODES.usage,
        `${callbackSocketSource} requires IGPLAN_OAUTH_REDIRECT_URI or IGPLAN_PUBLIC_HOSTS`);
    }
  }
  return {
    appId,
    appSecret,
    loginMethod,
    ...(configId === undefined || configId === "" ? {} : { configId }),
    ...(igUserId === undefined ? {} : { igUserId }),
    ...(redirectUri === undefined ? {} : { redirectUri }),
    ...(callbackSocket === undefined ? {} : { callbackSocket }),
  };
}

/** Interactive consent prompt on stderr; answers on stdin. Never logs tokens. */
async function askInteractive(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(question);
    return /^y(?:es)?$/iu.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * Non-macOS hosts use the encrypted file store only when the operator sets
 * IGPLAN_TOKEN_KEY_FILE (the key must live outside the data directory); without
 * it the store stays fail-closed. macOS keeps the Keychain.
 */
function tokenStoreOptions(dataDir: string): TokenStoreOptions {
  const keyFile = process.env["IGPLAN_TOKEN_KEY_FILE"];
  if (keyFile === undefined || keyFile === "") return {};
  return { encryptedFile: { directory: dataDir, keyFile } };
}

/** Default: darwin Keychain, fail closed elsewhere. Memory is test-only. */
function cliTokenStore(args: ParsedArgs, dataDir: string): TokenStore {
  const kind = stringFlag(args, "token-store") ?? "auto";
  if (kind === "memory") {
    if (process.env["IGPLAN_ALLOW_MEMORY_TOKENS"] !== "1") {
      throw new AppError(ERROR_CODES.usage, "--token-store memory is test-only (set IGPLAN_ALLOW_MEMORY_TOKENS=1)");
    }
    return new MemoryTokenStore();
  }
  if (kind !== "auto") throw new AppError(ERROR_CODES.usage, "--token-store must be auto or memory");
  return createTokenStore("auto", tokenStoreOptions(dataDir));
}

/** Opt-in reverse-proxy access (#51). No flag/env = the loopback-only default. */
function proxyAccessFromArgs(args: ParsedArgs): AccessOptions | undefined {
  const hostsRaw = optionalStringFlag(args, "public-host") ?? envValue("IGPLAN_PUBLIC_HOSTS");
  const trustEnv = process.env["IGPLAN_TRUST_PROXY"];
  const trustProxy = args.flags.get("trust-proxy") === true || trustEnv === "1" || trustEnv === "true";
  const identityHeader = optionalStringFlag(args, "identity-header") ?? envValue("IGPLAN_IDENTITY_HEADER");
  const groupsHeader = optionalStringFlag(args, "groups-header") ?? envValue("IGPLAN_GROUPS_HEADER");
  const roleMap = parseRoleMap(optionalStringFlag(args, "role-map") ?? envValue("IGPLAN_ROLE_MAP"));
  const publicHosts = (hostsRaw ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");
  for (const host of publicHosts) {
    if (/[\s/\\@?#]/u.test(host) || host.includes("://")) {
      throw new AppError(ERROR_CODES.usage, `--public-host must be a hostname (optionally host:port): ${host}`);
    }
  }
  for (const [flag, header] of [["--identity-header", identityHeader], ["--groups-header", groupsHeader]] as const) {
    if (header === undefined) continue;
    if (!/^[a-z0-9-]+$/iu.test(header)) {
      throw new AppError(ERROR_CODES.usage, `${flag} must be a header name: ${header}`);
    }
    // Host selects the origin/allowlist; it must never double as identity.
    if (["host", "x-forwarded-host", "x-forwarded-proto", "cookie", "origin"].includes(header.toLowerCase())) {
      throw new AppError(ERROR_CODES.usage, `${flag} may not use the ${header} header`);
    }
  }
  if (trustProxy && publicHosts.length === 0) {
    throw new AppError(ERROR_CODES.usage, "--trust-proxy requires --public-host (the proxy's public hostname)");
  }
  if (publicHosts.length === 0 && !trustProxy && identityHeader === undefined && groupsHeader === undefined && roleMap.size === 0) {
    return undefined;
  }
  return {
    ...(publicHosts.length === 0 ? {} : { publicHosts }),
    ...(trustProxy ? { trustProxy } : {}),
    ...(identityHeader === undefined ? {} : { identityHeader }),
    ...(groupsHeader === undefined ? {} : { groupsHeader }),
    ...(roleMap.size === 0 ? {} : { roleMap }),
  };
}

/** The ingest/upload policy: classification config and hold flag from SQLite. */
function classificationPlugin(repo: Repository): ReferenceProtectPlugin {
  return referencePluginFor(repo);
}

/** Every Node option that loads an env file (`node --help`): both spellings. */
const NODE_ENV_FILE_FLAGS = ["--env-file", "--env-file-if-exists"] as const;

/** `igplan agent connect …`: copyable MCP capability URLs (#120). */
async function runAgentConnect(args: ParsedArgs, json: boolean): Promise<number> {
  const [sub, id] = args.positionals.slice(1);
  const dataDir = dataDirFlag(args);
  const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
  const baseUrl = resolveConnectBaseUrl(optionalStringFlag(args, "base-url"));
  const db = openDatabase(config.databasePath);
  try {
    const store = new AgentUrlLinkStore(db, config.dataDir);
    if (sub === undefined) {
      const nameFlag = optionalStringFlag(args, "name");
      const presetFlag = optionalStringFlag(args, "preset");
      const capabilityFlags = repeatedStringFlag(args, "capability");
      const expiresRaw = optionalStringFlag(args, "expires-in-days");
      const explicit = nameFlag !== undefined || presetFlag !== undefined || capabilityFlags.length > 0 || expiresRaw !== undefined;
      let answers: { name: string; capabilities: string[]; expiresInDays?: number };
      if (explicit) {
        if (nameFlag === undefined) {
          throw new AppError(ERROR_CODES.usage, "agent connect with flags requires --name <n>");
        }
        const presetCapabilities = presetFlag === undefined ? [] : parseConnectPreset(presetFlag);
        const extraCapabilities = capabilityFlags.length === 0 ? [] : parseCapabilitySelection(capabilityFlags.join(","));
        const capabilities = [...new Set([...presetCapabilities, ...extraCapabilities])];
        if (capabilities.length === 0) {
          throw new AppError(
            ERROR_CODES.usage,
            `agent connect requires --preset <${CONNECT_PRESET_NAMES.join("|")}> or --capability <c>`,
          );
        }
        const expiresInDays = parseExpiresInDays(expiresRaw);
        answers = {
          name: nameFlag,
          capabilities,
          ...(expiresInDays === undefined ? {} : { expiresInDays }),
        };
      } else {
        answers = await promptConnectSetup();
      }
      const { record, secret } = store.createUrlLink(answers);
      const url = mcpUrlFor(secret, baseUrl);
      const snippet = opencodeMcpConfig(url);
      if (json) {
        process.stdout.write(`${JSON.stringify({ ...record, url, config: snippet })}\n`);
      } else {
        const indented = JSON.stringify(snippet, null, 2).split("\n").map((line) => `  ${line}`).join("\n");
        process.stdout.write(
          `created ${record.id} (${record.name})\n` +
          `  url (copy now, or again with \`igplan agent connect show ${record.id}\`): ${url}\n` +
          `  capabilities: ${record.capabilities.join(", ")}\n` +
          `  expires: ${record.expiresAt ?? "never"}\n` +
          `  OpenCode MCP config (no headers or env var needed):\n${indented}\n\n` +
          `Treat this URL as a password: anyone with it has these capabilities.\n` +
          `The reverse proxy must delete \`access\` from access logs.\n` +
          `Revoke with: igplan agent connect revoke ${record.id}\n`,
        );
      }
      return 0;
    }
    if (sub === "list") {
      const links = store.listUrlLinks().map((record) => {
        const status = urlLinkStatus(record);
        return { ...record, status, url: status === "active" ? store.urlFor(record, baseUrl) : null };
      });
      if (json) {
        process.stdout.write(`${JSON.stringify({ links })}\n`);
      } else if (links.length === 0) {
        process.stdout.write("no agent connect links\n");
      } else {
        for (const entry of links) {
          process.stdout.write(
            `${entry.id}  ${entry.name}  ${entry.capabilities.join("+") || "-"}  ` +
            `expires=${entry.expiresAt ?? "-"}  last-used=${entry.lastUsedAt ?? "-"}  ${entry.status}\n`,
          );
          if (entry.url !== null) process.stdout.write(`  url: ${entry.url}\n`);
        }
      }
      return 0;
    }
    if (id === undefined) {
      throw new AppError(ERROR_CODES.usage, `agent connect ${sub} requires a link id`);
    }
    if (sub === "show") {
      const record = store.getUrlLink(id);
      if (record === null) throw new AppError(ERROR_CODES.notFound, `agent connect link not found: ${id}`);
      const status = urlLinkStatus(record);
      const url = store.urlFor(record, baseUrl);
      if (args.flags.has("copy")) copyToClipboard(url);
      if (json) {
        process.stdout.write(`${JSON.stringify({ ...record, status, url })}\n`);
      } else {
        process.stdout.write(`url: ${url}\n`);
        if (status !== "active") process.stdout.write(`  status: ${status} (this URL no longer works)\n`);
        if (args.flags.has("copy")) process.stdout.write("copied to clipboard\n");
      }
      return 0;
    }
    if (sub === "revoke") {
      if (!store.revokeUrlLink(id)) throw new AppError(ERROR_CODES.notFound, `agent connect link not found: ${id}`);
      process.stdout.write(json ? `${JSON.stringify({ id, revoked: true })}\n` : `revoked ${id}\n`);
      return 0;
    }
    throw new AppError(ERROR_CODES.usage, "agent connect requires create (default), list, show <id> or revoke <id>");
  } finally {
    db.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  // Node parses its own env-file options before this code runs (also when the
  // option stands after the script name) with shell-style quoting and no
  // owner/mode check. Refuse both spellings instead of dispatching with an
  // unchecked configuration; the operator then uses the checked flag below.
  const nodeEnvFileFlag = NODE_ENV_FILE_FLAGS.find(
    (flag) => args.flags.has(flag.slice(2)) || process.execArgv.some((arg) => arg === flag || arg.startsWith(`${flag}=`)),
  );
  if (nodeEnvFileFlag !== undefined) {
    throw new AppError(
      ERROR_CODES.usage,
      `use --scheduler-env-file instead of Node's built-in ${nodeEnvFileFlag} (owner/mode check)`,
    );
  }
  // Read the scheduler env file before any command touches the environment.
  // The app - not a shell - owns the format and the owner/mode check.
  const schedulerEnvFile = optionalStringFlag(args, "scheduler-env-file");
  if (schedulerEnvFile !== undefined) loadEnvFile(schedulerEnvFile);
  const json = args.flags.get("json") === true;
  // #75: the export-profile JSON was replaced by the SQLite classification
  // config. Silently ignoring the old flags would run an old script under a
  // different policy, so every removed spelling is a usage error.
  for (const name of ["profile", "export-profile"]) {
    if (args.flags.has(name)) {
      throw new AppError(
        ERROR_CODES.usage,
        `--${name} was removed; the classification config is stored in SQLite (classification show|set)`,
      );
    }
  }
  if (args.command !== "help" && args.command !== "version") {
    const profileEnv = process.env["IGPLAN_EXPORT_PROFILE"];
    if (profileEnv !== undefined && profileEnv !== "") {
      throw new AppError(
        ERROR_CODES.usage,
        "IGPLAN_EXPORT_PROFILE was removed; the classification config is stored in SQLite (classification show|set)",
      );
    }
  }

  switch (args.command) {
    case "serve": {
      const dataDir = dataDirFlag(args);
      const unixSocket = serveUnixSocket(args);
      // A Unix socket replaces the TCP listener (#86). A leftover --port or
      // the image's IGPLAN_PORT default is ignored - not rejected - so the
      // same env file can serve both transports; the notice below keeps it
      // visible instead of silent.
      const port = unixSocket === undefined ? servePort(args) : undefined;
      const portIgnored = unixSocket !== undefined && (args.flags.has("port") || envValue("IGPLAN_PORT") !== undefined);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const agentTokens = agentTokensFromEnv();
      // The id becomes a Graph path segment for sync: digits only, like the
      // OAuth paths. Empty means unset.
      const igUserId = parseIgUserId(envValue("IGPLAN_IG_USER_ID"), "IGPLAN_IG_USER_ID");
      const metaToken = envValue("IGPLAN_META_ACCESS_TOKEN");
      const graph = igUserId && metaToken
        ? new HttpGraphClient(GRAPH_API_BASE, metaToken)
        : undefined;
      const db = openDatabase(config.databasePath);
      const repo = new Repository(db);
      const agentTokenStore = new AgentTokenStore(db);
      const access = proxyAccessFromArgs(args);
      // The public host(s) are already known here: with a callback socket and
      // no explicit redirect, exactly one of them becomes the HTTPS redirect.
      // --callback-socket mirrors IGPLAN_OAUTH_CALLBACK_SOCKET (flag wins).
      const oauth = oauthSettingsFromEnv(
        access?.publicHosts ?? [],
        optionalStringFlag(args, "callback-socket"),
      );
      // An empty environment value means "not set", like IGPLAN_TOKEN_KEY_FILE;
      // otherwise a shell default of "" would turn into a usage error.
      const uploadMaxEnv = process.env["IGPLAN_UPLOAD_MAX_BYTES"];
      const uploadMaxBytes = positiveByteCount(
        optionalStringFlag(args, "upload-max-bytes") ?? (uploadMaxEnv === "" ? undefined : uploadMaxEnv),
        "--upload-max-bytes/IGPLAN_UPLOAD_MAX_BYTES",
      );
      const upload = {
        // Long-running process: reload the classification settings per upload
        // so `classification set`/`hold-unlabeled` applies without a restart.
        plugin: new ReloadingReferenceProtectPlugin(repo),
        ...(uploadMaxBytes === undefined ? {} : { maxBytes: uploadMaxBytes }),
      };
      const running = await startAppServer({
        config,
        ...(unixSocket === undefined ? {} : { unixSocket }),
        ...(port === undefined ? {} : { port }),
        repo,
        sessions: new SessionStore({ database: db }),
        agentTokens,
        agentTokenStore,
        tokenStore: createTokenStore("auto", tokenStoreOptions(config.dataDir)),
        ...(oauth === undefined ? {} : { oauth }),
        ...(access === undefined ? {} : { access }),
        upload,
        ...(graph === undefined || igUserId === undefined ? {} : { graph, igUserId }),
        accountId: envValue("IGPLAN_ACCOUNT_ID") ?? "default",
      });
      process.stdout.write(`Local review: ${running.url}\n`);
      if (unixSocket !== undefined) {
        process.stdout.write(
          `Unix socket: ${unixSocket} (mode 0${UNIX_SOCKET_MODE.toString(8)}${portIgnored ? "; --port/IGPLAN_PORT ignored" : ""})\n`,
        );
      }
      if (access?.publicHosts?.length) {
        process.stdout.write(
          `Reverse proxy: ${access.publicHosts.map((host) => `https://${host}`).join(", ")}` +
          `${access.trustProxy ? " (trusted local proxy)" : " (no forwarded headers trusted)"}\n`,
        );
      }
      if (oauth === undefined) {
        process.stdout.write("UI-Login deaktiviert: IGPLAN_APP_ID/IGPLAN_APP_SECRET nicht gesetzt.\n");
      } else {
        // Visible seam for the UI login settings: the explicit id is only
        // passed on unified_login (IGPLAN_IG_USER_ID stays the sync target).
        const explicit = oauth.igUserId === undefined ? "" : ` (explicit IG user id ${oauth.igUserId})`;
        process.stdout.write(`OAuth login: ${oauth.loginMethod}${explicit}\n`);
        if (oauth.igUserId === undefined && igUserId !== undefined) {
          process.stdout.write(
            "IGPLAN_IG_USER_ID is only used for the OAuth lookup with unified_login; it stays the Graph target for sync and jobs.\n",
          );
        }
        if (oauth.callbackSocket !== undefined) {
          process.stdout.write(
            `OAuth callback socket: ${oauth.callbackSocket} (redirect: ${oauth.redirectUri ?? "loopback"})\n`,
          );
        }
      }
      const shutdown = (): void => {
        void running.close().then(() => {
          db.close();
          process.exit(0);
        });
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      await new Promise<void>(() => {
        /* runs until a signal */
      });
      return 0;
    }
    case "ingest": {
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const path = stringFlag(args, "path");
      const volumeRoot = stringFlag(args, "volume-root");
      const volumeLabel = stringFlag(args, "volume-label");
      if (args.positionals[0] === "repair-uploads") {
        // Human-only, one-time TOFU repair of uploads registered before the
        // stored hash described the sanitized derivative (#70).
        const dryRun = args.flags.get("dry-run") === true;
        const db = openDatabase(config.databasePath);
        try {
          const repo = new Repository(db);
          const summary = repairUploads({ repo, mediaDir: config.mediaDir, dryRun });
          if (json) {
            process.stdout.write(`${JSON.stringify({ dryRun, ...summary })}\n`);
          } else {
            process.stdout.write(`checked  ${summary.checked}\n`);
            process.stdout.write(`repaired ${summary.repaired}\n`);
            process.stdout.write(`unchanged ${summary.unchanged}\n`);
            process.stdout.write(`skipped  ${summary.skipped}\n`);
          }
        } finally {
          db.close();
        }
        return 0;
      }
      if (args.positionals[0] === "revalidate") {
        const assetId = stringFlag(args, "asset");
        if (!assetId || !volumeRoot) {
          throw new AppError(ERROR_CODES.usage, "ingest revalidate requires --asset and --volume-root");
        }
        const db = openDatabase(config.databasePath);
        try {
          const repo = new Repository(db);
          const outcome = revalidateAsset(
            { repo, plugin: classificationPlugin(repo), mediaDir: config.mediaDir },
            { assetId, volumeRoot },
          );
          if (json) process.stdout.write(`${JSON.stringify(outcome)}\n`);
          else process.stdout.write(`${outcome.status}  ${outcome.classification}  ${outcome.reasonCode}  derivative_revoked=${outcome.derivativeRevoked}\n`);
        } finally {
          db.close();
        }
        return 0;
      }
      if (!path || !volumeRoot || !volumeLabel) {
        throw new AppError(ERROR_CODES.usage, "ingest requires --path, --volume-root and --volume-label");
      }
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const plugin = classificationPlugin(repo);
        const files = collectFiles(path);
        const outcomes: IngestOutcome[] = files.map((file) =>
          ingestFile(
            { repo, plugin, mediaDir: config.mediaDir },
            { sourcePath: file, volumeRoot, volumeLabel },
          ),
        );
        const counts: Record<string, number> = {};
        for (const outcome of outcomes) {
          const key = `${outcome.status}:${outcome.classification}:${outcome.reasonCode}`;
          counts[key] = (counts[key] ?? 0) + 1;
        }
        if (json) process.stdout.write(`${JSON.stringify({ counts, results: outcomes.map(({ status, classification, reasonCode }) => ({ status, classification, reasonCode })) })}\n`);
        else for (const [key, count] of Object.entries(counts)) process.stdout.write(`${key}  ${count}\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "private": {
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const sub = args.positionals[0] ?? "list";
        if (sub === "diagnose") {
          const rows = diagnoseAssets(repo);
          if (json) process.stdout.write(`${JSON.stringify(rows)}\n`);
          else for (const row of rows) process.stdout.write(`${row.classification}  ${row.reason}  ${row.count}\n`);
        } else {
          const rows = listPrivateAssets(repo);
          for (const row of rows) {
            process.stdout.write(`${row.assetId}  ${row.classification}  ${row.originalName ?? "-"}  ${row.sourcePath ?? "-"}\n`);
          }
        }
      } finally {
        db.close();
      }
      return 0;
    }
    case "classification": {
      const sub = args.positionals[0] ?? "show";
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        if (sub === "show") {
          const settings = loadClassificationSettings(repo);
          const stored = settings.config;
          const holdUnlabeled = settings.holdUnlabeled;
          const view = {
            ...stored,
            holdUnlabeled,
            version: classificationVersion(stored),
            policyVersion: eligibilityVersion(stored, holdUnlabeled),
          };
          if (json) {
            process.stdout.write(`${JSON.stringify(view)}\n`);
          } else {
            process.stdout.write(`classification version: ${view.version}\n`);
            process.stdout.write(`eligibility version: ${view.policyVersion}\n`);
            process.stdout.write(`hold unlabeled: ${holdUnlabeled ? "on" : "off"}\n`);
            for (const name of ["forbidden", "anonymous"] as const) {
              const entry = stored[name];
              process.stdout.write(`${name}\n`);
              process.stdout.write(`  filename: ${entry.filename.join(", ")}\n`);
              process.stdout.write(`  lightroomLabel: ${entry.lightroomLabel.join(", ")}\n`);
            }
          }
          return 0;
        }
        if (sub === "set") {
          const file = stringFlag(args, "file");
          if (file === undefined) {
            throw new AppError(ERROR_CODES.usage, "classification set requires --file <json>");
          }
          let raw: unknown;
          let text: string;
          try {
            text = readFileSync(file, "utf8");
          } catch {
            throw new AppError(ERROR_CODES.usage, "cannot read classification file");
          }
          try {
            raw = JSON.parse(text);
          } catch {
            throw new AppError(ERROR_CODES.validation, "classification file must be valid JSON");
          }
          // Accepts the show output (hold + both version fields); config and
          // hold are written in one transaction, so a failure writes neither.
          const document = parseClassificationDocument(raw, loadClassificationSettings(repo).holdUnlabeled);
          const saved = repo.transaction(() => {
            const config = saveClassification(repo, document.config);
            if (document.holdUnlabeled !== undefined) saveHoldUnlabeled(repo, document.holdUnlabeled);
            return config;
          });
          process.stdout.write(json
            ? `${JSON.stringify(saved)}\n`
            : `classification saved (${classificationVersion(saved)})\n`);
          return 0;
        }
        if (sub === "reset") {
          const saved = resetClassification(repo);
          process.stdout.write(json
            ? `${JSON.stringify({ ...saved.config, holdUnlabeled: saved.holdUnlabeled })}\n`
            : `classification reset to defaults (${classificationVersion(saved.config)}, hold unlabeled on)\n`);
          return 0;
        }
        if (sub === "hold-unlabeled") {
          const value = args.positionals[1];
          if (value !== "on" && value !== "off") {
            throw new AppError(ERROR_CODES.usage, "classification hold-unlabeled requires on or off");
          }
          saveHoldUnlabeled(repo, value === "on");
          process.stdout.write(json ? `${JSON.stringify({ holdUnlabeled: value === "on" })}\n` : `hold unlabeled ${value}\n`);
          return 0;
        }
        throw new AppError(ERROR_CODES.usage, "classification requires show, set --file <json>, reset or hold-unlabeled on|off");
      } finally {
        db.close();
      }
    }
    case "check": {
      if (args.flags.get("offline") !== true) {
        throw new AppError(ERROR_CODES.usage, "check currently requires --offline");
      }
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      const draftId = stringFlag(args, "draft");
      const results: ReturnType<typeof checkDraftOffline>[] = [];
      if (existsSync(config.databasePath)) {
        const db = openDatabase(config.databasePath);
        try {
          const repo = new Repository(db);
          const drafts = draftId === undefined ? repo.listDrafts() : [repo.getDraft(draftId)];
          for (const draft of drafts) results.push(checkDraftOffline(repo, config, draft.id));
        } finally {
          db.close();
        }
      } else if (draftId !== undefined) {
        throw new AppError(ERROR_CODES.notFound, `draft not found: ${draftId}`);
      }
      const problems = results.flatMap((result) => result.problems.map((problem) => `${result.draftId}: ${problem}`));
      const result = { ok: problems.length === 0, checked: results.length, problems, results };
      if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
      else if (problems.length === 0) process.stdout.write(`offline check ok (${results.length} drafts checked)\n`);
      else for (const problem of problems) process.stdout.write(`${problem}\n`);
      return problems.length === 0 ? 0 : 3; // EXIT_CODES.validation
    }
    case "export": {
      const draftId = stringFlag(args, "draft");
      if (!draftId) throw new AppError(ERROR_CODES.usage, "export requires --draft <id>");
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const result = exportDraft(new Repository(db), config, draftId);
        if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
        else process.stdout.write(`exported ${result.files.length} file(s) to ${result.dir}\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "simulate": {
      const draftId = stringFlag(args, "draft");
      if (!draftId) throw new AppError(ERROR_CODES.usage, "simulate requires --draft <id>");
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const result = simulateDraft(new Repository(db), config, draftId);
        if (json) process.stdout.write(`${JSON.stringify(result)}\n`);
        else for (const step of result.steps) process.stdout.write(`${step.step}: ${step.detail}\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "approval-preview": {
      const draftId = stringFlag(args, "draft");
      if (!draftId) throw new AppError(ERROR_CODES.usage, "approval-preview requires --draft <id>");
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const preview = approvalPreview(new Repository(db), config, draftId);
        if (json) {
          process.stdout.write(`${JSON.stringify(preview)}\n`);
        } else {
          process.stdout.write("Privat: Originalname / Klasse                 Öffentlich: Alt-Text\n");
          preview.originals.forEach((original, index) => {
            process.stdout.write(`${original.originalName || "-"} / ${original.classification}  →  ${preview.public.altTexts[index]?.altText ?? ""}\n`);
          });
          process.stdout.write(`Format: ${preview.public.format}\n`);
          process.stdout.write(`Caption: ${preview.public.caption}\n`);
          process.stdout.write(`Personen: ${preview.public.people.map((person) => `${person.handle} (${person.role})`).join(", ") || "-"}\n`);
          process.stdout.write(`Termin: ${preview.public.scheduleLocal || "-"} / ${preview.public.scheduleUtc || "-"}\n`);
          process.stdout.write(`Policy: ${preview.public.policyState}\n`);
          for (const warning of preview.public.warnings) process.stdout.write(`Warnung: ${warning}\n`);
        }
      } finally {
        db.close();
      }
      return 0;
    }
    case "approve": {
      const draftId = stringFlag(args, "draft");
      const accountId = stringFlag(args, "account");
      if (!draftId || !accountId) {
        throw new AppError(ERROR_CODES.usage, "approve requires --draft <id> and --account <id>");
      }
      const scheduleLocal = stringFlag(args, "schedule-local");
      const exportOnly = args.flags.get("export-only") === true;
      const publishNow = args.flags.get("publish-now") === true;
      if (exportOnly && (scheduleLocal !== undefined || publishNow)) {
        throw new AppError(ERROR_CODES.usage, "--export-only is mutually exclusive with --schedule-local/--publish-now");
      }
      if (publishNow && scheduleLocal !== undefined) {
        throw new AppError(ERROR_CODES.usage, "--publish-now is mutually exclusive with --schedule-local");
      }
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        if (exportOnly) {
          // "Nur exportieren": no approval, no job, no signing key involved.
          const exported = exportDraft(repo, config, draftId);
          process.stdout.write(`${JSON.stringify({
            approvalId: null, fingerprint: null, jobId: null, state: "exported",
            mediaHashesCount: exported.manifest.files.length,
          })}\n`);
          process.stdout.write(`Nur exportieren: ${exported.files.length} Dateien in ${exported.dir}\n`);
          return 0;
        }
        const result = createApproval(repo, config, draftId, {
          accountId,
          ...(scheduleLocal === undefined ? {} : { scheduleLocal }),
          ...(args.flags.get("yellow-confirmed") === true ? { yellowNoNamesConfirmed: true } : {}),
          ...(args.flags.get("manual-finish") === true ? { manualFinish: true } : {}),
          ...(args.flags.get("rights-unverified") === true ? { rightsAcknowledged: true } : {}),
          ...(process.env["IGPLAN_APPROVAL_KEYCHAIN"] === "1" ? { enableKeychain: true } : {}),
        });
        const state = repo.getJob(result.jobId).state;
        process.stdout.write(`${JSON.stringify({
          approvalId: result.approvalId,
          fingerprint: result.fingerprint,
          signer: result.signer,
          userPresence: result.userPresence,
          jobId: result.jobId,
          state,
          mediaHashesCount: result.payload.mediaHashes.length,
        })}\n`);
        const action = scheduleLocal === undefined
          ? `Jetzt veröffentlichen: ${result.approvalId}`
          : `Terminieren für ${scheduleLocal}: ${result.approvalId}`;
        process.stdout.write(`${action} · ${state} · signer ${result.signer}${result.userPresence ? "" : " (no OS user-presence proof)"}\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "accounts": {
      const sub = args.positionals[0] ?? "list";
      if (!["list", "status", "connect", "switch", "disconnect", "refresh", "pages"].includes(sub)) {
        throw new AppError(ERROR_CODES.usage,
          "accounts requires list, status, connect, switch, disconnect, refresh or pages");
      }
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        // Linking a productive account is consequential. Gate before opening a
        // browser or touching the token store; without a stored grant this
        // fails with the policy exit code even on hosts without Keychain.
        if (sub === "connect") {
          await requireConsent(repo, "link_meta_account", {
            confirmed: args.flags.get("yes") === true,
            interactive: process.stdin.isTTY === true,
            ask: askInteractive,
          });
        }
        const tokenStore = cliTokenStore(args, config.dataDir);
        if (await tokenStore.status() === "unsupported") {
          throw new AppError(ERROR_CODES.unavailable, UNSUPPORTED_TOKEN_STORE_MESSAGE);
        }

        if (sub === "list" || sub === "status") {
          const report = await listAccountsWithStatus(repo, tokenStore, new Date());
          if (json) {
            const payload: Record<string, unknown> = { ...report };
            if (sub === "status") {
              payload["capabilities"] = LOGIN_METHODS.map((loginMethod) => ({
                loginMethod, ...capabilitiesFor(loginMethod),
              }));
            }
            process.stdout.write(`${JSON.stringify(payload)}\n`);
          } else {
            if (sub === "status") {
              process.stdout.write(`token store: ${report.storeStatus}; active: ${report.activeAccountId ?? "none"}\n`);
              for (const loginMethod of LOGIN_METHODS) {
                const matrix = capabilitiesFor(loginMethod);
                process.stdout.write(`${loginMethod}  publish=${matrix.publish}  insights=${matrix.insights}  refresh=${matrix.refresh}\n`);
                for (const note of matrix.notes) process.stdout.write(`  - ${note}\n`);
              }
            }
            for (const account of report.accounts) {
              process.stdout.write(`${account.id}  ${account.username}  ${account.loginMethod}  ${account.state}  ${account.expiresAt ?? "-"}\n`);
              if (account.reason !== null) process.stdout.write(`  ${account.reason}\n`);
            }
          }
          return 0;
        }

        if (sub === "pages") {
          const activeId = repo.getSetting<string | null>("accounts.active", null);
          if (activeId === null) throw new AppError(ERROR_CODES.notFound, "no active account; connect one first");
          const stored = await tokenStore.get(activeId);
          if (stored === null) throw new AppError(ERROR_CODES.unavailable, "token missing; reconnect the account");
          const { pages, pageTokens } = await createManagedPagesFetcher()(stored.accessToken);
          const view = pages.map((page) => ({ ...page, pageTokenAvailable: pageTokens.has(page.pageId) }));
          if (json) {
            process.stdout.write(`${JSON.stringify({ pages: view })}\n`);
          } else if (view.length === 0) {
            process.stdout.write("no Pages assigned to this system user\n");
          } else {
            for (const page of view) {
              process.stdout.write(`${page.pageId}  ${page.name}  ig=${page.instagramUsername ?? "-"}  page_token=${page.pageTokenAvailable ? "available" : "missing"}\n`);
            }
          }
          return 0;
        }

        if (sub === "connect") {
          const loginMethodRaw = stringFlag(args, "login-method") ?? "instagram_login";
          if (!(LOGIN_METHODS as readonly string[]).includes(loginMethodRaw)) {
            throw new AppError(ERROR_CODES.usage, `unknown --login-method: ${loginMethodRaw}`);
          }
          const appId = stringFlag(args, "app-id");
          const secretEnv = stringFlag(args, "app-secret-env");
          if (!appId || !secretEnv) {
            throw new AppError(ERROR_CODES.usage, "accounts connect requires --app-id and --app-secret-env <NAME>");
          }
          const appSecret = process.env[secretEnv];
          if (!appSecret) {
            throw new AppError(ERROR_CODES.usage, `no app secret in environment variable ${secretEnv}`);
          }
          const portRaw = stringFlag(args, "port");
          const port = portRaw === undefined ? undefined : Number(portRaw);
          if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535)) {
            throw new AppError(ERROR_CODES.usage, "--port must be a valid TCP port");
          }
          const loginMethod = loginMethodRaw as LoginMethod;
          const configId = optionalStringFlag(args, "config-id");
          if (configId !== undefined && loginMethod !== "unified_login") {
            throw new AppError(ERROR_CODES.usage,
              "--config-id is only supported with --login-method unified_login");
          }
          const igUserId = igUserIdOption(args);
          // The explicit id bypasses the assigned-accounts discovery that only
          // unified_login has; on instagram_login it would drop account_type.
          if (igUserId !== undefined && loginMethod !== "unified_login") {
            throw new AppError(ERROR_CODES.usage,
              "--ig-user-id/IGPLAN_IG_USER_ID is only supported with --login-method unified_login");
          }
          const browserOpened = args.flags.get("no-browser") !== true;
          // Meta enforces HTTPS redirect URIs for newer apps, so a plain
          // loopback callback cannot be registered. Either the operator gives
          // the exact registered URI, or we expose the loopback callback over a
          // stable OpenTunnel route and print the URL to register.
          const explicitRedirect = optionalStringFlag(args, "redirect-uri") ?? envValue("IGPLAN_OAUTH_REDIRECT_URI");
          const useTunnel = args.flags.get("tunnel") === true;
          if (explicitRedirect !== undefined && useTunnel) {
            throw new AppError(ERROR_CODES.usage, "--redirect-uri and --tunnel are mutually exclusive");
          }
          // #88: a Unix socket replaces the local TCP callback listener. The
          // browser still calls the registered public HTTPS redirect, so one
          // must be given; a tunnel always targets a TCP port.
          const callbackSocket = optionalStringFlag(args, "callback-socket") ?? envValue("IGPLAN_OAUTH_CALLBACK_SOCKET");
          if (callbackSocket !== undefined && useTunnel) {
            throw new AppError(ERROR_CODES.usage, "--callback-socket and --tunnel are mutually exclusive");
          }
          if (callbackSocket !== undefined && explicitRedirect === undefined) {
            throw new AppError(ERROR_CODES.usage, "--callback-socket requires --redirect-uri <url>");
          }
          if (callbackSocket !== undefined && portRaw !== undefined) {
            throw new AppError(ERROR_CODES.usage, "--callback-socket replaces --port");
          }
          // Validated here for the consent decision; connectAccount validates
          // the same URI again before opening a listener.
          const explicitUrl = explicitRedirect === undefined ? undefined : assertRedirectUri(explicitRedirect, true);
          const explicitPort = explicitUrl?.port === undefined || explicitUrl.port === ""
            ? undefined
            : Number(explicitUrl.port);
          // A loopback redirect is called by the browser directly, so the
          // listener must own exactly its effective port (explicit, else 80/443).
          const loopbackRedirect = explicitUrl !== undefined && isLoopbackHost(explicitUrl.hostname);
          const effectiveRedirectPort = explicitUrl === undefined
            ? undefined
            : explicitPort ?? (explicitUrl.protocol === "http:" ? 80 : 443);
          const callbackPort = callbackSocket !== undefined
            ? undefined
            : port
              ?? (loopbackRedirect ? effectiveRedirectPort : undefined)
              ?? (useTunnel || explicitUrl !== undefined ? DEFAULT_OAUTH_CALLBACK_PORT : undefined);
          if ((useTunnel || explicitUrl !== undefined) && callbackPort === 0) {
            throw new AppError(ERROR_CODES.usage,
              "--tunnel or --redirect-uri requires a fixed --port (0 is not allowed)");
          }
          if (loopbackRedirect && port !== undefined && port !== effectiveRedirectPort) {
            throw new AppError(ERROR_CODES.usage,
              `--port ${port} does not match the redirect URI port ${effectiveRedirectPort}`);
          }
          const consentOptions = {
            confirmed: args.flags.get("yes") === true,
            interactive: process.stdin.isTTY === true,
            ask: askInteractive,
          };
          let tunnel: OAuthTunnel | undefined;
          let pendingConnect: Promise<OAuthTunnel> | undefined;
          const controller = new AbortController();
          const signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
          const tunnelHosts: string[] = [];
          try {
            // Any non-loopback OAuth redirect crosses the public tunnel
            // boundary, whether we start the tunnel or the operator runs it.
            if (useTunnel || (explicitUrl !== undefined && !isLoopbackHost(explicitUrl.hostname))) {
              await requireConsent(repo, "start_tunnel", consentOptions);
            }
            if (useTunnel) {
              // Ctrl-C during the consent wait must close the route, not rely
              // on process death; the SDK closes on abort.
              for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
                const handler = (): void => {
                  controller.abort();
                  void (async () => {
                    const connection = await pendingConnect?.catch(() => undefined);
                    await (connection ?? tunnel)?.close().catch(() => undefined);
                    process.exit(code);
                  })();
                };
                process.once(signal, handler);
                signalHandlers.push([signal, handler]);
              }
            }
            const account = await connectAccount({
              repo,
              tokenStore,
              appId,
              appSecret,
              loginMethod,
              ...(configId === undefined ? {} : { configId }),
              oauthDeps: {
                fetchIdentity: createGraphIdentityFetcher({
                  loginMethod,
                  ...(igUserId === undefined ? {} : { igUserId }),
                }),
                ...(callbackPort === undefined ? {} : { port: callbackPort }),
                ...(callbackSocket === undefined ? {} : { socketPath: callbackSocket }),
                ...(explicitRedirect === undefined ? {} : { redirectUri: explicitRedirect }),
                ...(useTunnel ? {
                  // Filled after the listener is bound: the tunnel targets the
                  // port we actually own, never a foreign service on 8090.
                  allowedHosts: tunnelHosts,
                  onCallbackStarted: async (callback) => {
                    const callbackUrl = new URL(callback.redirectUri);
                    // WHATWG URL drops the default port (80/443) from .port.
                    const localPort = callbackUrl.port === ""
                      ? (callbackUrl.protocol === "http:" ? 80 : 443)
                      : Number(callbackUrl.port);
                    // Test seam, gated like the memory token store:
                    // production always uses the installed SDK.
                    const specifier = process.env["IGPLAN_ALLOW_TUNNEL_OVERRIDE"] === "1"
                      ? process.env["IGPLAN_OPENTUNNEL_SPECIFIER"]
                      : undefined;
                    pendingConnect = openOAuthTunnel(
                      new OpenTunnelProvider(specifier === undefined ? {} : { specifier }),
                      {
                        localPort,
                        path: DEFAULT_CALLBACK_PATH,
                        signal: controller.signal,
                      },
                    );
                    tunnel = await pendingConnect;
                    tunnelHosts.push(new URL(tunnel.redirectUri).hostname);
                    process.stdout.write(`Redirect URI (register exactly in the Meta app): ${tunnel.redirectUri}\n`);
                    return tunnel.redirectUri;
                  },
                } : {}),
                onAuthorizeUrl: (url) => {
                  if (browserOpened) process.stdout.write("Open this URL in your browser:\n");
                  process.stdout.write(`${url}\n`);
                },
              },
            });
            // Deliberately no token in this projection.
            process.stdout.write(`${JSON.stringify({
              accountId: account.id,
              username: account.username,
              igUserId: account.igUserId,
              expiresAt: account.expiresAt,
            })}\n`);
            return 0;
          } finally {
            for (const [signal, handler] of signalHandlers) process.off(signal, handler);
            await tunnel?.close();
          }
        }

        const id = args.positionals[1];
        if (!id) throw new AppError(ERROR_CODES.usage, `accounts ${sub} requires an account id`);
        if (sub === "switch") {
          const result = switchAccount(repo, id);
          process.stdout.write(json
            ? `${JSON.stringify(result)}\n`
            : `active ${result.activeAccountId} (${result.username})\n`);
          return 0;
        }
        if (sub === "disconnect") {
          const result = await disconnectAccount(repo, tokenStore, id);
          process.stdout.write(json
            ? `${JSON.stringify(result)}\n`
            : `disconnected ${result.accountId}; drafts and jobs were kept\n`);
          return 0;
        }
        const result = await refreshAccount({ repo, tokenStore, accountId: id });
        process.stdout.write(json ? `${JSON.stringify(result)}\n` : `${result.state}: ${result.reason}\n`);
        return 0;
      } finally {
        db.close();
      }
    }
    case "agent": {
      const [kind, action] = args.positionals;
      if (kind === "connect") {
        return await runAgentConnect(args, json);
      }
      if (kind !== "token") {
        throw new AppError(ERROR_CODES.usage, "agent requires the token or connect subcommand");
      }
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const db = openDatabase(config.databasePath);
      try {
        const store = new AgentTokenStore(db);
        if (action === "create") {
          const name = optionalStringFlag(args, "name");
          if (name === undefined) {
            throw new AppError(ERROR_CODES.usage, "agent token create requires --name <n>");
          }
          const capabilities = repeatedStringFlag(args, "capability");
          if (capabilities.length === 0) {
            throw new AppError(ERROR_CODES.usage, `agent token create requires --capability <c> (one of ${AGENT_CAPABILITIES.join(", ")})`);
          }
          const expiresRaw = optionalStringFlag(args, "expires-in-days");
          if (expiresRaw !== undefined && !/^[0-9]+$/u.test(expiresRaw)) {
            throw new AppError(ERROR_CODES.usage, "--expires-in-days must be a positive integer");
          }
          const expiresInDays = expiresRaw === undefined ? undefined : Number(expiresRaw);
          const { record, token } = store.create({
            name,
            capabilities,
            ...(expiresInDays === undefined ? {} : { expiresInDays }),
          });
          if (json) {
            process.stdout.write(`${JSON.stringify({ ...record, token })}\n`);
          } else {
            process.stdout.write(`created ${record.id} (${record.name})\n`);
            process.stdout.write(`  capabilities: ${record.capabilities.join(", ")}\n`);
            process.stdout.write(`  expires: ${record.expiresAt ?? "never"}\n`);
            process.stdout.write(`  token (shown once, store it now): ${token}\n`);
          }
          return 0;
        }
        if (action === "list") {
          const tokens = store.list();
          if (json) {
            process.stdout.write(`${JSON.stringify({ tokens })}\n`);
          } else if (tokens.length === 0) {
            process.stdout.write("no agent tokens\n");
          } else {
            for (const record of tokens) {
              process.stdout.write(
                `${record.id}  ${record.name}  ${record.capabilities.join("+") || "-"}  ` +
                `expires=${record.expiresAt ?? "-"}  last-used=${record.lastUsedAt ?? "-"}  ` +
                `${record.revokedAt === null ? "active" : `revoked=${record.revokedAt}`}\n`,
              );
            }
          }
          return 0;
        }
        if (action === undefined) {
          throw new AppError(ERROR_CODES.usage, "agent token requires create, list, rotate <id> or revoke <id>");
        }
        const id = args.positionals[2];
        if (id === undefined) {
          throw new AppError(ERROR_CODES.usage, `agent token ${action} requires a token id`);
        }
        if (action === "rotate") {
          const rotated = store.rotate(id);
          if (rotated === null) throw new AppError(ERROR_CODES.notFound, `agent token not found: ${id}`);
          if (json) {
            process.stdout.write(`${JSON.stringify({ ...rotated.record, token: rotated.token })}\n`);
          } else {
            process.stdout.write(`rotated ${rotated.record.id} (${rotated.record.name}); the old token is invalid\n`);
            process.stdout.write(`  token (shown once, store it now): ${rotated.token}\n`);
          }
          return 0;
        }
        if (action === "revoke") {
          if (!store.revoke(id)) throw new AppError(ERROR_CODES.notFound, `agent token not found: ${id}`);
          process.stdout.write(json ? `${JSON.stringify({ id, revoked: true })}\n` : `revoked ${id}\n`);
          return 0;
        }
        throw new AppError(ERROR_CODES.usage, "agent token requires create, list, rotate <id> or revoke <id>");
      } finally {
        db.close();
      }
    }
    case "rights": {
      const sub = args.positionals[0] ?? "list";
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const asset = stringFlag(args, "asset");
        const article = stringFlag(args, "article");
        if (sub === "set" && (asset === undefined) === (article === undefined)) {
          throw new AppError(ERROR_CODES.usage, "exactly one of --asset <id> or --article <id> is required");
        }
        const scopeKind: RightsScopeKind = asset !== undefined ? "asset" : "article";
        const scopeId = asset ?? article ?? "";
        const rightsStates = ["unknown", "cleared", "restricted", "denied"];
        const externalStates = ["unknown", "allowed", "denied"];

        if (sub === "list") {
          if (asset !== undefined && article !== undefined) {
            throw new AppError(ERROR_CODES.usage, "--asset and --article are mutually exclusive");
          }
          const rows = asset !== undefined || article !== undefined
            ? repo.listRightsDecisions({ scopeKind, scopeId })
            : repo.listAllRightsDecisions();
          process.stdout.write(`${JSON.stringify({ decisions: rows })}\n`);
        } else if (sub === "set") {
          const rights = stringFlag(args, "rights");
          if (rights === undefined || !rightsStates.includes(rights)) {
            throw new AppError(ERROR_CODES.usage, `--rights must be one of ${rightsStates.join(", ")}`);
          }
          const external = stringFlag(args, "external") ?? "unknown";
          if (!externalStates.includes(external)) {
            throw new AppError(ERROR_CODES.usage, `--external must be one of ${externalStates.join(", ")}`);
          }
          const decision = repo.addRightsDecision({
            scopeKind,
            scopeId,
            source: "human",
            status: "confirmed",
            rights: rights as "unknown" | "cleared" | "restricted" | "denied",
            externalProcessing: external as "unknown" | "allowed" | "denied",
            instagramAllowed: args.flags.get("instagram") === true,
            aiAllowed: args.flags.get("ai") === true,
            accreditation: stringFlag(args, "accreditation") ?? null,
            embargoUntil: stringFlag(args, "embargo-until") ?? null,
            note: stringFlag(args, "note") ?? null,
            decidedBy: "cli",
          });
          process.stdout.write(`${JSON.stringify(decision)}\n`);
        } else if (sub === "import") {
          const file = stringFlag(args, "file");
          if (file === undefined) throw new AppError(ERROR_CODES.usage, "rights import requires --file <json>");
          const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
          if (!Array.isArray(parsed)) throw new AppError(ERROR_CODES.validation, "rights import file must be a JSON array");
          const rows = parsed as Record<string, unknown>[];
          const ids = repo.transaction(() => rows.map((row) => {
            const rowScope = row["scopeKind"];
            if (rowScope !== "asset" && rowScope !== "article") {
              throw new AppError(ERROR_CODES.validation, "each imported decision needs scopeKind asset|article");
            }
            return repo.addRightsDecision({
              scopeKind: rowScope,
              scopeId: String(row["scopeId"] ?? ""),
              source: "import",
              rights: rightsStates.includes(String(row["rights"]))
                ? row["rights"] as "unknown" | "cleared" | "restricted" | "denied"
                : "unknown",
              accreditation: typeof row["accreditation"] === "string" ? row["accreditation"] : null,
              embargoUntil: typeof row["embargoUntil"] === "string" ? row["embargoUntil"] : null,
              externalProcessing: externalStates.includes(String(row["externalProcessing"]))
                ? row["externalProcessing"] as "unknown" | "allowed" | "denied"
                : "unknown",
              instagramAllowed: row["instagramAllowed"] === true,
              aiAllowed: row["aiAllowed"] === true,
              note: typeof row["note"] === "string" ? row["note"] : null,
            }).id;
          }));
          process.stdout.write(`${JSON.stringify({ imported: ids.length, ids })}\n`);
        } else if (sub === "confirm" || sub === "reject") {
          const id = args.positionals[1];
          if (id === undefined) throw new AppError(ERROR_CODES.usage, `rights ${sub} requires a decision id`);
          const decision = repo.decideRightsProposal(id, sub === "confirm" ? "confirmed" : "rejected", "cli");
          process.stdout.write(`${JSON.stringify(decision)}\n`);
        } else {
          throw new AppError(ERROR_CODES.usage, "rights requires list, set, import, confirm or reject");
        }
      } finally {
        db.close();
      }
      return 0;
    }
    case "consent": {
      const sub = args.positionals[0] ?? "list";
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        if (sub === "list") {
          const states = listConsent(repo);
          if (json) process.stdout.write(`${JSON.stringify(states)}\n`);
          else for (const state of states) process.stdout.write(`${state.action}  ${state.granted ? "granted" : "not granted"}\n`);
          return 0;
        }
        if (sub !== "grant" && sub !== "revoke") {
          throw new AppError(ERROR_CODES.usage, "consent requires list, grant <action> or revoke <action>");
        }
        const action = args.positionals[1];
        if (action === undefined) throw new AppError(ERROR_CODES.usage, `consent ${sub} requires an action`);
        if (sub === "grant") grantConsent(repo, action);
        else revokeConsent(repo, action);
        const state = { action, granted: sub === "grant" };
        process.stdout.write(json ? `${JSON.stringify(state)}\n` : `${action}  ${state.granted ? "granted" : "revoked"}\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "stop-all": {
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const result = await stopAll(new Repository(db));
        process.stdout.write(json
          ? `${JSON.stringify(result)}\n`
          : `stopped ${result.jobsStopped} job(s), ${result.targetsStopped} target(s), ${result.sessionsStopped} image session(s) in this process\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "run-due": {
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: true });
      const toleranceRaw = stringFlag(args, "tolerance-minutes");
      const toleranceMs = ((): number | undefined => {
        if (!args.flags.has("tolerance-minutes")) return undefined;
        if (toleranceRaw === undefined) {
          throw new AppError(ERROR_CODES.usage, "--tolerance-minutes needs a number of minutes");
        }
        const value = Number(toleranceRaw);
        if (!Number.isFinite(value) || value < 0) {
          throw new AppError(ERROR_CODES.usage, "--tolerance-minutes must be a non-negative number");
        }
        return value * 60_000;
      })();
      // Optional source revalidation before each publish (#33). The plugin
      // and volume root stay in this process; only a verdict crosses into the
      // scheduler, so the agent never sees the plugin.
      const volumeRoot = optionalStringFlag(args, "volume-root");
      // No Meta token in args or plist: credentials come from the user
      // session. Without them the scheduler still marks missed runs and
      // reports warnings, but skips due jobs.
      // Same Graph path segment as serve: validate before any client exists.
      const igUserId = parseIgUserId(envValue("IGPLAN_IG_USER_ID"), "IGPLAN_IG_USER_ID");
      const metaToken = process.env["IGPLAN_META_ACCESS_TOKEN"];
      const hasToken = metaToken !== undefined;
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const revalidateDraft = volumeRoot === undefined
          ? undefined
          : (() => {
              const plugin = classificationPlugin(repo);
              // A source that cannot be read right now is retried next pass;
              // a policy verdict (red/unknown labels) is final for this job.
              // policy_unavailable stays final too: without a retry budget a
              // permanently broken policy would retry forever, while a parked
              // job is visible to the operator.
              const transient = new Set([
                "volume_unavailable", "volume_mismatch", "source_unreadable", "source_changed_during_read",
              ]);
              return (draftId: string): RevalidationVerdict => {
                for (const image of repo.listDraftImages(draftId)) {
                  const outcome = revalidateAsset(
                    { repo, plugin, mediaDir: config.mediaDir },
                    { assetId: image.assetId, volumeRoot },
                  );
                  // Red and unknown always block; a green reclassification
                  // (e.g. a new policy version) is still safe to publish.
                  if (!revalidationAllowsPublish(outcome)) {
                    return {
                      ok: false,
                      transient: transient.has(outcome.reasonCode),
                      message: `${outcome.status}: ${outcome.reasonCode} for asset ${outcome.assetId} (${outcome.classification})`,
                    };
                  }
                }
                return { ok: true };
              };
            })();
        // Tunnel + first external transfer are consequential. Gate before
        // constructing any graph client: only the scheduler library stays
        // non-interactive, this CLI boundary requires both grants (sticky).
        // A token alone does no work when no job can run and no target is due.
        const dueTargets = repo.listDuePublishTargets(new Date().toISOString()).length;
        if (hasToken && (igUserId !== undefined || dueTargets > 0)) {
          const consentOptions = {
            confirmed: args.flags.get("yes") === true,
            interactive: process.stdin.isTTY === true,
            ask: askInteractive,
          };
          await requireConsent(repo, "start_tunnel", consentOptions);
          await requireConsent(repo, "first_external_transfer", consentOptions);
        }
        const graph = metaToken === undefined ? undefined : new HttpGraphClient(GRAPH_API_BASE, metaToken);
        const tunnelProvider = graph === undefined ? undefined : new OpenTunnelProvider();
        // One Page-token lookup per Page per pass; the token stays in memory
        // and is never printed, logged or persisted.
        const pageClients = new Map<string, HttpGraphClient>();
        const graphFor = async (target: { platform: string; targetExternalId: string }): Promise<HttpGraphClient> => {
          if (target.platform === "instagram") {
            if (graph === undefined) throw new AppError(ERROR_CODES.unavailable, "no Meta credentials");
            return graph;
          }
          // Fail closed: a third platform must not silently get a Page token.
          if (target.platform !== "facebook_page") {
            throw new AppError(ERROR_CODES.validation, `unsupported target platform: ${target.platform}`);
          }
          const cached = pageClients.get(target.targetExternalId);
          if (cached !== undefined) return cached;
          if (metaToken === undefined) throw new AppError(ERROR_CODES.unavailable, "no Meta credentials");
          const pageToken = await resolvePageToken(metaToken, target.targetExternalId);
          if (pageToken === null) {
            throw new AppError(
              ERROR_CODES.notFound,
              `no Page token for ${target.targetExternalId}: assign the Page asset to the system user (issue #29)`,
            );
          }
          const client = new HttpGraphClient(GRAPH_API_BASE, pageToken);
          pageClients.set(target.targetExternalId, client);
          return client;
        };
        const result = await runDueJobs({
          repo,
          config,
          ...(graph === undefined || igUserId === undefined ? {} : { graph, igUserId }),
          ...(tunnelProvider === undefined ? {} : { tunnelProvider }),
          ...(graph === undefined || tunnelProvider === undefined ? {} : {
            runTarget: (targetId: string, owner: string, options?: { revalidated?: boolean }) => runPublishTarget(targetId, {
              repo,
              config,
              graphFor,
              tunnelProvider,
              leaseOwner: owner,
              // The scheduler already refreshed the source in this pass when it
              // says so; passing the hook again would read every file twice.
              ...(revalidateDraft === undefined || options?.revalidated === true ? {} : { revalidateDraft }),
            }),
          }),
          accountId: process.env["IGPLAN_ACCOUNT_ID"] ?? "default",
          ...(toleranceMs === undefined ? {} : { toleranceMs }),
          ...(revalidateDraft === undefined ? {} : { revalidateDraft }),
        });
        if (json) {
          process.stdout.write(`${JSON.stringify(result)}\n`);
        } else {
          process.stdout.write(
            `run-due ${result.startedAt}: ran ${result.ran.length}, missed ${result.missed.length}, skipped ${result.skipped.length}; targets ran ${result.targets.ran.length}, missed ${result.targets.missed.length}, skipped ${result.targets.skipped.length}\n`,
          );
          for (const entry of result.ran) process.stdout.write(`ran ${entry.jobId} ${entry.outcome}\n`);
          for (const entry of result.missed) process.stdout.write(`missed ${entry.jobId} ${entry.action}\n`);
          for (const entry of result.skipped) process.stdout.write(`skipped ${entry.jobId} ${entry.reason}\n`);
          for (const entry of result.targets.ran) process.stdout.write(`target ran ${entry.targetId} ${entry.outcome}\n`);
          for (const entry of result.targets.missed) process.stdout.write(`target missed ${entry.targetId} ${entry.action}\n`);
          for (const entry of result.targets.skipped) process.stdout.write(`target skipped ${entry.targetId} ${entry.reason}\n`);
          for (const entry of result.scheduleWarnings) process.stdout.write(`warning ${entry.jobId} ${entry.warning}\n`);
        }
      } finally {
        db.close();
      }
      return 0;
    }
    case "next-due": {
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const due = nextDue(repo, new Date());
        const dueTarget = nextDueTarget(repo, new Date());
        if (json) process.stdout.write(`${JSON.stringify({ job: due, target: dueTarget })}\n`);
        else {
          if (due === null) process.stdout.write("no scheduled jobs\n");
          else process.stdout.write(`${due.jobId} ${due.scheduledUtc ?? "now"} in ${Math.round(due.inMs / 1000)}s\n`);
          if (dueTarget === null) process.stdout.write("no scheduled targets\n");
          else process.stdout.write(`target ${dueTarget.targetId} ${dueTarget.platform} ${dueTarget.dueAt ?? "now"} in ${Math.round(dueTarget.inMs / 1000)}s\n`);
        }
      } finally {
        db.close();
      }
      return 0;
    }
    case "status": {
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        const scheduleWarningsForJobs = repo.listScheduledJobs().flatMap((job) => {
          const draft = repo.findDraft(job.draftId);
          const local = draft?.scheduleLocal;
          if (local === null || local === undefined || local === "") return [];
          const warning = scheduleWarnings(local, draft?.timezone ?? DEFAULT_TIMEZONE);
          return warning === null ? [] : [{ jobId: job.id, warning }];
        });
        process.stdout.write(`${JSON.stringify({
          ...operatorOverview(repo),
          nextDue: nextDue(repo, new Date()),
          nextDueTarget: nextDueTarget(repo, new Date()),
          scheduleWarnings: scheduleWarningsForJobs,
        })}\n`);
      } finally {
        db.close();
      }
      return 0;
    }
    case "sources": {
      const sub = args.positionals[0];
      if (sub !== "fetch" && sub !== "list") {
        throw new AppError(ERROR_CODES.usage, "sources requires fetch or list");
      }
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }), create: sub === "fetch" });
      if (sub === "list" && !existsSync(config.databasePath)) {
        throw new AppError(ERROR_CODES.notFound, "no local database yet");
      }
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        if (sub === "list") {
          const snapshots = listSourceSnapshots(repo);
          if (json) {
            process.stdout.write(`${JSON.stringify({ snapshots })}\n`);
          } else if (snapshots.length === 0) {
            process.stdout.write("no website posts stored\n");
          } else {
            for (const snapshot of snapshots) {
              process.stdout.write(`${snapshot.state} ${snapshot.externalId} ${snapshot.title} -> ${snapshot.proposalId ?? "-"} (${snapshot.proposalStatus ?? "missing"})\n`);
            }
          }
          return 0;
        }
        const url = stringFlag(args, "url") ?? process.env["IGPLAN_WEBSITE_FEED_URL"];
        if (!url) {
          throw new AppError(ERROR_CODES.usage, "sources fetch requires --url <feed> (or IGPLAN_WEBSITE_FEED_URL)");
        }
        const timeoutRaw = stringFlag(args, "timeout-ms");
        const maxRaw = stringFlag(args, "max-bytes");
        const timeoutMs = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
        const maxBytes = maxRaw === undefined ? undefined : Number(maxRaw);
        if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
          throw new AppError(ERROR_CODES.usage, "--timeout-ms must be a positive number");
        }
        if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
          throw new AppError(ERROR_CODES.usage, "--max-bytes must be a positive number");
        }
        const feed = await fetchWebsiteFeed({
          url,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(maxBytes === undefined ? {} : { maxBytes }),
        });
        const result = syncWebsiteFeed(repo, feed);
        if (json) {
          process.stdout.write(`${JSON.stringify(result)}\n`);
        } else {
          process.stdout.write(
            `website: ${result.posts} posts, ${result.created} new, ${result.updated} changed, ` +
            `${result.unchanged} unchanged, ${result.proposalIds.length} proposal(s)\n`,
          );
          for (const warning of result.warnings) process.stdout.write(`warning ${warning}\n`);
        }
      } finally {
        db.close();
      }
      return 0;
    }
    case "archive": {
      if (args.positionals[0] !== "link-manual") {
        throw new AppError(ERROR_CODES.usage, "archive requires the link-manual subcommand");
      }
      const articleId = stringFlag(args, "article");
      const mediaId = stringFlag(args, "media");
      if (!articleId || !mediaId) {
        throw new AppError(ERROR_CODES.usage, "archive link-manual requires --article <id> --media <id>");
      }
      const dataDir = dataDirFlag(args);
      const config = resolveConfig({ ...(dataDir === undefined ? {} : { dataDir }) });
      if (!existsSync(config.databasePath)) throw new AppError(ERROR_CODES.notFound, "no local database yet");
      const db = openDatabase(config.databasePath);
      try {
        const repo = new Repository(db);
        if (!repo.listArticles().some((article) => article.id === articleId)) {
          throw new AppError(ERROR_CODES.notFound, `article not found: ${articleId}`);
        }
        if (!repo.getMedia(mediaId)) throw new AppError(ERROR_CODES.notFound, `media not found: ${mediaId}`);
        const existing = repo.listLinks({ kind: "article_post", articleId })
          .find((link) => link.mediaId === mediaId);
        // own_publish evidence comes from Meta sync and must never be
        // downgraded to a manual claim. Keep the repository rule intact (sync
        // needs it) and guard this human-facing command at the boundary.
        if (existing?.evidence === "own_publish") {
          throw new AppError(ERROR_CODES.conflict, "link already has own_publish evidence; manual link refused", {
            articleId, mediaId, linkId: existing.id,
          });
        }
        if (existing?.manual && existing.status !== "confirmed") {
          throw new AppError(ERROR_CODES.conflict, `manual link decision ${existing.status} cannot be flipped to confirmed`, {
            articleId, mediaId, linkId: existing.id,
          });
        }
        const { conflicted } = repo.upsertLink({
          kind: "article_post",
          articleId,
          mediaId,
          status: "confirmed",
          evidence: "manual",
          evidenceLevel: 1,
          manual: true,
          provenanceNote: "manual link after offline export",
        });
        if (conflicted) {
          throw new AppError(ERROR_CODES.conflict, "existing manual link decision conflicts with this link", {
            articleId, mediaId,
          });
        }
        // Verified publication requires own_publish evidence from Meta sync.
        // A manual link stays distinguishable and never claims verification.
        const result = { linked: true, evidence: "manual", verifiedPublished: false };
        process.stdout.write(json ? `${JSON.stringify(result)}\n` : "linked manually; not verified published\n");
      } finally {
        db.close();
      }
      return 0;
    }
    case "tunnel": {
      if (args.positionals[0] !== "remove-profile") {
        throw new AppError(ERROR_CODES.usage, "tunnel requires the remove-profile subcommand");
      }
      // Explicit, operator-issued removal of this tool's profile only.
      // With the SDK absent AppError(unavailable) surfaces via main(); other
      // SDK failures get the same stable code and never leak SDK internals.
      try {
        await new OpenTunnelProvider().removeProfile();
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(ERROR_CODES.unavailable, "opentunnel profile removal failed");
      }
      process.stdout.write(`${JSON.stringify({ removed: true, profile: "instagram-planer" })}\n`);
      return 0;
    }
    case "version":
      process.stdout.write("0.0.0\n");
      return 0;
    case "help":
      process.stdout.write(USAGE);
      return 0;
    default:
      throw new AppError(ERROR_CODES.usage, `unknown command: ${args.command}`);
  }
}

function collectFiles(path: string): string[] {
  const stat = statSync(path);
  if (stat.isFile()) return [path];
  if (!stat.isDirectory()) throw new AppError(ERROR_CODES.usage, "path is neither file nor directory");
  return readdirSync(path, { recursive: true })
    .map((entry) => join(path, String(entry)))
    .filter((entry) => statSync(entry).isFile())
    .sort();
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof AppError) {
      process.stderr.write(`${error.code}: ${error.message}\n`);
      process.exitCode = EXIT_CODES[error.code];
    } else {
      process.stderr.write(`internal: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = EXIT_CODES.internal;
    }
  });
