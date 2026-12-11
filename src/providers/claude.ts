// Claude plan usage: GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1 — the exact
// request Claude Code makes for /usage and its reset offers. One response carries the 5h/7d windows,
// model-scoped weekly limits (Fable, …) and the limit-reset grant inventory (`cedar_ember`). The endpoint
// throttles hard (429 after a few reads), so callers poll sparsely.
import { epochSeconds, num, record, requestJson, str } from "../http.ts";
import { CLAUDE_REFRESH_MARGIN_MS, claudeRefresh } from "../oauth/claude.ts";
import type { QuotaWindow, ResetGrant } from "../types.ts";
import { failedQuota, observedQuota, requireOAuth, type Provider } from "./provider.ts";

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1";
const LABEL = "Claude";
/**
 * Client identification. The endpoint is gated to Claude Code's client, and reset grants are only
 * returned to a recognised Claude Code surface (otherwise `eligible: false, ineligible_reason: "surface"`).
 * Version as sent by Claude Code 2.1.311 (captured 2026-11-18).
 */
export const CLAUDE_CLIENT_HEADERS = { "User-Agent": "claude-cli/2.1.311 (external, cli)", "x-app": "cli" } as const;

/** Model-scoped weekly limits (`limits[]`, kind `weekly_scoped`), e.g. Fable; legacy `seven_day_<model>` keys are null now. */
function scopedWeekly(limits: unknown): QuotaWindow[] {
    if (!Array.isArray(limits)) return [];
    const windows: QuotaWindow[] = [];
    for (const entry of limits) {
        const limit = record(entry);
        if (str(limit?.kind) !== "weekly_scoped") continue;
        const name = str(record(record(limit?.scope)?.model)?.display_name);
        const usedPct = num(limit?.percent) ?? num(limit?.utilization);
        if (!name || usedPct === undefined) continue;
        const resetAt = epochSeconds(limit?.resets_at);
        windows.push({ id: `7d-model-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, label: `7d ${name}`, usedPct,
            ...(resetAt === undefined ? { idle: usedPct === 0 } : { resetAt }) });
    }
    return windows;
}

/** What a grant refills, decided as Claude Code decides it: Fable if it gives back weekly Fable use, then its type, then the windows it clears. */
function grantKind(grant: Record<string, unknown>, clears: string[]): ResetGrant["kind"] {
    if (grant.gives_back_weekly === true) return "fable";
    const type = str(grant.type);
    if (type === "session" || type === "weekly" || type === "full") return type;
    const session = clears.includes("five_hour"), other = clears.some(window => window !== "five_hour");
    return session && !other ? "session" : other && !session ? "weekly" : "full";
}

/** Saved limit resets (`cedar_ember`): grants that are eligible, have a reset left and have not expired. */
export function parseResetGrants(block: unknown, nowMs: number): ResetGrant[] | undefined {
    const ember = record(block);
    if (!ember) return undefined;
    if (ember.eligible !== true) return [];
    const grants: ResetGrant[] = [];
    for (const entry of Array.isArray(ember.grants) ? ember.grants : []) {
        const grant = record(entry);
        const left = num(grant?.resets_left);
        if (!grant || left === undefined || left < 1) continue;
        const expiresAt = epochSeconds(grant.ends_at);
        if (expiresAt !== undefined && expiresAt * 1000 <= nowMs) continue;
        const clears = Array.isArray(grant.clears) ? grant.clears.filter((value): value is string => typeof value === "string") : [];
        grants.push({ kind: grantKind(grant, clears), count: Math.floor(left), clears, usableNow: grant.usable_now === true && grant.paused !== true,
            ...(expiresAt === undefined ? {} : { expiresAt }), ...(grant.paused === true ? { paused: true } : {}) });
    }
    return grants;
}

export const claudeProvider: Provider = {
    id: "claude",
    label: LABEL,
    // The usage endpoint throttles hard; live data comes from observed response headers in between.
    intervalMs: 15 * 60_000,
    observableWindows: ["5h", "7d"],
    async renew(credential, context, force = false) {
        const oauth = requireOAuth(credential, LABEL);
        if (!force && oauth.expiresAt - context.now() > CLAUDE_REFRESH_MARGIN_MS) return oauth;
        return claudeRefresh(oauth, context.fetch, context.now);
    },
    async fetchQuota(credential, context) {
        const oauth = requireOAuth(credential, LABEL);
        const result = await requestJson(context.fetch, CLAUDE_USAGE_URL, {
            headers: { Authorization: `Bearer ${oauth.access}`, Accept: "application/json", "anthropic-beta": "oauth-2025-04-20", ...CLAUDE_CLIENT_HEADERS },
        }, context.now);
        const body = record(result.body);
        if (result.status !== 200 || !body) return failedQuota("claude", LABEL, result, context.now());
        const windows: QuotaWindow[] = [];
        for (const [key, id] of [["five_hour", "5h"], ["seven_day", "7d"]] as const) {
            const entry = record(body[key]);
            const usedPct = num(entry?.utilization);
            if (usedPct === undefined) continue;
            // An unused window reports `resets_at: null` until it starts counting: idle, not an error.
            const resetAt = epochSeconds(entry?.resets_at);
            windows.push({ id, label: id, usedPct, ...(resetAt === undefined ? { idle: usedPct === 0 } : { resetAt }) });
        }
        if (!windows.length) return failedQuota("claude", LABEL, { ...result, status: 200 }, context.now());
        windows.push(...scopedWeekly(body.limits));
        const main = windows.filter(window => window.id === "5h" || window.id === "7d");
        const status = main.some(window => window.usedPct >= 100) ? "limit reached" : main.every(window => window.usedPct === 0) ? "idle" : "ok";
        const grants = parseResetGrants(body.cedar_ember, context.now());
        const resets = grants?.reduce((sum, grant) => sum + grant.count, 0);
        return observedQuota({ provider: "claude", label: LABEL, windows, fetchedAt: context.now(), status,
            ...(grants === undefined ? {} : { resets: resets!, resetGrants: grants }) }, "claude:oauth-usage");
    },
};
