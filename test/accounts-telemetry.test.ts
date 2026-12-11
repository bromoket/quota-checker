import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRouterMonitor, startOfDay, summarizeLog } from "../src/accounts/agentrouter.ts";
import { createChecker } from "../src/checker.ts";
import { createHandler } from "../src/server.ts";
import { agentRouterKeys, createMemoryStore, jsonFile } from "../src/store.ts";
import { createTelemetry, validEvent } from "../src/telemetry.ts";
import { NOW, scriptedFetch } from "./helpers.ts";

const TZ = "Europe/Budapest";
const at = (ms: number) => Math.floor(ms / 1000);
const entry = (agoMs: number, extra: Record<string, unknown> = {}) => ({ created_at: at(NOW - agoMs), type: 2, model_name: "gpt-6.1-sol", quota: 500_000,
    content: "模型倍率 4.00", other: JSON.stringify({ frt: 6000 }), token_name: "cc", user_id: 296059, group: "default", ...extra });

test("startOfDay: local midnight in the given zone", () => {
    const winter = Date.parse("2026-11-18T22:30:00Z");                  // 23:30 in Budapest (UTC+1)
    expect(new Date(startOfDay(winter, TZ)).toISOString()).toBe("2026-11-17T23:00:00.000Z");
    const afterMidnight = Date.parse("2026-11-18T23:30:00Z");           // 00:30 on the 19th
    expect(new Date(startOfDay(afterMidnight, TZ)).toISOString()).toBe("2026-11-18T23:00:00.000Z");
});

test("summarizeLog: spend, timeouts, errors, median first-response time, model mix, last hour", () => {
    const logs = [
        entry(10 * 60_000),                                                                     // $1, 6 s
        entry(20 * 60_000, { other: JSON.stringify({ frt: 9000 }) }),                           // $1, 9 s
        entry(30 * 60_000, { quota: 0, content: "模型倍率 4.00（可能是上游超时）" }),            // timeout, $0
        entry(2 * 3_600_000, { type: 5, quota: 0, model_name: "claude-opus-5", content: "error" }),
        entry(3 * 3_600_000, { model_name: "claude-opus-5", quota: 1_000_000 }),               // $2
        entry(30 * 3_600_000, { quota: 9_000_000 }),                                            // older than 24 h
        { created_at: at(NOW - 60_000), type: 1, quota: 99_000_000 },                           // top-up: ignored
    ];
    const summary = summarizeLog(logs, NOW, TZ);
    expect(summary.last24h).toMatchObject({ requests: 5, usd: 4, errors: 1, timeouts: 1, firstTokenMs: 6000 });
    expect(summary.last24h.models).toEqual([{ model: "gpt-6.1-sol", requests: 3, usd: 2 }, { model: "claude-opus-5", requests: 2, usd: 2 }]);
    expect(summary.lastHour).toMatchObject({ requests: 3, usd: 2, errors: 0, timeouts: 1, firstTokenMs: 7500 });
    expect(summary).toMatchObject({ tokenName: "cc", userId: 296059, group: "default", lastRequestAt: at(NOW - 600_000) * 1000 });
    expect(summary.todayUsd).toBeGreaterThanOrEqual(2);                                       // depends on NOW's local hour
});

test("monitor: billing every 2 min, log every 20 min; today's spend stays live from billing deltas", async () => {
    let clock = Date.parse("2026-11-18T12:00:00Z"), cents = 10_000, logReads = 0, billingReads = 0;
    const { fetchImpl, calls } = scriptedFetch(call => {
        if (call.url.includes("/billing/usage")) { billingReads++; return Response.json({ object: "list", total_usage: cents }); }
        logReads++;
        return Response.json({ success: true, data: [{ created_at: at(clock - 60_000), type: 2, model_name: "m", quota: 1_500_000, content: "", other: "{}", token_name: "cc" }] });
    });
    const saved: unknown[] = [];
    const monitor = createAgentRouterMonitor({ keys: () => [{ name: "primary", key: "sk-test" }], fetch: fetchImpl, now: () => clock, timeZone: TZ, save: value => { saved.push(value); } });
    await monitor.tick();
    expect(monitor.snapshot()[0]).toMatchObject({ name: "primary", totalUsd: 100, todayUsd: 3, last24h: { requests: 1, usd: 3 } });
    expect(calls.every(call => !call.url.includes("sk-test") || call.url.includes("/api/log/token?key=sk-test"))).toBe(true);
    cents += 250;                                                       // $2.50 spent since the log read
    clock += 2 * 60_000; await monitor.tick();
    expect(monitor.snapshot()[0]!.todayUsd).toBe(5.5);
    expect(logReads).toBe(1);
    clock += 60_000; await monitor.tick();
    expect(billingReads).toBe(2);                                       // not due yet
    clock += 20 * 60_000; await monitor.tick();
    expect(logReads).toBe(2);                                           // log re-anchors today
    expect(monitor.snapshot()[0]!.todayUsd).toBe(3);
    expect(saved.length).toBeGreaterThan(0);
    expect(JSON.stringify(monitor.snapshot())).not.toContain("billingBaseline");
});

