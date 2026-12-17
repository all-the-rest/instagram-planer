/**
 * Pinned Meta Graph API version (#1).
 *
 * v25.0 was released on 2026-02-18 and Meta documents it as available until
 * 2028-07-29. The previous pin (v21.0) expires on 2027-01-21. Read-only calls
 * against the connected account (`/me`, `/me/permissions`,
 * `/{ig-id}/content_publishing_limit`) succeeded on both versions on
 * 2026-12-17; this constant is the single place to bump the version.
 */
export const GRAPH_API_VERSION = "v25.0";
export const GRAPH_API_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;
