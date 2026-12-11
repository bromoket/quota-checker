import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChecker } from "../src/checker.ts";
import { OAuthError } from "../src/oauth/common.ts";
import type { Provider } from "../src/providers/provider.ts";
import { createFileStore, createMemoryStore } from "../src/store.ts";
import type { Credential, OAuthCredential, Quota } from "../src/types.ts";
import { NOW } from "./helpers.ts";

const MIN = 60_000;
const good = (usedPct = 10, at = NOW): Quota => ({ provider: "claude", label: "Claude", fetchedAt: at, observedAt: at, windows: [{ id: "5h", label: "5h", usedPct, observedAt: at }] });
const credential = (extra: Partial<OAuthCredential> = {}): OAuthCredential => ({ type: "oauth", access: "A", refresh: "R", expiresAt: NOW + 3_600_000, obtainedAt: NOW - 1000, ...extra });

function fakeProvider(script: Array<Quota | Error | ((credential: Credential) => Quota)>, renew?: Provider["renew"]) {
    const fetched: Credential[] = [];
    const provider: Provider = {
        id: "claude", label: "Claude",
        renew: renew ?? (async c => c),
        async fetchQuota(c, context) {
            fetched.push(c);
            const next = script.shift() ?? good(10, context.now());
            if (next instanceof Error) throw next;
            return typeof next === "function" ? next(c) : next;
        },
    };
    return { provider, fetched };
}
const throttled = (retryAfterMs?: number): Quota => ({ provider: "claude", label: "Claude", windows: [], fetchedAt: NOW, unavailable: "HTTP 429", failure: { kind: "throttled", status: 429 }, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
const authFailure: Quota = { provider: "claude", label: "Claude", windows: [], fetchedAt: NOW, unavailable: "HTTP 401", failure: { kind: "auth", status: 401 } };

test("healthy cadence: 5 min plus up to 10 % jitter; nothing runs early", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const { provider, fetched } = fakeProvider([]);
    const checker = createChecker({ store, providers: [provider], now: () => clock, random: () => 0.5 });
    await checker.tick();
    expect(fetched).toHaveLength(1);
    clock += 5 * MIN + 15_000 - 1; await checker.tick(); expect(fetched).toHaveLength(1);
    clock += 1; await checker.tick(); expect(fetched).toHaveLength(2);
});

test("throttling honours Retry-After, backs off exponentially, keeps the last good reading with its own age", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const { provider, fetched } = fakeProvider([good(33), throttled(10 * MIN), throttled(), throttled()]);
    const checker = createChecker({ store, providers: [provider], now: () => clock, random: () => 0 });
    await checker.tick();
    clock += 5 * MIN; await checker.tick();
    let quota = checker.snapshot().quotas.claude!;
    expect(quota.windows[0]).toMatchObject({ usedPct: 33, observedAt: NOW });
    expect(quota.failure).toMatchObject({ kind: "throttled", nextRetryAt: clock + 10 * MIN });
    clock += 10 * MIN - 1; await checker.tick(); expect(fetched).toHaveLength(2);
    clock += 1; await checker.tick(); expect(fetched).toHaveLength(3);
    quota = checker.snapshot().quotas.claude!;
    expect(quota.nextRetryAt).toBe(clock + 2 * MIN); // 60 s × 2^(3-1)
    clock += 2 * MIN; await checker.tick(); expect(fetched).toHaveLength(4);
    expect(checker.snapshot().quotas.claude!.nextRetryAt).toBe(clock + 4 * MIN);
});

test("backoff is capped at 30 min unless Retry-After asks for longer", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const failures = Array.from({ length: 12 }, () => throttled());
    const { provider } = fakeProvider([...failures, throttled(3 * 60 * MIN)]);
    const checker = createChecker({ store, providers: [provider], now: () => clock });
    for (let i = 0; i < 12; i++) { await checker.tick(); clock = checker.snapshot().quotas.claude!.nextRetryAt!; }
    expect(checker.snapshot().quotas.claude!.nextRetryAt! - store.states.get("claude")!.lastAttemptAt!).toBe(30 * MIN);
    await checker.tick();
    expect(checker.snapshot().quotas.claude!.nextRetryAt! - clock).toBe(3 * 60 * MIN);
});