test("monitor: failures are reported per key and do not stop other keys", async () => {
    const { fetchImpl } = scriptedFetch(call => call.headers.authorization === "Bearer bad"
        ? new Response("{}", { status: 401 })
        : call.url.includes("/billing/") ? Response.json({ total_usage: 100 }) : Response.json({ success: false, message: "无权进行此操作" }));
    const monitor = createAgentRouterMonitor({ keys: () => [{ name: "bad", key: "bad" }, { name: "good", key: "good-key" }], fetch: fetchImpl, now: () => NOW });
    await monitor.tick();
    const [bad, good] = monitor.snapshot();
    expect(bad).toMatchObject({ name: "bad", failure: { kind: "auth", status: 401 } });
    expect(good).toMatchObject({ name: "good", totalUsd: 1, failure: { kind: "invalid-payload", message: expect.stringContaining("无权") } });
});

test("key file: private, validated, names constrained", () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-ar-keys-"));
    try {
        const file = jsonFile<unknown>(join(dir, "credentials", "agentrouter.json"));
        file.write({ version: 1, keys: [{ name: "primary", key: "sk-1234567890" }, { name: "bad name!", key: "sk-1234567890" }, { name: "short", key: "x" }] }); // gitleaks:allow
        expect(statSync(join(dir, "credentials", "agentrouter.json")).mode & 0o777).toBe(0o600);
        expect(agentRouterKeys(dir)()).toEqual([{ name: "primary", key: "sk-1234567890" }]); // gitleaks:allow
        expect(agentRouterKeys(join(dir, "missing"))()).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("telemetry: strict validation, hourly aggregation, aborts not counted as errors, 7-day retention", () => {
    let clock = NOW;
    const written: unknown[] = [];
    const telemetry = createTelemetry({ now: () => clock, store: { read: () => ({}), write: value => { written.push(structuredClone(value)); } } });
    const ok = { provider: "openai-codex", model: "gpt-6.1-sol", at: NOW - 1000, outcome: "ok", inputTokens: 100, outputTokens: 20, costUsd: 0.01, durationMs: 4000 };
    expect(validEvent({ ...ok, provider: "bad provider!" }, NOW)).toBeUndefined();
    expect(validEvent({ ...ok, at: NOW + 3_600_000 }, NOW)).toBeUndefined();
    expect(validEvent({ ...ok, errorKind: "boom" }, NOW)).toBeUndefined();
    const result = telemetry.ingest({ events: [ok, { ...ok, outcome: "error", errorKind: "server", durationMs: 2000 }, { ...ok, outcome: "aborted" },
        { ...ok, provider: "agentrouter", outcome: "error", errorKind: "rate-limit" }, { garbage: true }] });
    expect(result).toEqual({ accepted: 4, rejected: 1 });
    expect(telemetry.ingest({ events: [] }).error).toBeDefined();
    const summary = telemetry.summary(24);
    expect(summary["openai-codex"]).toMatchObject({ requests: 3, errors: 1, errorRate: 0.333, byKind: { server: 1, aborted: 1 }, inputTokens: 300, costUsd: 0.03,
        avgDurationMs: 3333, recent: { requests: 3, errors: 1 }, models: [{ model: "gpt-6.1-sol", requests: 3, errors: 1, costUsd: 0.03 }] });
    expect(summary.agentrouter).toMatchObject({ requests: 1, errors: 1, byKind: { "rate-limit": 1 } });
    telemetry.flush(); telemetry.flush();
    expect(written).toHaveLength(1);                                    // only when dirty
    clock += 8 * 24 * 3_600_000;
    telemetry.ingest({ events: [{ ...ok, at: clock }] });
    expect(telemetry.summary(168)["openai-codex"]!.requests).toBe(1);   // old hours pruned
});

test("routes: /v1/accounts and /v1/telemetry (POST ingest, GET summary)", async () => {
    const telemetry = createTelemetry({ now: () => Date.now() });
    const checker = createChecker({ store: createMemoryStore(), providers: [], now: () => NOW });
    const handle = createHandler(checker, async () => true, () => {}, { accounts: () => [{ name: "primary", totalUsd: 1 }], telemetry });
    const accounts = await (await handle(new Request("http://q/v1/accounts"), "100.64.0.1")).json();
    expect(accounts).toMatchObject({ version: 1, agentrouter: [{ name: "primary", totalUsd: 1 }] });
    const event = { provider: "claude-bridge", model: "claude-fable-5-2", at: Date.now(), outcome: "ok" };
    const posted = await handle(new Request("http://q/v1/telemetry", { method: "POST", body: JSON.stringify({ events: [event] }) }), "100.64.0.1");
    expect(await posted.json()).toEqual({ accepted: 1, rejected: 0 });
    const summary = await (await handle(new Request("http://q/v1/telemetry?hours=24"), "100.64.0.1")).json();
    expect(summary.providers["claude-bridge"].requests).toBe(1);
    expect((await handle(new Request("http://q/v1/telemetry?hours=999"), "100.64.0.1")).status).toBe(400);
    expect((await handle(new Request("http://q/v1/telemetry", { method: "POST", body: "{" }), "100.64.0.1")).status).toBe(400);
    expect((await handle(new Request("http://q/v1/telemetry", { method: "POST", body: JSON.stringify({ events: [] }) }), "100.64.0.1")).status).toBe(422);
    const bare = createHandler(checker, async () => true);
    expect((await bare(new Request("http://q/v1/accounts"), "100.64.0.1")).status).toBe(404);
});

test("monitor: account balance via access token every 2 min; WAF page and rejected tokens reported, never invented", async () => {
    let clock = Date.parse("2026-12-04T12:00:00Z"), mode: "ok" | "waf" | "denied" = "ok", accountReads = 0;
    const seen: Array<Record<string, string>> = [];
    const { fetchImpl } = scriptedFetch(call => {
        if (call.url.endsWith("/api/user/self")) {
            accountReads++; seen.push(call.headers);
            if (mode === "waf") return new Response("<html>Access Verification</html>", { headers: { "content-type": "text/html" } });
            if (mode === "denied") return Response.json({ success: false, message: "无权进行此操作，access token 无效" });
            return Response.json({ success: true, data: { id: 296059, quota: 83_725_000, used_quota: 1_253_985_000, request_count: 4242, group: "default" } });
        }
        if (call.url.includes("/billing/usage")) return Response.json({ total_usage: 100 });
        return Response.json({ success: true, data: [] });
    });
    const keys = [{ name: "primary", key: "sk-test", accessToken: "acc-token-123", accountUserId: 296059 }, { name: "secondary", key: "sk-two" }];
    const monitor = createAgentRouterMonitor({ keys: () => keys, fetch: fetchImpl, now: () => clock, timeZone: TZ });
    await monitor.tick();
    const [primary, secondary] = monitor.snapshot();
    expect(primary!.account).toMatchObject({ balanceUsd: 167.45, usedUsd: 2507.97, requests: 4242, group: "default" });
    expect(secondary!.account).toBeUndefined();                          // no token: no account read
    expect(accountReads).toBe(1);
    expect(seen[0]).toMatchObject({ authorization: "acc-token-123", "new-api-user": "296059" });
    clock += 60_000; await monitor.tick(); expect(accountReads).toBe(1); // not due
    clock += 60_000; mode = "waf"; await monitor.tick();
    expect(monitor.snapshot()[0]!.accountFailure).toMatchObject({ kind: "waf" });
    expect(monitor.snapshot()[0]!.account?.balanceUsd).toBe(167.45);    // last good kept with its own timestamp
    clock += 15_000; await monitor.tick(); expect(accountReads).toBe(2); // failures wait the full interval too
    clock += 2 * 60_000; mode = "denied"; await monitor.tick();
    expect(monitor.snapshot()[0]!.accountFailure).toMatchObject({ kind: "auth" });
    clock += 2 * 60_000; mode = "ok"; await monitor.tick();
    expect(monitor.snapshot()[0]!.accountFailure).toBeUndefined();
});
