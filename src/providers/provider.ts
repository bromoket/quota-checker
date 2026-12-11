import type { Fetch, JsonResult } from "../http.ts";
import type { Credential, OAuthCredential, ProviderId, Quota } from "../types.ts";

export interface ProviderContext { fetch: Fetch; now: () => number }

export interface Provider {
    id: ProviderId;
    label: string;
    /** Healthy polling cadence for this provider's usage endpoint (default 5 min). */
    intervalMs?: number;
    /** Window ids a client may report from response headers (`POST /v1/observe`). */
    observableWindows?: readonly string[];
    /** Return a credential usable now. OAuth providers refresh near expiry (or when forced). */
    renew(credential: Credential, context: ProviderContext, force?: boolean): Promise<Credential>;
    /** One quota read. HTTP failures come back as a Quota with `failure`; only transport errors throw. */
    fetchQuota(credential: Credential, context: ProviderContext): Promise<Quota>;
}

export function failedQuota(provider: ProviderId, label: string, result: JsonResult, at: number): Quota {
    const kind = result.status === 401 || result.status === 403 ? "auth"
        : result.status === 429 ? "throttled" : result.status === 200 ? "invalid-payload" : "unavailable";
    return {
        provider, label, windows: [], fetchedAt: at, attemptedAt: at,
        unavailable: result.status === 200 ? "unrecognised provider payload" : `HTTP ${result.status}`,
        failure: { kind, status: result.status, ...(result.requestId ? { requestId: result.requestId } : {}) },
        ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
    };
}

/** Stamp a successful read: every window carries its own observation time and source. */
export function observedQuota(quota: Quota, source: string): Quota {
    return { ...quota, source, observedAt: quota.fetchedAt, attemptedAt: quota.fetchedAt,
        windows: quota.windows.map(window => ({ ...window, observedAt: quota.fetchedAt, source })) };
}

export function requireOAuth(credential: Credential, provider: string): OAuthCredential {
    if (credential.type !== "oauth") throw new Error(`${provider} needs an OAuth credential; log in again`);
    return credential;
}
