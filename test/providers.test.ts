import { expect, test } from "bun:test";
import { chatgptProvider } from "../src/providers/chatgpt.ts";
import { claudeProvider } from "../src/providers/claude.ts";
import { commandcodeProvider } from "../src/providers/commandcode.ts";
import type { AccountKeyCredential, OAuthCredential } from "../src/types.ts";
import { jwt, NOW, scriptedFetch } from "./helpers.ts";

const now = () => NOW;
const oauth = (extra: Partial<OAuthCredential> = {}): OAuthCredential => ({ type: "oauth", access: "ACCESS", refresh: "R", expiresAt: NOW + 3_600_000, obtainedAt: NOW - 1000, ...extra });
const key: AccountKeyCredential = { type: "account-key", key: "KEY", obtainedAt: NOW };

test("Claude usage: the official request, 5h/7d windows, model-scoped weekly limits, client headers", async () => {
    const { calls, fetchImpl } = scriptedFetch(() => Response.json({
        five_hour: { utilization: 52, resets_at: "2027-01-15T08:00:00Z" },
        seven_day: { utilization: 0, resets_at: null },
        seven_day_opus: null,
        limits: [
            { kind: "weekly_scoped", percent: 20, resets_at: "2027-01-20T00:00:00Z", scope: { model: { display_name: "Fable" } } },
            { kind: "something_else", percent: 99 },
        ],
        cedar_ember: null,
    }));
    const quota = await claudeProvider.fetchQuota(oauth(), { fetch: fetchImpl, now });
    expect(calls[0]).toMatchObject({ url: "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
        headers: { authorization: "Bearer ACCESS", "anthropic-beta": "oauth-2025-04-20", "user-agent": "claude-cli/2.1.311 (external, cli)" } });
    expect(quota.windows.map(w => [w.id, w.label, w.usedPct, w.resetAt, w.idle])).toEqual([
        ["5h", "5h", 52, Date.parse("2027-01-15T08:00:00Z") / 1000, undefined],
        ["7d", "7d", 0, undefined, true],
        ["7d-model-fable", "7d Fable", 20, Date.parse("2027-01-20T00:00:00Z") / 1000, undefined],
    ]);
    expect(quota).toMatchObject({ provider: "claude", status: "ok", observedAt: NOW, source: "claude:oauth-usage" });
    expect(quota.resets).toBeUndefined();                       // no grant block: unknown, not zero
    expect(quota.windows.every(w => w.observedAt === NOW)).toBe(true);
});

test("Claude reset grants (cedar_ember): counted, kinds as Claude Code decides, expired and ineligible excluded", async () => {
    const future = Math.floor(NOW / 1000) + 86_400, past = Math.floor(NOW / 1000) - 60;
    const body = (cedar_ember: unknown) => Response.json({ five_hour: { utilization: 10, resets_at: future }, seven_day: { utilization: 5, resets_at: future }, cedar_ember });
    const grants = { eligible: true, grants: [
        { id: "g1", resets_left: 1, ends_at: future, clears: ["five_hour"], type: "session", usable_now: true },
        { id: "g2", resets_left: 2, ends_at: future, clears: ["seven_day"], usable_now: false },
        { id: "g3", resets_left: 1, ends_at: future, clears: ["seven_day_overage_included"], gives_back_weekly: true, usable_now: true, paused: true },
        { id: "g4", resets_left: 1, ends_at: past, clears: ["five_hour"] },
        { id: "g5", resets_left: 0, ends_at: future, clears: ["seven_day"] },
    ] };
    const quota = await claudeProvider.fetchQuota(oauth(), { fetch: scriptedFetch(() => body(grants)).fetchImpl, now });
    expect(quota.resets).toBe(4);
    expect(quota.resetGrants).toEqual([
        { kind: "session", count: 1, clears: ["five_hour"], usableNow: true, expiresAt: future },
        { kind: "weekly", count: 2, clears: ["seven_day"], usableNow: false, expiresAt: future },
        { kind: "fable", count: 1, clears: ["seven_day_overage_included"], usableNow: false, expiresAt: future, paused: true },
    ]);
    const ineligible = await claudeProvider.fetchQuota(oauth(), { fetch: scriptedFetch(() => body({ eligible: false, ineligible_reason: "surface", grants: [] })).fetchImpl, now });
    expect(ineligible).toMatchObject({ resets: 0, resetGrants: [] });
});

test("Claude usage: 429 with Retry-After and 401 become typed failures; unknown payload is invalid", async () => {
    const throttled = scriptedFetch(() => new Response("{}", { status: 429, headers: { "retry-after": "120" } }));
    expect(await claudeProvider.fetchQuota(oauth(), { fetch: throttled.fetchImpl, now })).toMatchObject({ windows: [], failure: { kind: "throttled", status: 429 }, retryAfterMs: 120_000 });
    const denied = scriptedFetch(() => new Response("{}", { status: 401 }));
    expect((await claudeProvider.fetchQuota(oauth(), { fetch: denied.fetchImpl, now })).failure?.kind).toBe("auth");
    const odd = scriptedFetch(() => Response.json({ something: "else" }));
    expect((await claudeProvider.fetchQuota(oauth(), { fetch: odd.fetchImpl, now })).failure?.kind).toBe("invalid-payload");
});

