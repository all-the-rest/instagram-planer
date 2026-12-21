/**
 * Background OAuth flow for the local web UI (#36).
 *
 * The app id and secret come from the serve environment and stay in this
 * process: the browser receives the authorize URL and the non-secret
 * AccountView, never the secret or a token. At most one flow runs at a time;
 * a repeated start while one is pending returns the same authorize URL.
 */

import { AppError, ERROR_CODES } from "../core/errors.ts";
import type { Repository } from "../store/repository.ts";
import {
  connectAccount,
  createGraphIdentityFetcher,
  type AccountView,
  type OAuthDeps,
} from "../accounts/service.ts";
import {
  DEFAULT_OAUTH_CALLBACK_PORT,
  isLoopbackHost,
  startLoopbackCallback,
  type LoginMethod,
  type LoopbackCallback,
} from "../accounts/oauth.ts";
import { UNSUPPORTED_TOKEN_STORE_MESSAGE, type TokenStore } from "../accounts/token-store.ts";

/** Stable wording for the UI and the API when the app credentials are absent. */
export const OAUTH_DISABLED_MESSAGE =
  "Account-Login in der Oberfläche ist deaktiviert: IGPLAN_APP_ID und IGPLAN_APP_SECRET fehlen in der Server-Umgebung";

export interface AccountOAuthSettings {
  appId: string;
  /** Operator secret: only ever held as a value in this process. */
  appSecret: string;
  loginMethod: LoginMethod;
  /** Facebook Login for Business configuration (unified_login only). */
  configId?: string;
  /**
   * Explicit Meta IG user id for the identity lookup (#90): a Unified Login
   * user token can read it even when no assigned account is listed. Only
   * unified_login; the CLI and the fetcher reject it for instagram_login.
   */
  igUserId?: string;
  /** Exact redirect URI registered at Meta (loopback or HTTPS tunnel). */
  redirectUri?: string;
  /** Fixed callback port; defaults to the redirect URI's port or 8090. */
  callbackPort?: number;
  /**
   * Unix-domain socket for the callback listener (#88) instead of the TCP
   * port; the registered public HTTPS redirect URI is still what the browser
   * calls (Caddy forwards it to this socket).
   */
  callbackSocket?: string;
  /** Test seam only: extra connect dependencies; serve never sets this. */
  deps?: Partial<OAuthDeps>;
}

export type AccountOAuthState = "idle" | "pending" | "done" | "error";

export interface AccountOAuthStatus {
  state: AccountOAuthState;
  /** Whether app id/secret are configured for this server. */
  configured: boolean;
  message?: string;
  /** Non-secret account projection; present after a successful login. */
  account?: AccountView;
}

interface ActiveFlow {
  controller: AbortController;
  authorizeUrl: Promise<string>;
  /** Rejects a still-waiting authorize URL (cancel/early failure). */
  fail: (error: unknown) => void;
  loginMethod: LoginMethod;
  callback: LoopbackCallback | null;
  cancelled: boolean;
}

export interface AccountOAuthFlowOptions {
  repo: Repository;
  tokenStore: TokenStore;
  /** Absent = the UI login stays disabled with a clear message. */
  settings?: AccountOAuthSettings;
}

function idleStatus(configured: boolean): AccountOAuthStatus {
  return configured
    ? { state: "idle", configured: true, message: "Bereit" }
    : { state: "idle", configured: false, message: OAUTH_DISABLED_MESSAGE };
}

/**
 * Redact a failure for the browser: AppError messages in the accounts code are
 * already sanitized (no secret, no token); anything else stays generic.
 */
function redactError(error: unknown): string {
  if (error instanceof AppError) return error.message;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EADDRINUSE") {
    return "Der OAuth-Callback-Port ist bereits belegt; anderen Prozess beenden oder die Redirect-Konfiguration prüfen";
  }
  return "OAuth ist fehlgeschlagen; Details stehen im Server-Log";
}

/**
 * The callback port: a registered redirect URI owns it (loopback: its own
 * port, tunnel: the fixed local port the tunnel targets); without a redirect
 * the browser calls the fixed loopback port directly.
 */
function callbackPortFor(settings: AccountOAuthSettings): number | undefined {
  if (settings.callbackPort !== undefined) return settings.callbackPort;
  if (settings.redirectUri === undefined) return DEFAULT_OAUTH_CALLBACK_PORT;
  try {
    return isLoopbackHost(new URL(settings.redirectUri).hostname) ? undefined : DEFAULT_OAUTH_CALLBACK_PORT;
  } catch {
    // connectAccount reports the malformed URI as a validation error.
    return undefined;
  }
}

export class AccountOAuthFlow {
  private readonly repo: Repository;
  private readonly tokenStore: TokenStore;
  private readonly settings: AccountOAuthSettings | undefined;
  private active: ActiveFlow | null = null;
  private current: AccountOAuthStatus;

  constructor(options: AccountOAuthFlowOptions) {
    this.repo = options.repo;
    this.tokenStore = options.tokenStore;
    this.settings = options.settings;
    this.current = idleStatus(this.settings !== undefined);
  }

  /** Read the running flow without letting TS narrow the field to never. */
  private pendingFlow(): ActiveFlow | null {
    return this.active;
  }

  status(): AccountOAuthStatus {
    return { ...this.current, configured: this.settings !== undefined };
  }

