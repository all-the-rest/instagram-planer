# MCP / automation comment receiver

**Status:** Umgesetzt als begrenzter Adapter (#54), gehärtet um persistente Bearer-Tokens, Throttling, Lockout und Audit (#66) sowie die Review-Follow-ups (#80); Betrieb hinter dem Proxy (#51) und über den Unix-Socket (#86) inklusive, nur read/comment/suggest. Die ursprüngliche Empfehlung (kein MCP in V1) bleibt als Entscheidungshistorie unten stehen.

## Question

Would an MCP adapter or OpenCode automation improve how comments from the
agent reach the operator, compared to the current polling through the skill
and the local HTTP API?

## Evidence (checked 2026-12-17)

- Installed client: `opencode v2.6.0` (`opencode --version`).
- OpenCode automation is available in this environment: scheduled prompts and
  Code Mode actions (cron, interval, one-off timers) and triggers on MCP server
  events. MCP servers are supported and can be registered.
- The Instagram-Planer agent API already exposes everything a comment
  receiver would need: read drafts/changes/comments, write comments with
  idempotency keys, propose suggestions. No Meta credentials are needed for
  that path.

## Options

| Option | Benefit | Cost / risk |
| --- | --- | --- |
| A. No adapter: poll comments via skill + API (current) | Simple, no new process, token surface unchanged | Reaction is manual or timer-driven |
| B. Local MCP adapter (read/comment/suggest only) | Comments could arrive as MCP events; automation could react automatically | New long-running server, another place that holds a capability token, more code to audit; it would still poll the local API because it must not hold Meta credentials |
| C. OpenCode automation on top of A/B | Event-driven prompts when new comments exist | Needs B (or a polling script) first; automation execution locally is not yet proven for this scenario |

## Assessment

B adds an attack surface (a second token-bearing process) and real
complexity without removing the fundamental poll: the MCP server may only
talk to the local API, so Meta freshness is unchanged. Automatic reaction is
a convenience, not a V1 requirement; the operator can fetch comments on
demand. There is no measured need that justifies the adapter now.

## Recommendation

- Keep V1 on polling (option A). Do not build an MCP adapter now.
- Revisit only if the operator reports a concrete need for automatic
  reaction, or if OpenCode automation is proven locally for this flow.
- If revisited, open a scoped follow-up issue with hard limits: read,
  comment and suggest capabilities only; no approval, publish, settings,
  source expansion or Meta credentials.

## Update 2026-12-20: scoped revisit implemented (#54)

The operator asked for the revisit. The adapter is `POST /mcp` (Streamable
HTTP, stateless-friendly) and forwards every tool call to the existing Agent
API with the same capability token; the route checks remain the source of
truth. Exposed tools: draft list/get/changes/comments, comment create
(idempotency keys) and suggestion list/create. Approval, publish, scheduling,
settings, source expansion and draft confirmation are not tools. Protocol
support is the classic `initialize` handshake, so OpenCode clients should set
`"protocol": "legacy"`.
