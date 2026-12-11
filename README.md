# quota-checker

A standalone Bun + TypeScript service that keeps **live subscription quota** for Claude, ChatGPT and
Command Code, using its own logins and the providers' own usage APIs. Harnesses (Pi today) only read
its JSON over Tailscale; nothing polls providers per instance.

[![CI](https://github.com/bromoket/quota-checker/actions/workflows/ci.yml/badge.svg)](https://github.com/bromoket/quota-checker/actions/workflows/ci.yml)

- **No runtime dependencies.** Bun's `fetch`, WebCrypto, `Bun.serve` and Node built-ins only. It does not
  use Pi, the Claude/Codex/Command Code apps, CLIs or SDKs, and spawns no processes.
- **Own logins**, stored in `~/.local/state/quota-checker/credentials/<provider>.json` (dir 0700, files 0600,
  atomic writes, one file per provider so logins and refreshes never race across providers).
- Serves only your own tailnet: it binds to the node's Tailscale address and admits peers by `whois` login.

## Quick start

Requires [Bun](https://bun.sh) ≥ 1.4.2 and [Tailscale](https://tailscale.com) on the host.

```sh
git clone https://github.com/bromoket/quota-checker && cd quota-checker
bun install
bun src/cli.ts login claude     # and/or chatgpt, commandcode
bun src/cli.ts status
bun src/main.ts                 # serves http://<tailscale-ipv4>:8795
```

`deploy/quota-checker.service` is a hardened systemd unit to adapt (user, paths).

## Configuration

| Variable | Default |
| --- | --- |
| `QUOTA_CHECKER_STATE` | `~/.local/state/quota-checker` (credentials and state) |
| `QUOTA_CHECKER_PORT` | `8795` |
| `QUOTA_CHECKER_BIND` | this node's Tailscale IPv4 |
| `QUOTA_CHECKER_ALLOWED_LOGINS` | this node's own tailnet login (comma list) |
| `QUOTA_CHECKER_TAILSCALE_SOCKET` | `/var/run/tailscale/tailscaled.sock` |
| `QUOTA_CHECKER_INTERVAL_<CLAUDE\|CHATGPT\|COMMANDCODE>_SECONDS` | per-provider cadence, minimum 30 |

## Providers

| Provider | Login | Renewal | Usage API |
| --- | --- | --- | --- |
| Claude | OAuth 2.0 authorization code + PKCE (S256), headless copy-code redirect; scopes `user:profile user:inference` | rotating refresh token, 5 min before expiry | `GET api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1` (Claude Code's own request): 5h/7d, model-scoped weekly limits (Fable) from `limits[]`, and limit-reset grants |
| ChatGPT | OAuth device code (`auth.openai.com/codex/device`), then code exchange | rotating refresh token, 5 min before expiry | `GET chatgpt.com/backend-api/wham/usage` |
| Command Code | Studio account sign-in (`/studio/auth/cli`, state-checked loopback callback on fixed port 53710; forward it with `ssh -L` when the browser is on another machine), verified with `/alpha/whoami` | none: the account-bound key does not expire | `/alpha/billing/credits`, `/alpha/usage/summary`, `/alpha/billing/subscriptions` |

Command Code offers no OAuth token grant for accounts; its official CLI's `auth login` is exactly this
Studio sign-in, which issues a named, account-bound key. A revoked key shows as an auth failure.

Rotated refresh tokens are persisted **before** the new access token is used. If a usage call returns
401/403, the checker forces one refresh and retries once.

TODO: **Antigravity** (Google OAuth + its quota endpoint) as a fourth provider (`src/providers/index.ts`).

### Caveats

- These usage endpoints are what the official clients call; they are not published third-party APIs.
  The client-identification headers they expect are constants in each provider file.
- Claude's usage endpoint throttles readily (earlier: HTTP 429 after a few reads), hence the sparse cadence.
- The Claude and ChatGPT logins use those apps' public OAuth clients for **your own account**, read-only
  (no inference). Anthropic does not offer that as a supported third-party integration; treat it as
  personal tooling.
- ChatGPT device-code login must be allowed in ChatGPT settings → Security if the CLI reports it disabled.

## Cadence and failures

- Healthy, per provider (+0–10 % jitter; override with `QUOTA_CHECKER_INTERVAL_<PROVIDER>_SECONDS`):
  ChatGPT **60 s** (the Codex client's own cadence), Claude **15 min** (its usage endpoint throttles hard;
  live in between via observations), Command Code **5 min** (unmeasured).
- Throttled: `max(Retry-After, 60 s × 2^(n−1))`, capped at 30 min unless Retry-After asks for longer.
- Other failures: `max(Retry-After, 30 s × 2^(n−1))`, same cap.
- Authentication dead (revoked/expired grant, not logged in): **no further requests** until a new login is
  stored (detected from the credential file every 15 s, without network).
- A failure keeps serving the last good windows with their **own** `observedAt`, plus `failure`,
  `unavailable` and `nextRetryAt`. Backoff and last readings survive restarts (`state/<provider>.json`).
- Manual refresh: at most once per 60 s per provider and never inside a throttle cooldown.

## API (snapshot version 1)

Every route, including health, requires a tailnet peer whose `whois` login is this node's own login
(or one of `QUOTA_CHECKER_ALLOWED_LOGINS`). The server binds only to the node's Tailscale IPv4.
Identity comes from the Tailscale LocalAPI socket (`/var/run/tailscale/tailscaled.sock`).

| Route | Response |
| --- | --- |
| `GET /v1/quota` | `{ version: 1, generatedAt, quotas: { claude?, chatgpt?, commandcode? } }` |
| `POST /v1/refresh/<provider>` | `{ quota }` (rate-limited as above) |
| `POST /v1/observe/<provider>` | `{ windows: [{ id: "5h"\|"7d", usedPct, observedAt (ms), resetAt? }] }` from a client's own provider response headers → `{ accepted, quota }` |
| `GET /v1/history?points=N` | `{ version: 1, generatedAt, history: { <provider>: { <window>: { span (s), points: (usedPct\|null)[N] } } } }` — usage over each window's own span (5 h, 7 d, ~30 d), N = 4–96 buckets |
| `GET /v1/accounts` | `{ version: 1, generatedAt, agentrouter: [{ name, tokenName, userId, group, totalUsd, todayUsd, last24h: { requests, usd, errors, timeouts, firstTokenMs, models }, lastHour, lastRequestAt, failure? }] }` |
| `POST /v1/telemetry` | `{ events: [{ provider, model, at, outcome: ok\|error\|aborted, errorKind?, status?, inputTokens?, outputTokens?, cacheReadTokens?, costUsd?, durationMs?, client? }] }` (≤ 200) → `{ accepted, rejected }` |
| `GET /v1/telemetry?hours=N` | per provider: requests, errors, errorRate, byKind, tokens, costUsd, avgDurationMs, recent (current + previous hour), models — over every harness, N = 1–168 |
| `GET /healthz` | `{ ok, generatedAt }` |

A quota: `{ provider, label, windows: [{ id, label, usedPct, resetAt (Unix s), observedAt (ms), idle?,
resetEligible?, used?, cap?, unit? }], status?, plan?, resets?, fetchedAt, observedAt?, nextRetryAt?,
unavailable?, failure?: { kind: auth|throttled|network|invalid-payload|unavailable, status?, nextRetryAt? } }`.

## Live data between polls: observations

Clients report windows they read from the provider's own response headers (Pi: Claude's
`anthropic-ratelimit-unified-*` via Claude Bridge). Accepted only for 5h/7d, 0–1000 %, observed within the
last 15 min and not in the future, strictly newer than what is held; never changes the polling schedule.
Newer observations overlay the polled windows; if the last poll failed, the reading stays live and the
poll error moves to `pollFailure`. Observations persist across restarts.

## History and forecasts

Every good poll and accepted observation is sampled per window (at most every 5 min, or after 60 s when usage
moves ≥ 1 point) into `state/<provider>.history.json`, kept 32 days. Snapshot windows carry `ratePerHour` (burn
rate over the recent 15 % of the window's span, 30 min–12 h, ignoring anything before a reset) and `fullAt`
(Unix ms) when 100 % would be reached before the window resets.

## AgentRouter (API keys)

Not a plan-window provider: spend and health per key from `/v1/dashboard/billing/usage` (every 2 min) and the
key's full request log `/api/log/token` (every 20 min; ~9 MB for both keys, no paging). Keys live in
`credentials/agentrouter.json`; add or remove with `quota-checker login|logout agentrouter <name>` (the key is
read from stdin and checked against billing first). Account balance is not reachable with API keys (dashboard
access token + Aliyun WAF).

## Telemetry

Harnesses report every model response (any provider); stored as hourly buckets per provider/model for 7 days in
`state/telemetry.json`, flushed every 15 s when changed. Strictly validated; aborts are counted separately from
errors.

## Reset credits (Claude)

`cedar_ember` grants that are eligible, have a reset left and have not expired are summed into `resets`
and listed in `resetGrants` (`kind`: session = 5h, weekly = 7d, fable = gives back the week's Fable use,
full; `count`, `expiresAt`, `usableNow`, `paused`). Grants are only returned to a recognised Claude Code
surface, hence the Claude Code User-Agent. Pi shows the ⚡N RESET badge, a notification naming the kinds
when the count rises, and the breakdown in `/quota`. Redemption stays manual.

## Logins

Run these on the host where the service runs (over SSH is fine):

```sh
quota-checker login claude        # open the URL anywhere, paste the code#state shown after sign-in
quota-checker login chatgpt       # open auth.openai.com/codex/device anywhere, enter the shown code
quota-checker login commandcode   # browser elsewhere: first, on that machine: ssh -N -L 53710:127.0.0.1:53710 <host>
quota-checker status
```

`quota-checker` is `bun src/cli.ts`; link it onto your `PATH` or call it directly.
Command Code's Studio returns the key to the callback as a browser form POST (also accepted: JSON POST,
GET query).

The running service picks a new login up within 15 s. `logout <provider>` removes the local credential
(revoke the session in the provider's account settings too). `check` performs one immediate read of every
provider; prefer it while the service is stopped, because both share the providers' rate limits and a
concurrent refresh could race the rotating refresh token.

## Clients

[pi-harness-extensions](https://github.com/bromoket/pi-harness-extensions)' quota guard reads this service
when `quota-service.json` in Pi's agent directory holds `{ "url": "http://<host>:8795", "enabled": true }`.
Pi then makes no provider quota requests itself; when the checker is unreachable it keeps the last real
reading (aged honestly) or shows "quota service unreachable", and merges fresh observations from its own
model responses per window (newer wins).

## Tests

`bun run check` runs `tsc --noEmit` and `bun test` (OAuth flows, provider parsing, scheduling/backoff/rotation,
store, server, LocalAPI, real HTTP). The tests make no network requests outside localhost.

## License

MIT. See [SECURITY.md](SECURITY.md) to report a vulnerability.
