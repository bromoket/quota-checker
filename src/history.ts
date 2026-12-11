// Usage history per provider window, for trend sparklines and burn-rate forecasts.
// Samples: [unixSeconds, usedPct]; at most one every 5 min unless usage moves by ≥ 1 point (then ≥ 60 s).
// Retained 32 days. Stored per provider (`state/<provider>.history.json`), written only when it changes.
import type { ProviderId, QuotaWindow } from "./types.ts";

export type Sample = readonly [number, number];
export type WindowHistory = Record<string, Sample[]>;

export const HISTORY_RETENTION_SECONDS = 32 * 86_400;
const MIN_GAP_SECONDS = 300, MOVE_GAP_SECONDS = 60, MOVE_POINTS = 1;

export interface HistoryStore {
    read(provider: ProviderId): WindowHistory;
    write(provider: ProviderId, history: WindowHistory): void;
}

export function createMemoryHistoryStore(): HistoryStore & { data: Map<ProviderId, WindowHistory> } {
    const data = new Map<ProviderId, WindowHistory>();
    return { data, read: provider => structuredClone(data.get(provider) ?? {}), write: (provider, history) => { data.set(provider, structuredClone(history)); } };
}

/** Appends the windows' current values when due; returns whether anything changed. */
export function recordSamples(history: WindowHistory, windows: readonly QuotaWindow[], atMs: number): boolean {
    const at = Math.floor(atMs / 1000);
    let changed = false;
    for (const window of windows) {
        if (!Number.isFinite(window.usedPct)) continue;
        const value = Math.round(window.usedPct * 10) / 10;
        const samples = history[window.id] ??= [];
        const last = samples.at(-1);
        if (last && at <= last[0]) continue;
        const gap = last ? at - last[0] : Infinity;
        if (gap >= MIN_GAP_SECONDS || (gap >= MOVE_GAP_SECONDS && Math.abs(value - last![1]) >= MOVE_POINTS)) {
            samples.push([at, value]);
            changed = true;
        }
    }
    for (const [id, samples] of Object.entries(history)) {
        const keepFrom = samples.findIndex(sample => sample[0] >= at - HISTORY_RETENTION_SECONDS);
        if (keepFrom > 0) { history[id] = samples.slice(keepFrom); changed = true; }
        else if (keepFrom < 0 && samples.length) { delete history[id]; changed = true; }
    }
    return changed;
}

/** Seconds a window spans: 5 h, 7 d (incl. model-scoped weekly), monthly ≈ 30 d. */
export function windowSpanSeconds(id: string): number | undefined {
    if (id === "5h") return 5 * 3600;
    if (id === "7d" || id.startsWith("7d-")) return 7 * 86_400;
    if (id === "1mo") return 30 * 86_400;
    return undefined;
}

/**
 * Bucketed series over the window's own span ending now: each bucket holds the last sample inside it,
 * carried forward through empty buckets; null before the first sample.
 */
export function series(samples: readonly Sample[], spanSeconds: number, points: number, nowMs: number): Array<number | null> {
    const end = nowMs / 1000, start = end - spanSeconds, width = spanSeconds / points;
    const out: Array<number | null> = [];
    let index = 0, current: number | null = null;
    while (index < samples.length && samples[index]![0] < start) current = samples[index++]![1];
    for (let bucket = 0; bucket < points; bucket++) {
        const bucketEnd = start + (bucket + 1) * width;
        while (index < samples.length && samples[index]![0] <= bucketEnd) current = samples[index++]![1];
        out.push(current);
    }
    return out;
}

export interface Forecast {
    /** Percentage points per hour over the recent lookback (after any reset inside it). */
    ratePerHour: number;
    /** When the window reaches 100 % at that rate, if that comes before its reset (Unix ms). */
    fullAt?: number;
}

/**
 * Recent burn rate and exhaustion time. Lookback: 15 % of the window's span, clamped to 30 min–12 h.
 * A drop of more than 2 points is a reset; only samples after it count. Needs samples covering ≥ half the lookback.
 */
export function forecast(samples: readonly Sample[], window: QuotaWindow, nowMs: number): Forecast | undefined {
    const span = windowSpanSeconds(window.id);
    if (!span || samples.length < 2) return undefined;
    const now = nowMs / 1000, lookback = Math.min(12 * 3600, Math.max(1800, span * 0.15));
    let recent = samples.filter(sample => sample[0] >= now - lookback && sample[0] <= now + 60);
    const lastDrop = recent.findLastIndex((sample, index) => index > 0 && sample[1] < recent[index - 1]![1] - 2);
    if (lastDrop > 0) recent = recent.slice(lastDrop);
    if (recent.length < 2) return undefined;
    const first = recent[0]!, last = recent.at(-1)!;
    const hours = (last[0] - first[0]) / 3600;
    // A pace needs data covering at least half the lookback (5 h: 22.5 min; 7 d / 1 mo: 6 h), so a short
    // burst is not extrapolated over days.
    if (hours * 3600 < Math.max(600, lookback / 2)) return undefined;
    const ratePerHour = Math.round(((last[1] - first[1]) / hours) * 100) / 100;
    if (ratePerHour <= 0.05 || window.usedPct >= 100) return { ratePerHour: Math.max(0, ratePerHour) };
    const fullAt = nowMs + ((100 - window.usedPct) / ratePerHour) * 3_600_000;
    const resetAt = window.resetAt === undefined ? Infinity : window.resetAt * 1000;
    return fullAt < resetAt ? { ratePerHour, fullAt: Math.round(fullAt) } : { ratePerHour };
}