  /** Forget the last result (after a disconnect); a running flow is untouched. */
  reset(): void {
    if (this.active === null) this.current = idleStatus(this.settings !== undefined);
  }

  /** Stop the running flow: abort the wait and close the callback listener. */
  cancel(): AccountOAuthStatus {
    const flow = this.active;
    if (flow !== null) {
      flow.cancelled = true;
      this.active = null;
      // Abort settles the listener's waitForCode(); close is the explicit
      // shutdown the issue asks for (and covers injected test callbacks).
      flow.controller.abort();
      flow.callback?.close();
      // A start request still waiting for the authorize URL must not return
      // one after the operator cancelled.
      flow.fail(new AppError(ERROR_CODES.unavailable, "Login abgebrochen"));
      this.current = this.settings === undefined
        ? idleStatus(false)
        : {
          state: "idle",
          configured: true,
          // The callback may already be past the code: cancelling the wait
          // cannot undo a token exchange that is already running.
          message: "Login abgebrochen – ein laufender Token-Tausch kann noch abschließen",
        };
    }
    return this.status();
  }

  async start(): Promise<{ authorizeUrl: string; loginMethod: LoginMethod }> {
    const settings = this.settings;
    if (settings === undefined) {
      throw new AppError(ERROR_CODES.unavailable, OAUTH_DISABLED_MESSAGE);
    }
    const running = this.pendingFlow();
    if (running !== null) {
      return { authorizeUrl: await running.authorizeUrl, loginMethod: running.loginMethod };
    }
    if ((await this.tokenStore.status()) === "unsupported") {
      throw new AppError(ERROR_CODES.unavailable, UNSUPPORTED_TOKEN_STORE_MESSAGE);
    }
    // Re-check after the await: a parallel start may have created a flow in
    // the meantime. Between this check and the assignment below there is no
    // await, so only one flow can ever own the callback listener.
    const raced = this.pendingFlow();
    if (raced !== null) {
      return { authorizeUrl: await raced.authorizeUrl, loginMethod: raced.loginMethod };
    }

    let resolveUrl: (url: string) => void = () => undefined;
    let rejectUrl: (error: unknown) => void = () => undefined;
    const authorizeUrl = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve;
      rejectUrl = reject;
    });
    // start() awaits it; a second caller may not. Never leave it unhandled.
    void authorizeUrl.catch(() => undefined);

    const controller = new AbortController();
    const flow: ActiveFlow = {
      controller,
      authorizeUrl,
      fail: rejectUrl,
      loginMethod: settings.loginMethod,
      callback: null,
      cancelled: false,
    };
    const extra = settings.deps ?? {};
    // A socket replaces the TCP port entirely (callbackPortFor would otherwise
    // advertise 8090 for a public redirect).
    const port = settings.callbackSocket === undefined ? callbackPortFor(settings) : undefined;
    const deps: OAuthDeps = {
      fetchIdentity: createGraphIdentityFetcher({
        loginMethod: settings.loginMethod,
        ...(settings.igUserId === undefined ? {} : { igUserId: settings.igUserId }),
      }),
      ...extra,
      ...(port === undefined ? {} : { port }),
      ...(settings.callbackSocket === undefined ? {} : { socketPath: settings.callbackSocket }),
      ...(settings.redirectUri === undefined ? {} : { redirectUri: settings.redirectUri }),
      onAuthorizeUrl: (url) => {
        resolveUrl(url);
        extra.onAuthorizeUrl?.(url);
      },
      onCallbackStarted: async (callback) => {
        flow.callback = callback;
        const base = extra.onCallbackStarted === undefined ? undefined : await extra.onCallbackStarted(callback);
        // A registered tunnel URI is what the provider calls back: the
        // listener already accepts that host, so the authorize URL carries it.
        return settings.redirectUri ?? base;
      },
      startLoopbackCallback: (options) =>
        (extra.startLoopbackCallback ?? startLoopbackCallback)({ ...options, signal: controller.signal }),
    };

    // Own the flow only once its dependencies exist: a synchronous throw above
    // (e.g. an IG user id with the wrong login method) must not leave an active
    // flow whose authorize URL never settles - a retry would wait forever.
    this.active = flow;
    this.current = { state: "pending", configured: true, message: "Warte auf Bestätigung im Browser …" };

    const run = (async () => {
      try {
        const account = await connectAccount({
          repo: this.repo,
          tokenStore: this.tokenStore,
          loginMethod: settings.loginMethod,
          appId: settings.appId,
          appSecret: settings.appSecret,
          ...(settings.configId === undefined ? {} : { configId: settings.configId }),
          oauthDeps: deps,
        });
        if (!flow.cancelled && this.active === flow) {
          this.current = {
            state: "done",
            configured: true,
            message: `Konto verbunden: @${account.username}`,
            account,
          };
        }
      } catch (error) {
        const wrapped = error instanceof AppError
          ? error
          : new AppError(ERROR_CODES.unavailable, redactError(error));
        flow.fail(wrapped);
        if (!flow.cancelled && this.active === flow) {
          this.current = { state: "error", configured: true, message: wrapped.message };
        }
      } finally {
        if (this.active === flow) this.active = null;
      }
    })();
    void run;

    return { authorizeUrl: await authorizeUrl, loginMethod: settings.loginMethod };
  }
}
