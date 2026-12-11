// Provider telemetry from every harness: one compact event per model response (any provider), aggregated
// into hourly buckets per provider and model, kept 7 days. Lets every harness see shared error rates,
// token use, cost and latency, including providers it does not use itself.

export const TELEMETRY_RETENTION_HOURS = 7 * 24;
const MAX_EVENTS_PER_POST = 200;
export const ERROR_KINDS = ["rate-limit", "server", "network", "auth", "quota", "safety", "aborted", "other"] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

export interface TelemetryEvent {
    provider: string;
    model: string;
    /** Unix ms when the response ended. */
    at: number;
    outcome: "ok" | "error" | "aborted";
    errorKind?: ErrorKind;
    status?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    costUsd?: number;
    durationMs?: number;
    /** Reporting harness/host, for debugging only. */
    client?: string;
}

export interface Bucket {
    requests: number;
    errors: Partial<Record<ErrorKind, number>>;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    costUsd: number;
    durationMs: number;
    durationCount: number;
}

/** hour (Unix s, floored) → "provider\u0000model" → bucket */
export type TelemetryData = Record<string, Record<string, Bucket>>;

export interface TelemetryStore { read(): TelemetryData; write(data: TelemetryData): void }

const empty = (): Bucket => ({ requests: 0, errors: {}, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, durationMs: 0, durationCount: 0 });
const ID = /^[\w.:@/-]{1,80}$/;
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1e9 ? Math.round(value) : 0;

/** Strict validation: anything malformed is dropped, never partially stored. */
export function validEvent(value: unknown, nowMs: number): TelemetryEvent | undefined {
    const event = value as TelemetryEvent | undefined;
    if (!event || typeof event !== "object") return undefined;
    if (typeof event.provider !== "string" || !ID.test(event.provider) || typeof event.model !== "string" || !ID.test(event.model)) return undefined;
    if (typeof event.at !== "number" || !Number.isFinite(event.at) || event.at > nowMs + 120_000 || event.at < nowMs - 6 * 3_600_000) return undefined;
    if (!["ok", "error", "aborted"].includes(event.outcome)) return undefined;
    if (event.errorKind !== undefined && !(ERROR_KINDS as readonly string[]).includes(event.errorKind)) return undefined;
    if (event.costUsd !== undefined && (typeof event.costUsd !== "number" || !Number.isFinite(event.costUsd) || event.costUsd < 0 || event.costUsd > 1000)) return undefined;
    return event;
}

export interface ProviderSummary {
    requests: number;
    errors: number;
    errorRate: number;
    byKind: Partial<Record<ErrorKind, number>>;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    costUsd: number;
    avgDurationMs?: number;
    /** The current and the previous clock hour (60–120 min): hourly buckets cannot represent an exact rolling hour. */
    recent: { requests: number; errors: number };
    models: Array<{ model: string; requests: number; errors: number; costUsd: number }>;
}

