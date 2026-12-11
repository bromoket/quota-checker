export type Fetch = typeof fetch;

export interface JsonResult {
    status: number;
    body: unknown;
    retryAfterMs?: number;
    requestId?: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** `Retry-After` as delay-seconds or an HTTP date; undefined when absent or unparseable. */
export function retryAfterMs(value: string | null | undefined, nowMs: number): number | undefined {
    if (value === null || value === undefined) return undefined;
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const ms = Number(trimmed) * 1000;
        return Number.isSafeInteger(ms) ? ms : undefined;
    }
    const date = Date.parse(trimmed);
    return Number.isFinite(date) ? Math.max(0, date - nowMs) : undefined;
}

export async function requestJson(fetchImpl: Fetch, url: string, init: RequestInit = {}, now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<JsonResult> {
    const response = await fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body: unknown;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }
    const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id");
    const retry = retryAfterMs(response.headers.get("retry-after"), now());
    return {
        status: response.status, body,
        ...(retry === undefined ? {} : { retryAfterMs: retry }),
        ...(requestId && /^[\w-]{1,160}$/.test(requestId) ? { requestId } : {}),
    };
}

export function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function num(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function str(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Unix seconds from seconds, milliseconds or an ISO string. */
export function epochSeconds(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value >= 1e12 ? Math.round(value / 1000) : value;
    if (typeof value === "string" && value) {
        const parsed = Date.parse(value);
        return Number.isFinite(parsed) ? Math.round(parsed / 1000) : undefined;
    }
    return undefined;
}

export function percent(used: number | undefined, cap: number | undefined): number | undefined {
    if (used === undefined || cap === undefined || cap <= 0) return undefined;
    return Math.max(0, Math.min(1000, (used / cap) * 100));
}

/** Payload claims of a JWT, without verification (routing/identity hints only). */
export function jwtClaims(token: string): Record<string, unknown> | undefined {
    try { return record(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))); }
    catch { return undefined; }
}