test("OAuth renewal only near expiry, or when forced", async () => {
    const { calls, fetchImpl } = scriptedFetch(() => Response.json({ access_token: "NEW", refresh_token: "R2", expires_in: 28800 }));
    const fresh = oauth();
    expect(await claudeProvider.renew(fresh, { fetch: fetchImpl, now })).toBe(fresh);
    expect(calls).toHaveLength(0);
    expect(((await claudeProvider.renew(oauth({ expiresAt: NOW + 60_000 }), { fetch: fetchImpl, now })) as OAuthCredential).access).toBe("NEW");
    expect(((await claudeProvider.renew(fresh, { fetch: fetchImpl, now }, true)) as OAuthCredential).refresh).toBe("R2");
    expect(calls).toHaveLength(2);
});

test("ChatGPT usage: current shape, account header, reset credits, plan, limit state", async () => {
    const access = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
    const reset = Math.floor(NOW / 1000) + 3600;
    const { calls, fetchImpl } = scriptedFetch(() => Response.json({
        plan_type: "plus",
        rate_limit: { limit_reached: true, primary_window: { used_percent: 100, reset_at: reset }, secondary_window: { used_percent: 0, reset_at: reset + 99 } },
        rate_limit_reached_type: "primary",
        rate_limit_reset_credits: { available_count: 2 },
    }));
    const quota = await chatgptProvider.fetchQuota(oauth({ access }), { fetch: fetchImpl, now });
    expect(calls[0]).toMatchObject({ url: "https://chatgpt.com/backend-api/wham/usage", headers: { "chatgpt-account-id": "acct-1", originator: "codex_cli_rs" } });
    expect(quota.windows.map(w => [w.id, w.usedPct, w.resetAt, w.idle, w.resetEligible])).toEqual([["5h", 100, reset, false, true], ["7d", 0, undefined, true, false]]);
    expect(quota).toMatchObject({ plan: "plus", resets: 2, status: "limit reached (primary)" });
});

test("ChatGPT usage: legacy shape accepted; missing account id is an auth problem without a request", async () => {
    const legacy = scriptedFetch(() => Response.json({ rate_limits: { primary: { percent: 40, resets_at: Math.floor(NOW / 1000) + 60 }, secondary: { percent: 7 } } }));
    expect((await chatgptProvider.fetchQuota(oauth({ accountId: "a" }), { fetch: legacy.fetchImpl, now })).windows.map(w => w.usedPct)).toEqual([40, 7]);
    const none = scriptedFetch(() => Response.json({}));
    const quota = await chatgptProvider.fetchQuota(oauth({ access: jwt({}) }), { fetch: none.fetchImpl, now });
    expect(quota.failure?.kind).toBe("auth");
    expect(none.calls).toHaveLength(0);
});

test("Command Code credits: 5h/7d windows and monthly allowance with billing-period reset", async () => {
    const periodEnd = "2027-02-01T00:00:00Z";
    const { calls, fetchImpl } = scriptedFetch(call => {
        if (call.url.endsWith("/alpha/billing/credits")) return Response.json({ credits: { monthlyCredits: 44.2 }, windowLimits: { fiveHour: { used: 7, cap: 14, resetAt: "2027-01-15T10:00:00Z" }, weekly: { used: 0, cap: 35, exceeded: false } } });
        if (call.url.endsWith("/alpha/usage/summary")) return Response.json({ totalMonthlyCredits: 25.8 });
        return Response.json({ data: { currentPeriodEnd: periodEnd } });
    });
    const quota = await commandcodeProvider.fetchQuota(key, { fetch: fetchImpl, now });
    expect(calls.map(c => new URL(c.url).pathname)).toEqual(["/alpha/billing/credits", "/alpha/usage/summary", "/alpha/billing/subscriptions"]);
    expect(calls.every(c => c.headers.authorization === "Bearer KEY")).toBe(true);
    expect(quota.windows.map(w => [w.id, Math.round(w.usedPct * 10) / 10, w.used, w.cap])).toEqual([["5h", 50, 7, 14], ["7d", 0, 0, 35], ["1mo", 36.9, 25.8, 70]]);
    expect(quota.windows[2]!.resetAt).toBe(Date.parse(periodEnd) / 1000);
    expect(quota.status).toBe("ok");
});

test("Command Code: a 429 on a secondary endpoint is surfaced, not hidden; the key never refreshes", async () => {
    const { fetchImpl } = scriptedFetch(call => call.url.endsWith("/credits")
        ? Response.json({ credits: { monthlyCredits: 1 }, windowLimits: { fiveHour: { used: 1, cap: 2 } } })
        : new Response("", { status: 429, headers: { "retry-after": "30" } }));
    expect(await commandcodeProvider.fetchQuota(key, { fetch: fetchImpl, now })).toMatchObject({ failure: { kind: "throttled" }, retryAfterMs: 30_000 });
    expect(await commandcodeProvider.renew(key, { fetch: fetchImpl, now })).toBe(key);
});