export function createTelemetry(options: { store?: TelemetryStore; now?: () => number; log?: (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void } = {}) {
    const now = options.now ?? Date.now, log = options.log ?? (() => {});
    let data: TelemetryData = {};
    try { data = options.store?.read() ?? {}; } catch (error) { log("warn", "telemetry.unreadable", { error: String(error) }); }
    let dirty = false;
    function prune(): void {
        const oldest = Math.floor(now() / 3_600_000) * 3600 - TELEMETRY_RETENTION_HOURS * 3600;
        for (const hour of Object.keys(data)) if (Number(hour) < oldest) { delete data[hour]; dirty = true; }
    }
    return {
        /** Accepts a batch; returns how many events were stored. */
        ingest(input: unknown): { accepted: number; rejected: number; error?: string } {
            const events = (input as { events?: unknown })?.events;
            if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS_PER_POST) return { accepted: 0, rejected: 0, error: `events must be a non-empty array of at most ${MAX_EVENTS_PER_POST}` };
            let accepted = 0;
            for (const raw of events) {
                const event = validEvent(raw, now());
                if (!event) continue;
                const hour = String(Math.floor(event.at / 3_600_000) * 3600), key = `${event.provider}\u0000${event.model}`;
                const bucket = (data[hour] ??= {})[key] ??= empty();
                bucket.requests++;
                if (event.outcome !== "ok") {
                    const kind: ErrorKind = event.outcome === "aborted" ? "aborted" : event.errorKind ?? "other";
                    bucket.errors[kind] = (bucket.errors[kind] ?? 0) + 1;
                }
                bucket.inputTokens += count(event.inputTokens);
                bucket.outputTokens += count(event.outputTokens);
                bucket.cacheReadTokens += count(event.cacheReadTokens);
                bucket.costUsd = Math.round((bucket.costUsd + (event.costUsd ?? 0)) * 1e6) / 1e6;
                if (event.durationMs !== undefined && count(event.durationMs) > 0) { bucket.durationMs += count(event.durationMs); bucket.durationCount++; }
                accepted++;
            }
            if (accepted) { dirty = true; prune(); }
            return { accepted, rejected: events.length - accepted };
        },
        /** Per provider over the last `hours` (1–168). Aborts are counted separately from errors. */
        summary(hours: number): Record<string, ProviderSummary> {
            const from = Math.floor(now() / 3_600_000) * 3600 - (hours - 1) * 3600, recentFrom = Math.floor(now() / 3_600_000) * 3600 - 3600;
            const out: Record<string, ProviderSummary & { durationCount: number; models_: Map<string, { requests: number; errors: number; costUsd: number }> }> = {};
            for (const [hour, entries] of Object.entries(data)) {
                if (Number(hour) < from) continue;
                for (const [key, bucket] of Object.entries(entries)) {
                    const [provider, model] = key.split("\u0000") as [string, string];
                    const summary = out[provider] ??= { requests: 0, errors: 0, errorRate: 0, byKind: {}, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0,
                        recent: { requests: 0, errors: 0 }, models: [], durationCount: 0, models_: new Map() };
                    const failures = Object.entries(bucket.errors).filter(([kind]) => kind !== "aborted").reduce((sum, [, value]) => sum + (value ?? 0), 0);
                    summary.requests += bucket.requests;
                    summary.errors += failures;
                    for (const [kind, value] of Object.entries(bucket.errors)) summary.byKind[kind as ErrorKind] = (summary.byKind[kind as ErrorKind] ?? 0) + (value ?? 0);
                    summary.inputTokens += bucket.inputTokens; summary.outputTokens += bucket.outputTokens; summary.cacheReadTokens += bucket.cacheReadTokens;
                    summary.costUsd = Math.round((summary.costUsd + bucket.costUsd) * 1e4) / 1e4;
                    if (bucket.durationCount) { summary.avgDurationMs = ((summary.avgDurationMs ?? 0) * summary.durationCount + bucket.durationMs) / (summary.durationCount + bucket.durationCount); summary.durationCount += bucket.durationCount; }
                    if (Number(hour) >= recentFrom) { summary.recent.requests += bucket.requests; summary.recent.errors += failures; }
                    const model_ = summary.models_.get(model) ?? { requests: 0, errors: 0, costUsd: 0 };
                    summary.models_.set(model, { requests: model_.requests + bucket.requests, errors: model_.errors + failures, costUsd: Math.round((model_.costUsd + bucket.costUsd) * 1e4) / 1e4 });
                }
            }
            return Object.fromEntries(Object.entries(out).map(([provider, { durationCount: _count, models_, ...summary }]) => [provider, {
                ...summary, errorRate: summary.requests ? Math.round(summary.errors / summary.requests * 1000) / 1000 : 0,
                ...(summary.avgDurationMs === undefined ? {} : { avgDurationMs: Math.round(summary.avgDurationMs) }),
                models: [...models_].map(([model, value]) => ({ model, ...value })).sort((a, b) => b.requests - a.requests),
            }]));
        },
        /** Persist if anything changed (call periodically and on shutdown). */
        flush(): void {
            if (!dirty || !options.store) return;
            prune();
            try { options.store.write(data); dirty = false; } catch (error) { log("error", "telemetry.write-failed", { error: String(error) }); }
        },
    };
}
export type Telemetry = ReturnType<typeof createTelemetry>;
