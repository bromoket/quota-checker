// Public JSON contract (snapshot version 1). Times: `resetAt` in Unix seconds, everything else in
// Unix milliseconds. Field names match what Pi's quota-guard already renders.

export const PROVIDER_IDS = ["claude", "chatgpt", "commandcode"] as const;
// TODO(antigravity): add "antigravity" with its Google OAuth login and quota endpoint.
export type ProviderId = (typeof PROVIDER_IDS)[number];

export function isProviderId(value: string): value is ProviderId {
    return (PROVIDER_IDS as readonly string[]).includes(value);
}

export type FailureKind = "auth" | "throttled" | "network" | "invalid-payload" | "unavailable";

export interface QuotaWindow {
    id: string;
    label: string;
    /** Percentage of the cap (0–100+), never a fraction. */
    usedPct: number;
    resetAt?: number;
    /** When THIS window was last actually observed. */
    observedAt?: number;
    source?: string;
    idle?: boolean;
    /** False when a reset instant is only a forecast that must not drive scheduling. */
    resetEligible?: boolean;
    used?: number;
    cap?: number;
    unit?: string;
    /** Recent burn rate in percentage points per hour (from the checker's history). */
    ratePerHour?: number;
    /** When the window reaches 100 % at that rate, if before its reset (Unix ms). */
    fullAt?: number;
}

export interface QuotaFailure {
    kind: FailureKind;
    status?: number;
    requestId?: string;
    nextRetryAt?: number;
}

export interface Quota {
    provider: ProviderId;
    label: string;
    /** Last good windows; on a failed check they keep their own `observedAt`, so age stays honest. */
    windows: QuotaWindow[];
    status?: string;
    plan?: string;
    /** Reset credits the provider still allows. */
    resets?: number;
    /** What those credits reset, when the provider says (Claude `cedar_ember`). */
    resetGrants?: ResetGrant[];
    fetchedAt: number;
    observedAt?: number;
    attemptedAt?: number;
    nextRetryAt?: number;
    retryAfterMs?: number;
    unavailable?: string;
    failure?: QuotaFailure;
    /** Healthy readings: when the checker plans its next read (Unix ms). */
    nextCheckAt?: number;
    /** The last poll failed, but newer observed windows keep the reading live. */
    pollFailure?: QuotaFailure;
    source?: string;
}

export interface ResetGrant {
    /** session = 5h; weekly = 7d; fable = gives back the week's Fable use; full = several windows. */
    kind: "session" | "weekly" | "fable" | "full";
    count: number;
    /** Unix seconds. */
    expiresAt?: number;
    /** Provider window ids it clears (e.g. five_hour, seven_day, seven_day_overage_included). */
    clears: string[];
    usableNow: boolean;
    paused?: boolean;
}

export interface Snapshot {
    version: 1;
    generatedAt: number;
    quotas: Partial<Record<ProviderId, Quota>>;
}

export interface OAuthCredential {
    type: "oauth";
    access: string;
    refresh: string;
    /** Access-token expiry, Unix ms. */
    expiresAt: number;
    obtainedAt: number;
    accountId?: string;
    email?: string;
    scopes?: string[];
}

/** Command Code's account sign-in issues a named, non-expiring key bound to the account. */
export interface AccountKeyCredential {
    type: "account-key";
    key: string;
    obtainedAt: number;
    userId?: string;
    userName?: string;
    keyName?: string;
}

export type Credential = OAuthCredential | AccountKeyCredential;
