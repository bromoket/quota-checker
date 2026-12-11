// ChatGPT plan usage (Codex limits): GET https://chatgpt.com/backend-api/wham/usage, the endpoint the
// Codex client reads for /status. Requires the account id from the access token.
import { epochSeconds, num, record, requestJson, str } from "../http.ts";
import { CHATGPT_REFRESH_MARGIN_MS, chatgptAccountId, chatgptRefresh } from "../oauth/chatgpt.ts";
import type { QuotaWindow } from "../types.ts";
import { failedQuota, observedQuota, requireOAuth, type Provider } from "./provider.ts";

export const CHATGPT_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const LABEL = "ChatGPT";
/** Client identification the endpoint enforces (Codex client rules, not token type alone); verified 2026-11-02. */
export const CHATGPT_CLIENT_HEADERS = { originator: "codex_cli_rs", "User-Agent": "codex_cli_rs/0.52.0 (Linux x86_64) quota-checker", "OpenAI-Beta": "responses=experimental" } as const;

export const chatgptProvider: Provider = {
    id: "chatgpt",
    label: LABEL,
    // The official Codex client polls this endpoint every 60 s.
    intervalMs: 60_000,
    observableWindows: ["5h", "7d"],
    async renew(credential, context, force = false) {
        const oauth = requireOAuth(credential, LABEL);
        if (!force && oauth.expiresAt - context.now() > CHATGPT_REFRESH_MARGIN_MS) return oauth;
        return chatgptRefresh(oauth, context.fetch, context.now);
    },
    async fetchQuota(credential, context) {
        const oauth = requireOAuth(credential, LABEL);
        const accountId = oauth.accountId ?? chatgptAccountId(oauth.access);
        if (!accountId) {
            const at = context.now();
            return { provider: "chatgpt", label: LABEL, windows: [], fetchedAt: at, attemptedAt: at, unavailable: "token has no ChatGPT account id; log in again", failure: { kind: "auth" } };
        }
        const result = await requestJson(context.fetch, CHATGPT_USAGE_URL, {
            headers: { Authorization: `Bearer ${oauth.access}`, Accept: "application/json", "chatgpt-account-id": accountId, ...CHATGPT_CLIENT_HEADERS },
        }, context.now);
        const body = record(result.body);
        if (result.status !== 200 || !body) return failedQuota("chatgpt", LABEL, result, context.now());
        // Live shape (2026-11): rate_limit.{primary,secondary}_window {used_percent, reset_at};
        // older: rate_limits.{primary,secondary} {percent, resets_at}. Accept both.
        const rateLimit = record(body.rate_limit) ?? {}, rateLimits = record(body.rate_limits) ?? {};
        const now = context.now(), windows: QuotaWindow[] = [];
        for (const [entry, id] of [[rateLimit.primary_window ?? rateLimits.primary, "5h"], [rateLimit.secondary_window ?? rateLimits.secondary, "7d"]] as const) {
            const window = record(entry);
            const usedPct = num(window?.used_percent) ?? num(window?.percent) ?? num(window?.utilization);
            if (usedPct === undefined) continue;
            const reported = epochSeconds(window?.reset_at ?? window?.resets_at);
            const idle = usedPct === 0;
            // An idle window's reset is a rolling forecast, not an instant to schedule on.
            windows.push({ id, label: id, usedPct, idle, ...(idle || reported === undefined ? {} : { resetAt: reported }),
                resetEligible: !idle && reported !== undefined && reported * 1000 > now });
        }
        if (!windows.length) return failedQuota("chatgpt", LABEL, { ...result, status: 200 }, now);
        const credits = body.rate_limit_reset_credits;
        const resets = typeof credits === "number" ? credits : num(record(credits)?.available_count);
        const plan = str(body.plan_type);
        const reachedType = str(body.rate_limit_reached_type);
        const status = rateLimit.limit_reached === true || rateLimit.allowed === false ? `limit reached${reachedType ? ` (${reachedType})` : ""}` : "ok";
        return observedQuota({ provider: "chatgpt", label: LABEL, windows, fetchedAt: now, status,
            ...(plan ? { plan } : {}), ...(resets === undefined ? {} : { resets }) }, "chatgpt:wham-usage");
    },
};