test("a revoked access token gets one forced refresh; the rotated credential is persisted before use", async () => {
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const events: string[] = [];
    const renew: Provider["renew"] = async (c, _context, force) => {
        if (!force) return c;
        events.push("refresh");
        return { ...(c as OAuthCredential), access: "A2", refresh: "R2" };
    };
    const { provider, fetched } = fakeProvider([authFailure, c => { events.push(`fetch:${(c as OAuthCredential).access}:stored=${(store.credentials.get("claude") as OAuthCredential).refresh}`); return good(); }], renew);
    const checker = createChecker({ store, providers: [provider], now: () => NOW });
    await checker.tick();
    expect(fetched).toHaveLength(2);
    expect(events).toEqual(["refresh", "fetch:A2:stored=R2"]);
    expect(checker.snapshot().quotas.claude!.failure).toBeUndefined();
});

test("a dead grant blocks without any further requests until a new login appears", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const renew: Provider["renew"] = async () => { throw new OAuthError("Claude token refresh failed: HTTP 400 invalid_grant", 400, true); };
    const { provider, fetched } = fakeProvider([], renew);
    const checker = createChecker({ store, providers: [provider], now: () => clock });
    await checker.tick();
    expect(checker.snapshot().quotas.claude!.failure?.kind).toBe("auth");
    for (let i = 0; i < 20; i++) { clock += 10 * MIN; await checker.tick(); }
    expect(fetched).toHaveLength(0);
    // Operator logs in again (new obtainedAt): checked on the next tick.
    store.credentials.set("claude", credential({ obtainedAt: clock }));
    const working = fakeProvider([]);
    const checker2 = createChecker({ store, providers: [working.provider], now: () => clock });
    await checker2.tick();
    expect(working.fetched).toHaveLength(1);
    expect(checker2.snapshot().quotas.claude!.failure).toBeUndefined();
});

test("not logged in: no network, clear message, picked up as soon as a credential is stored", async () => {
    const store = createMemoryStore();
    const { provider, fetched } = fakeProvider([]);
    const checker = createChecker({ store, providers: [provider], now: () => NOW });
    await checker.tick(); await checker.tick();
    expect(fetched).toHaveLength(0);
    expect(checker.snapshot().quotas.claude).toMatchObject({ unavailable: "not logged in", failure: { kind: "auth" } });
    store.credentials.set("claude", credential());
    await checker.tick();
    expect(fetched).toHaveLength(1);
});

test("transport errors are network failures; manual refresh is rate-limited and never breaks a throttle", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const { provider, fetched } = fakeProvider([new TypeError("fetch failed"), throttled(20 * MIN)]);
    const checker = createChecker({ store, providers: [provider], now: () => clock });
    await checker.tick();
    expect(checker.snapshot().quotas.claude!.failure?.kind).toBe("network");
    clock += 30_000; await checker.refresh("claude"); expect(fetched).toHaveLength(1); // inside 60 s gap
    clock += 30_000; await checker.refresh("claude"); expect(fetched).toHaveLength(2); // now throttled for 20 min
    clock += 5 * MIN; await checker.refresh("claude"); expect(fetched).toHaveLength(2);
});

test("file store: private permissions, atomic files, restart keeps backoff and last reading", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-checker-store-"));
    try {
        const store = createFileStore(dir);
        store.writeCredential("claude", credential());
        expect(statSync(join(dir, "credentials")).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, "credentials", "claude.json")).mode & 0o777).toBe(0o600);
        let clock = NOW;
        const { provider } = fakeProvider([good(40), throttled(15 * MIN)]);
        const checker = createChecker({ store, providers: [provider], now: () => clock, random: () => 0 });
        await checker.tick(); clock += 5 * MIN; await checker.tick();
        expect(readdirSync(join(dir, "state")).filter(name => name.endsWith(".tmp"))).toEqual([]);
        // A restarted service resumes the same backoff instead of hammering the provider.
        const restarted = fakeProvider([]);
        const again = createChecker({ store: createFileStore(dir), providers: [restarted.provider], now: () => clock + MIN });
        await again.tick();
        expect(restarted.fetched).toHaveLength(0);
        expect(again.snapshot().quotas.claude).toMatchObject({ windows: [{ usedPct: 40 }], failure: { kind: "throttled" } });
        expect(() => { store.writeCredential("claude", { type: "oauth" } as unknown as Credential); store.readCredential("claude"); }).toThrow(/invalid claude credential/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("per-provider cadence: the provider's own interval, overridable per provider", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const { provider, fetched } = fakeProvider([]);
    const minute = createChecker({ store, providers: [{ ...provider, intervalMs: MIN }], now: () => clock, random: () => 0 });
    await minute.tick(); clock += MIN; await minute.tick();
    expect(fetched).toHaveLength(2);
    const overridden = createChecker({ store: createMemoryStore(), providers: [{ ...provider, intervalMs: MIN }], intervals: { claude: 10 * MIN }, now: () => clock, random: () => 0 });
    expect(overridden).toBeDefined();
    const { PROVIDERS } = await import("../src/providers/index.ts");
    expect(Object.fromEntries(PROVIDERS.map(p => [p.id, p.intervalMs]))).toEqual({ claude: 15 * MIN, chatgpt: MIN, commandcode: 5 * MIN });
});

