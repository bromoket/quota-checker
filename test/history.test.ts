import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChecker } from "../src/checker.ts";
import { createMemoryHistoryStore, forecast, recordSamples, series, windowSpanSeconds, type WindowHistory } from "../src/history.ts";
import type { Provider } from "../src/providers/provider.ts";
import { createHandler } from "../src/server.ts";
import { createFileHistoryStore, createMemoryStore } from "../src/store.ts";
import type { Quota } from "../src/types.ts";
import { NOW } from "./helpers.ts";

const MIN = 60_000, H = 3_600_000;
const w = (id: string, usedPct: number, resetAt?: number) => ({ id, label: id, usedPct, ...(resetAt === undefined ? {} : { resetAt }) });

test("sampling: every 5 min, sooner (≥ 60 s) only when usage moves ≥ 1 point; never backwards", () => {
    const history: WindowHistory = {};
    expect(recordSamples(history, [w("5h", 10)], NOW)).toBe(true);
    expect(recordSamples(history, [w("5h", 10.4)], NOW + 2 * MIN)).toBe(false);      // small move, too soon
    expect(recordSamples(history, [w("5h", 12)], NOW + 30_000)).toBe(false);         // big move, < 60 s
    expect(recordSamples(history, [w("5h", 12)], NOW + 2 * MIN)).toBe(true);          // big move, ≥ 60 s
    expect(recordSamples(history, [w("5h", 12.04)], NOW + 7 * MIN)).toBe(true);       // 5 min elapsed
    expect(recordSamples(history, [w("5h", 99)], NOW)).toBe(false);                   // older than the last sample
    expect(history["5h"]).toEqual([[NOW / 1000, 10], [NOW / 1000 + 120, 12], [NOW / 1000 + 420, 12]]);
});

test("retention: samples older than 32 days are dropped", () => {
    const history: WindowHistory = { "7d": [[NOW / 1000 - 40 * 86_400, 5], [NOW / 1000 - 31 * 86_400, 6]] };
    recordSamples(history, [w("7d", 7)], NOW);
    expect(history["7d"]!.map(sample => sample[1])).toEqual([6, 7]);
});

test("series: last sample per bucket, carried forward, null before the first sample", () => {
    const start = NOW / 1000 - 3600;                                       // one-hour span, 4 buckets of 15 min
    const samples = [[start + 20 * 60, 10], [start + 25 * 60, 12], [start + 50 * 60, 30]] as const;
    expect(series(samples, 3600, 4, NOW)).toEqual([null, 12, 12, 30]);
    expect(series([[start - 60, 5]], 3600, 4, NOW)).toEqual([5, 5, 5, 5]);  // a sample before the span seeds it
    expect([windowSpanSeconds("5h"), windowSpanSeconds("7d-model-fable"), windowSpanSeconds("1mo"), windowSpanSeconds("x")])
        .toEqual([18000, 604800, 2_592_000, undefined]);
});

test("forecast: recent burn rate, exhaustion only when it beats the reset, resets inside the lookback ignored", () => {
    const at = NOW / 1000;
    // 5h window: lookback 45 min. 40 → 55 % over 30 min = 30 %/h → 100 % in 1.5 h.
    const rising = [[at - 1800, 40], [at - 900, 47], [at, 55]] as const;
    expect(forecast(rising, w("5h", 55, at + 3 * 3600), NOW)).toEqual({ ratePerHour: 30, fullAt: NOW + 1.5 * H });
    expect(forecast(rising, w("5h", 55, at + 3600), NOW)).toEqual({ ratePerHour: 30 });          // resets first
    expect(forecast([[at - 1800, 40], [at, 40]], w("5h", 40, at + 3600), NOW)).toEqual({ ratePerHour: 0 });
    expect(forecast([[at - 300, 40], [at, 45]], w("5h", 45), NOW)).toBeUndefined();               // < 10 min of data
    expect(forecast([[at - 1200, 40], [at, 45]], w("5h", 45), NOW)).toBeUndefined();              // 20 min < 22.5 min
    // A weekly window is not forecast from a short burst: 1 h of +1.6 %/h is not a 2-day exhaustion.
    expect(forecast([[at - 3600, 1.4], [at, 3]], w("7d", 3, at + 4 * 86_400), NOW)).toBeUndefined();
    expect(forecast([[at - 7 * 3600, 2], [at, 9]], w("7d", 9, at + 3 * 86_400), NOW)).toEqual({ ratePerHour: 1 });           // 91 h > 72 h to reset
    // A reset (drop) inside the lookback: only the climb after it counts.
    const afterReset = [[at - 2400, 90], [at - 1800, 2], [at, 12]] as const;
    expect(forecast(afterReset, w("5h", 12, at + 4 * 3600), NOW)?.ratePerHour).toBe(20);
});

const fake = (sequence: number[]): Provider => {
    let index = 0;
    return { id: "claude", label: "Claude", renew: async c => c,
        fetchQuota: async (_c, context) => ({ provider: "claude", label: "Claude", fetchedAt: context.now(), observedAt: context.now(),
            windows: [{ ...w("5h", sequence[Math.min(index++, sequence.length - 1)]!, Math.floor(NOW / 1000) + 5 * 3600), observedAt: context.now() }] }) as Quota };
};

test("checker records polls, publishes ratePerHour/fullAt and serves /v1/history", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", { type: "account-key", key: "k", obtainedAt: NOW });
    const history = createMemoryHistoryStore();
    const checker = createChecker({ store, history, providers: [{ ...fake([10, 20, 30]), intervalMs: 15 * MIN }], now: () => clock, random: () => 0 });
    for (let i = 0; i < 3; i++) { await checker.tick(); clock += 15 * MIN; }
    clock -= 15 * MIN;                                                       // now = last poll (30 min after the first)
    expect(history.data.get("claude")!["5h"]!.map(sample => sample[1])).toEqual([10, 20, 30]);
    const window = checker.snapshot().quotas.claude!.windows[0]!;
    expect(window.ratePerHour).toBe(40);
    expect(window.fullAt).toBe(clock + (70 / 40) * H);
    const handle = createHandler(checker, async () => true);
    const body = await (await handle(new Request("http://q/v1/history?points=6"), "100.64.0.1")).json();
    expect(body.history.claude["5h"]).toEqual({ span: 18000, points: [null, null, null, null, null, 30] }); // 50-min buckets; all three samples fall in the last
    expect((await handle(new Request("http://q/v1/history?points=2"), "100.64.0.1")).status).toBe(400);
});

test("observations from clients feed the history too", () => {
    const store = createMemoryStore(); store.credentials.set("claude", { type: "account-key", key: "k", obtainedAt: NOW });
    const history = createMemoryHistoryStore();
    const checker = createChecker({ store, history, providers: [{ ...fake([5]), observableWindows: ["5h", "7d"] }], now: () => NOW });
    expect(checker.observe("claude", { windows: [{ id: "5h", usedPct: 33, observedAt: NOW }] }).accepted).toBe(1);
    expect(history.data.get("claude")!["5h"]).toEqual([[NOW / 1000, 33]]);
});

test("file history store: private, survives a new checker", () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-history-"));
    try {
        const store = createFileHistoryStore(dir);
        store.write("claude", { "5h": [[1, 2]] });
        expect(statSync(join(dir, "state", "claude.history.json")).mode & 0o777).toBe(0o600);
        expect(createFileHistoryStore(dir).read("claude")).toEqual({ "5h": [[1, 2]] });
        expect(createFileHistoryStore(dir).read("chatgpt")).toEqual({});
    } finally { rmSync(dir, { recursive: true, force: true }); }
});
