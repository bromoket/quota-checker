import type { Fetch } from "./http.ts";
import { OAuthError } from "./oauth/common.ts";
import type { Provider, ProviderContext } from "./providers/provider.ts";
import type { ProviderState, Store } from "./store.ts";
import { forecast, recordSamples, series, windowSpanSeconds, type HistoryStore, type WindowHistory } from "./history.ts";
import type { Credential, FailureKind, ProviderId, Quota, QuotaWindow, Snapshot } from "./types.ts";

export type Log = (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;

export interface CheckerOptions {
    store: Store;
    providers: readonly Provider[];
    fetch?: Fetch;
    now?: () => number;
    random?: () => number;
    log?: Log;
    /** Healthy cadence for every provider (tests); otherwise `intervals[id]`, then the provider's own. */
    intervalMs?: number;
    intervals?: Partial<Record<ProviderId, number>>;
    /** Backoff ceiling for failures without a longer Retry-After (default 30 min). */
    maxBackoffMs?: number;
    /** A manual refresh never runs closer than this to the previous attempt (default 60 s). */
    manualMinGapMs?: number;
    /** Usage history for trends and forecasts; without it, none are published. */
    history?: HistoryStore;
}

/** `authBlockedFor` marker for "no credential stored". */
const NO_CREDENTIAL = -1;

export function createChecker(options: CheckerOptions) {
    const now = options.now ?? Date.now, random = options.random ?? Math.random, log: Log = options.log ?? (() => {});
    const intervalFor = (provider: Provider) => options.intervals?.[provider.id] ?? options.intervalMs ?? provider.intervalMs ?? 5 * 60_000;
    const maxBackoff = options.maxBackoffMs ?? 30 * 60_000, manualGap = options.manualMinGapMs ?? 60_000;
    const context: ProviderContext = { fetch: options.fetch ?? fetch, now };
    const providers = new Map(options.providers.map(provider => [provider.id, provider]));
    const states = new Map<ProviderId, ProviderState>();
    const running = new Map<ProviderId, Promise<Quota>>();
    const histories = new Map<ProviderId, WindowHistory>();
    function historyOf(id: ProviderId): WindowHistory {
        let history = histories.get(id);
        if (!history) {
            try { history = options.history?.read(id) ?? {}; } catch (error) { log("warn", "history.unreadable", { provider: id, error: String(error) }); history = {}; }
            histories.set(id, history);
        }
        return history;
    }
    function record(id: ProviderId, windows: readonly QuotaWindow[], atMs: number): void {
        if (!options.history) return;
        const history = historyOf(id);
        if (!recordSamples(history, windows, atMs)) return;
        try { options.history.write(id, history); } catch (error) { log("error", "history.write-failed", { provider: id, error: String(error) }); }
    }
    for (const id of providers.keys()) {
        let state: ProviderState | undefined;
        try { state = options.store.readState(id); } catch (error) { log("warn", "state.unreadable", { provider: id, error: String(error) }); }
        states.set(id, state ?? { version: 1, nextAt: 0, failures: 0 });
    }

    function readCredential(id: ProviderId): { credential?: Credential; error?: string } {
        try { const credential = options.store.readCredential(id); return credential ? { credential } : {}; }
        catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
    }

    function save(id: ProviderId, state: ProviderState): void {
        try { options.store.writeState(id, state); } catch (error) { log("error", "state.write-failed", { provider: id, error: String(error) }); }
    }

    function blank(provider: Provider, kind: FailureKind, message: string, at: number): Quota {
        return { provider: provider.id, label: provider.label, windows: [], fetchedAt: at, attemptedAt: at, unavailable: message, failure: { kind } };
    }

    /** Failures keep showing the last good windows with their own timestamps; nothing is relabelled fresh. */
    function settle(provider: Provider, state: ProviderState, quota: Quota, credential: Credential | undefined): Quota {
        const at = now();
        if (!quota.failure && quota.windows.length) {
            const interval = intervalFor(provider);
            Object.assign(state, { lastGood: quota, last: quota, failures: 0, nextAt: at + interval + Math.floor(interval * 0.1 * random()) });
            delete state.authBlockedFor;
            log("info", "quota.read", { provider: provider.id, windows: quota.windows.length, status: quota.status });
            record(provider.id, quota.windows, at);
        } else {
            const kind = quota.failure?.kind ?? "unavailable";
            state.failures = Math.min(20, state.failures + 1);
            let delay: number;
            if (kind === "auth") {
                // A dead grant cannot recover by retrying; wait for a new login (checked without network).
                state.authBlockedFor = credential?.obtainedAt ?? NO_CREDENTIAL;
                delay = intervalFor(provider);
            } else {
                const base = kind === "throttled" ? 60_000 : 30_000;
                delay = Math.max(quota.retryAfterMs ?? 0, Math.min(maxBackoff, base * 2 ** (state.failures - 1)));
            }
            state.nextAt = at + delay;
            const good = state.lastGood;
            state.last = {
                ...quota,
                windows: good?.windows ?? [],
                ...(good?.observedAt === undefined ? {} : { observedAt: good.observedAt }),
                ...(good?.plan === undefined ? {} : { plan: good.plan }),
                nextRetryAt: state.nextAt,
                failure: { ...quota.failure, kind, nextRetryAt: state.nextAt },
            };
            log(kind === "auth" ? "error" : "warn", "quota.failed", { provider: provider.id, kind, status: quota.failure?.status, message: quota.unavailable, nextRetryAt: state.nextAt });
        }
        save(provider.id, state);
        return state.last!;
    }

    async function check(provider: Provider): Promise<Quota> {
        const state = states.get(provider.id)!, at = now();
        const { credential, error } = readCredential(provider.id);
        if (!credential) {
            state.last = blank(provider, "auth", error ? `credential file unreadable: ${error}` : "not logged in", at);
            state.authBlockedFor = NO_CREDENTIAL;
            state.nextAt = at + intervalFor(provider);
            return state.last;
        }
        state.lastAttemptAt = at;
        try {
            let current = await provider.renew(credential, context);
            if (current !== credential) options.store.writeCredential(provider.id, current); // persist a rotated refresh token first
            let quota = await provider.fetchQuota(current, context);
            if (quota.failure?.kind === "auth" && current.type === "oauth") {
                // An access token can be revoked before expiry: one forced refresh, then give up.
                current = await provider.renew(current, context, true);
                options.store.writeCredential(provider.id, current);
                quota = await provider.fetchQuota(current, context);
            }
            return settle(provider, state, quota, current);
        } catch (failure) {
            const message = failure instanceof Error ? failure.message : String(failure);
            const kind: FailureKind = failure instanceof OAuthError
                ? (failure.reauthenticate ? "auth" : failure.status === 429 ? "throttled" : "unavailable")
                : /needs an? .*(OAuth|sign-in)|log in again/.test(message) ? "auth" : "network";
            return settle(provider, state, { ...blank(provider, kind, message, now()), ...(failure instanceof OAuthError ? { failure: { kind, status: failure.status } } : {}) }, credential);
        }
    }

    function run(provider: Provider): Promise<Quota> {
        const existing = running.get(provider.id);
        if (existing) return existing;
        const work = check(provider).finally(() => running.delete(provider.id));
        running.set(provider.id, work);
        return work;
    }

    /**
     * The published view: polled windows, overlaid per window by newer client observations. Observations
     * newer than a failed poll make the reading live again; the poll failure stays visible as `pollFailure`.
     */
    function published(provider: Provider, state: ProviderState): Quota | undefined {
        // Clients flag data as overdue only after the next planned healthy read has passed.
        const last = state.last && !state.last.failure && state.authBlockedFor === undefined ? { ...state.last, nextCheckAt: state.nextAt } : state.last;
        const base = last, observed = state.observed ?? [];
        if (!observed.length) return base;
        const at = (window: QuotaWindow, owner?: Quota) => window.observedAt ?? owner?.observedAt ?? owner?.fetchedAt ?? 0;
        const windows = new Map((base?.windows ?? []).map(window => [window.id, window]));
        let newest = 0;
        for (const window of observed) {
            const current = windows.get(window.id);
            if (!current || at(window) > at(current, base)) { windows.set(window.id, window); newest = Math.max(newest, at(window)); }
        }
        if (!newest) return base;
        const merged = [...windows.values()];
        const quota: Quota = { ...(base ?? { provider: provider.id, label: provider.label, fetchedAt: newest }), windows: merged,
            observedAt: Math.min(...merged.map(window => at(window, base))), source: "poll+observed" };
        if (base?.failure && newest > (base.attemptedAt ?? base.fetchedAt)) {
            const { failure, unavailable: _unavailable, ...live } = quota;
            return { ...live, pollFailure: failure };
        }
        return quota;
    }

    function due(id: ProviderId, state: ProviderState): boolean {
        if (state.authBlockedFor !== undefined) {
            // Blocked on authentication: only a new/changed login makes the provider due again.
            const marker = readCredential(id).credential?.obtainedAt ?? NO_CREDENTIAL;
            return marker !== state.authBlockedFor;
        }
        return now() >= state.nextAt;
    }

    return {
        /** Run every due provider, one at a time (gentle on shared egress). */
        async tick(): Promise<void> {
            for (const [id, provider] of providers) if (due(id, states.get(id)!)) await run(provider);
        },
        /** Manual refresh: at most one attempt per `manualMinGapMs`, never inside a throttle cooldown. */
        async refresh(id: ProviderId): Promise<Quota | undefined> {
            const provider = providers.get(id), state = states.get(id);
            if (!provider || !state) return undefined;
            const throttled = state.last?.failure?.kind === "throttled" && now() < state.nextAt;
            if (running.has(id) || (!throttled && now() - (state.lastAttemptAt ?? 0) >= manualGap)) return run(provider);
            return state.last;
        },
        snapshot(): Snapshot {
            const quotas: Snapshot["quotas"] = {};
            for (const [id, state] of states) {
                const quota = published(providers.get(id)!, state);
                if (!quota) continue;
                // Forecasts from history: burn rate and, when it comes before the reset, the time to 100 %.
                const history = options.history ? historyOf(id) : undefined;
                quotas[id] = history ? { ...quota, windows: quota.windows.map(window => {
                    const result = history[window.id] ? forecast(history[window.id]!, window, now()) : undefined;
                    return result ? { ...window, ratePerHour: result.ratePerHour, ...(result.fullAt === undefined ? {} : { fullAt: result.fullAt }) } : window;
                }) } : quota;
            }
            return { version: 1, generatedAt: now(), quotas };
        },
        /** Bucketed usage per window over its own span (5 h, 7 d, ~30 d), `points` buckets each. */
        history(points: number): Record<string, Record<string, { span: number; points: Array<number | null> }>> {
            const out: Record<string, Record<string, { span: number; points: Array<number | null> }>> = {};
            for (const id of providers.keys()) {
                if (!options.history) break;
                const windows: Record<string, { span: number; points: Array<number | null> }> = {};
                for (const [windowId, samples] of Object.entries(historyOf(id))) {
                    const span = windowSpanSeconds(windowId);
                    if (span && samples.length) windows[windowId] = { span, points: series(samples, span, points, now()) };
                }
                if (Object.keys(windows).length) out[id] = windows;
            }
            return out;
        },
        /**
         * Accepts windows a client read from the provider's own response headers (e.g. Claude's
         * `anthropic-ratelimit-unified-*`). Validated strictly; never changes the polling schedule.
         */
        observe(id: ProviderId, input: unknown): { accepted: number; quota?: Quota; error?: string } {
            const provider = providers.get(id), state = states.get(id);
            if (!provider || !state || !provider.observableWindows?.length) return { accepted: 0, error: "observations not supported for this provider" };
            const raw = (input as { windows?: unknown })?.windows;
            if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) return { accepted: 0, error: "windows must be a non-empty array" };
            const at = now(), kept = new Map((state.observed ?? []).map(window => [window.id, window]));
            let accepted = 0;
            for (const entry of raw as Array<Record<string, unknown>>) {
                const windowId = entry?.id, usedPct = entry?.usedPct, observedAt = entry?.observedAt, resetAt = entry?.resetAt;
                if (typeof windowId !== "string" || !provider.observableWindows.includes(windowId)) continue;
                if (typeof usedPct !== "number" || !Number.isFinite(usedPct) || usedPct < 0 || usedPct > 1000) continue;
                // Recent and not from the future: an old observation must not overwrite a newer poll.
                if (typeof observedAt !== "number" || !Number.isFinite(observedAt) || observedAt > at + 60_000 || observedAt < at - 15 * 60_000) continue;
                if (resetAt !== undefined && (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt * 1000 < at - 86_400_000 || resetAt * 1000 > at + 40 * 86_400_000)) continue;
                if ((kept.get(windowId)?.observedAt ?? 0) >= observedAt) continue;
                kept.set(windowId, { id: windowId, label: windowId, usedPct, observedAt: Math.min(observedAt, at), source: "observed",
                    ...(typeof resetAt === "number" ? { resetAt } : {}) });
                accepted++;
            }
            if (accepted) {
                state.observed = [...kept.values()]; save(id, state); log("debug", "quota.observed", { provider: id, accepted });
                record(id, state.observed.filter(window => (window.observedAt ?? 0) >= at - 60_000), at);
            }
            const quota = published(provider, state);
            return { accepted, ...(quota ? { quota } : {}) };
        },
    };
}
export type Checker = ReturnType<typeof createChecker>;