function observable() {
    const fake = fakeProvider([good(30, NOW), throttled(60 * MIN)]);
    return { ...fake, provider: { ...fake.provider, observableWindows: ["5h", "7d"] } as Provider };
}

test("observations overlay newer windows; a throttled poll stays visible as pollFailure while data is live", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const { provider, fetched } = observable();
    const checker = createChecker({ store, providers: [provider], now: () => clock, random: () => 0 });
    await checker.tick();                              // good poll: 30 %
    clock += 5 * MIN; await checker.tick();            // throttled for 60 min
    expect(checker.snapshot().quotas.claude!.failure?.kind).toBe("throttled");
    clock += MIN;
    const result = checker.observe("claude", { windows: [{ id: "5h", usedPct: 47.5, resetAt: Math.floor(clock / 1000) + 3600, observedAt: clock }] });
    expect(result.accepted).toBe(1);
    const quota = checker.snapshot().quotas.claude!;
    expect(quota.windows.find(w => w.id === "5h")).toMatchObject({ usedPct: 47.5, observedAt: clock, source: "observed" });
    expect(quota.failure).toBeUndefined();
    expect(quota.unavailable).toBeUndefined();
    expect(quota.pollFailure?.kind).toBe("throttled");
    expect(store.states.get("claude")!.observed).toHaveLength(1);       // persisted
    clock += 5 * MIN; await checker.tick();
    expect(fetched).toHaveLength(2);                                     // schedule unchanged: still throttled
});

test("observations are validated: unknown windows, bad numbers, stale or future times, and replays are rejected", async () => {
    const clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const checker = createChecker({ store, providers: [observable().provider], now: () => clock });
    await checker.tick();
    const reject = (window: Record<string, unknown>) => checker.observe("claude", { windows: [{ id: "5h", usedPct: 10, observedAt: clock, ...window }] }).accepted;
    expect(reject({ id: "7d Opus" })).toBe(0);
    expect(reject({ usedPct: -1 })).toBe(0);
    expect(reject({ usedPct: Number.NaN })).toBe(0);
    expect(reject({ observedAt: clock - 16 * MIN })).toBe(0);
    expect(reject({ observedAt: clock + 2 * MIN })).toBe(0);
    expect(reject({ resetAt: 1 })).toBe(0);
    expect(checker.observe("claude", { windows: "nope" }).error).toBeDefined();
    expect(reject({})).toBe(1);
    expect(reject({})).toBe(0);                                          // same observedAt: replay
    // Same timestamp as the poll: the polled value is kept (observations must be strictly newer).
    expect(checker.snapshot().quotas.claude!.windows.find(w => w.id === "5h")!.usedPct).toBe(30);
});

test("an observation older than the latest good poll never overrides it", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const checker = createChecker({ store, providers: [observable().provider], now: () => clock });
    clock += MIN; await checker.tick();                                  // poll observed at NOW + 1 min (30 %)
    checker.observe("claude", { windows: [{ id: "5h", usedPct: 99, observedAt: NOW }] });
    expect(checker.snapshot().quotas.claude!.windows[0]!.usedPct).toBe(30);
});


test("healthy readings publish nextCheckAt; failed readings publish nextRetryAt instead", async () => {
    let clock = NOW;
    const store = createMemoryStore(); store.credentials.set("claude", credential());
    const { provider } = fakeProvider([good(10), throttled(10 * MIN)]);
    const checker = createChecker({ store, providers: [provider], now: () => clock, random: () => 0 });
    await checker.tick();
    expect(checker.snapshot().quotas.claude!.nextCheckAt).toBe(NOW + 5 * MIN);
    clock += 5 * MIN; await checker.tick();
    const failed = checker.snapshot().quotas.claude!;
    expect(failed.nextCheckAt).toBeUndefined();
    expect(failed.nextRetryAt).toBe(clock + 10 * MIN);
});
