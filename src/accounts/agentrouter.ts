// AgentRouter (agentrouter.org, a new-api hub): spend, request volume, failures and latency per API key.
// Only key-level endpoints are used (the account endpoints need a dashboard access token and sit behind a
// WAF challenge): GET /v1/dashboard/billing/usage (lifetime spend, tiny) and GET /api/log/token?key= (the
// key's full request log, several MB, no paging). Probed 2026-11-18; see docs/agentrouter-usage-20261118.md.
import { num, record, requestJson, str, type Fetch } from "../http.ts";

export const AGENTROUTER_BASE = "https://agentrouter.org";
/** new-api quota units per US dollar. Verified: sum(log quota) / 500000 === billing total_usage / 100. */
export const QUOTA_PER_USD = 500_000;
const USER_AGENT = "quota-checker/1.0 (+https://github.com/bromoket/quota-checker)";
/** new-api log types. */
const CONSUME = 2, ERROR = 5;
/** new-api marks a zero-cost request that ended on an upstream timeout with this content suffix. */
const TIMEOUT_MARK = "可能是上游超时";

export interface AgentRouterKey {
    name: string; key: string;
    /** Optional new-api *system access token* of the account owning this key (dashboard → personal settings). */
    accessToken?: string; accountUserId?: number;
}

export interface WindowStats {
    requests: number;
    usd: number;
    errors: number;
    timeouts: number;
    /** Median first-response time of completed requests (ms). */
    firstTokenMs?: number;
}

export interface AgentRouterKeyStats {
    name: string;
    tokenName?: string;
    userId?: number;
    /** Lifetime spend of this key (USD), from billing. */
    totalUsd?: number;
    /** Spend since local midnight: log-derived, plus the billing delta since the last log read. */
    todayUsd?: number;
    last24h?: WindowStats & { models: Array<{ model: string; requests: number; usd: number }> };
    lastHour?: WindowStats;
    lastRequestAt?: number;
    group?: string;
    billingAt?: number;
    logAt?: number;
    failure?: { kind: "auth" | "throttled" | "network" | "invalid-payload" | "unavailable"; status?: number; message: string };
    /** Account balance via GET /api/user/self with the access token (only when one is configured). */
    account?: {
        balanceUsd: number; usedUsd: number; requests?: number; group?: string; at: number;
    };
    accountFailure?: { kind: "auth" | "waf" | "throttled" | "network" | "invalid-payload" | "unavailable"; status?: number; message: string };
}

interface LogEntry { created_at: number; type: number; model_name?: string; quota?: number; content?: string; other?: string; token_name?: string; user_id?: number; group?: string }

/** Start of the local day (ms) in `timeZone`. */
export function startOfDay(nowMs: number, timeZone: string): number {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(nowMs).map(part => [part.type, part.value]));
    const localAsUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!);
    const offset = localAsUtc - Math.floor(nowMs / 1000) * 1000;
    return Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!) - offset;
}

function median(values: number[]): number | undefined {
    if (!values.length) return undefined;
    const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function stats(entries: LogEntry[]): WindowStats {
    const completed = entries.filter(entry => entry.type === CONSUME && !String(entry.content ?? "").includes(TIMEOUT_MARK));
    const firstTokens = completed.flatMap(entry => {
        try { const frt = num(record(JSON.parse(entry.other ?? ""))?.frt); return frt !== undefined && frt > 0 ? [frt] : []; } catch { return []; }
    });
    const firstTokenMs = median(firstTokens);
    return {
        requests: entries.length,
        usd: Math.round(entries.reduce((sum, entry) => sum + (entry.quota ?? 0), 0) / QUOTA_PER_USD * 100) / 100,
        errors: entries.filter(entry => entry.type === ERROR).length,
        timeouts: entries.filter(entry => entry.type === CONSUME && String(entry.content ?? "").includes(TIMEOUT_MARK)).length,
        ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
    };
}

/** Summarise a key's request log: today, last 24 h (with model mix), last hour. */
export function summarizeLog(logs: readonly LogEntry[], nowMs: number, timeZone: string) {
    const now = nowMs / 1000, midnight = startOfDay(nowMs, timeZone) / 1000;
    const relevant = logs.filter(entry => entry.type === CONSUME || entry.type === ERROR);
    const day = relevant.filter(entry => entry.created_at >= now - 86_400 && entry.created_at <= now + 60);
    const models = new Map<string, { requests: number; quota: number }>();
    for (const entry of day) {
        const model = entry.model_name || "unknown", current = models.get(model) ?? { requests: 0, quota: 0 };
        models.set(model, { requests: current.requests + 1, quota: current.quota + (entry.quota ?? 0) });
    }
    const latest = relevant.reduce<LogEntry | undefined>((best, entry) => !best || entry.created_at > best.created_at ? entry : best, undefined);
    const todayQuota = relevant.filter(entry => entry.created_at >= midnight).reduce((sum, entry) => sum + (entry.quota ?? 0), 0);
    return {
        todayUsd: Math.round(todayQuota / QUOTA_PER_USD * 100) / 100,
        last24h: { ...stats(day), models: [...models].map(([model, value]) => ({ model, requests: value.requests, usd: Math.round(value.quota / QUOTA_PER_USD * 100) / 100 }))
            .sort((a, b) => b.requests - a.requests) },
        lastHour: stats(relevant.filter(entry => entry.created_at >= now - 3600)),
        ...(latest ? { lastRequestAt: latest.created_at * 1000 } : {}),
        ...(latest?.token_name ? { tokenName: latest.token_name } : {}),
        ...(latest?.user_id ? { userId: latest.user_id } : {}),
        ...(latest?.group ? { group: latest.group } : {}),
    };
}

function failure(status: number, message: string): AgentRouterKeyStats["failure"] {
    const kind = status === 401 || status === 403 ? "auth" : status === 429 ? "throttled" : status === 200 ? "invalid-payload" : status === 0 ? "network" : "unavailable";
    return { kind, ...(status ? { status } : {}), message };
}

export interface AgentRouterMonitorOptions {
    keys: () => AgentRouterKey[];
    fetch?: Fetch;
    now?: () => number;
    timeZone?: string;
    billingIntervalMs?: number;
    /** Account balance cadence (operator: every 1–5 min). */
    accountIntervalMs?: number;
    logIntervalMs?: number;
    load?: () => Record<string, AgentRouterKeyStats> | undefined;
    save?: (stats: Record<string, AgentRouterKeyStats>) => void;
    log?: (level: "debug" | "info" | "warn" | "error", event: string, fields?: Record<string, unknown>) => void;
}

export function createAgentRouterMonitor(options: AgentRouterMonitorOptions) {
    const fetchImpl = options.fetch ?? fetch, now = options.now ?? Date.now, timeZone = options.timeZone ?? "Europe/Budapest";
    const billingEvery = options.billingIntervalMs ?? 2 * 60_000, accountEvery = options.accountIntervalMs ?? 2 * 60_000, logEvery = options.logIntervalMs ?? 20 * 60_000;
    const log = options.log ?? (() => {});
    const state = new Map<string, AgentRouterKeyStats & { billingBaseline?: number }>(Object.entries(options.load?.() ?? {}));
    const headers = (key: string) => ({ Authorization: `Bearer ${key}`, Accept: "application/json", "User-Agent": USER_AGENT });

    async function readBilling({ name, key }: AgentRouterKey, current: AgentRouterKeyStats & { billingBaseline?: number }) {
        const result = await requestJson(fetchImpl, `${AGENTROUTER_BASE}/v1/dashboard/billing/usage`, { headers: headers(key) }, now);
        const cents = num(record(result.body)?.total_usage);
        if (result.status !== 200 || cents === undefined) { current.failure = failure(result.status, `billing usage HTTP ${result.status}`); return; }
        current.totalUsd = Math.round(cents) / 100;
        current.billingAt = now();
        // Live "today": the log's figure plus whatever billing added since that log read.
        if (current.billingBaseline !== undefined && current.todayUsd !== undefined && current.logAt && startOfDay(current.logAt, timeZone) === startOfDay(now(), timeZone)) {
            current.todayUsd = Math.round((current.todayUsd + (cents / 100 - current.billingBaseline)) * 100) / 100;
        }
        current.billingBaseline = cents / 100;
        delete current.failure;
        log("debug", "agentrouter.billing", { key: name, totalUsd: current.totalUsd });
    }

    async function readLog({ name, key }: AgentRouterKey, current: AgentRouterKeyStats & { billingBaseline?: number }) {
        const result = await requestJson(fetchImpl, `${AGENTROUTER_BASE}/api/log/token?key=${encodeURIComponent(key)}`, { headers: { Accept: "application/json", "User-Agent": USER_AGENT } }, now, 120_000);
        const body = record(result.body), data = body?.data;
        if (result.status !== 200 || body?.success === false || !Array.isArray(data)) {
            current.failure = failure(result.status, str(body?.message) ? `request log: ${str(body?.message)!.slice(0, 120)}` : `request log HTTP ${result.status}`);
            return;
        }
        Object.assign(current, summarizeLog(data as LogEntry[], now(), timeZone), { logAt: now() });
        // The billing total at the moment of this log read anchors the live today figure.
        if (current.totalUsd !== undefined) current.billingBaseline = current.totalUsd;
        delete current.failure;
        log("info", "agentrouter.log", { key: name, entries: data.length, requests24h: current.last24h?.requests, timeouts24h: current.last24h?.timeouts });
    }

    /**
     * Account balance: new-api's GET /api/user/self, authenticated by the account's system access token
     * (`Authorization: <token>` + `New-Api-User: <user id>`). Probed 2026-12-04: the endpoint answers JSON
     * to scripts now; it served a WAF challenge page in Sep–Nov, which is reported as kind "waf".
     */
    async function readAccount({ name, accessToken, accountUserId }: AgentRouterKey, current: AgentRouterKeyStats) {
        if (!accessToken || !accountUserId) { delete current.account; delete current.accountFailure; return; }
        const response = await fetchImpl(`${AGENTROUTER_BASE}/api/user/self`, { headers: { Authorization: accessToken, "New-Api-User": String(accountUserId),
            Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(20_000) });
        const type = response.headers.get("content-type") ?? "", text = await response.text();
        if (/html/i.test(type) || text.trimStart().startsWith("<")) {
            current.accountFailure = { kind: "waf", status: response.status, message: "AgentRouter served its access-verification (WAF) page" };
            log("warn", "agentrouter.account-waf", { key: name, status: response.status });
            return;
        }
        let body: Record<string, unknown> | undefined;
        try { body = record(JSON.parse(text)); } catch { body = undefined; }
        const data = record(body?.data), quota = num(data?.quota), used = num(data?.used_quota);
        if (response.status !== 200 || body?.success === false || quota === undefined || used === undefined) {
            const message = str(body?.message)?.slice(0, 120) ?? `HTTP ${response.status}`;
            const kind = response.status === 429 ? "throttled" : body?.success === false || response.status === 401 || response.status === 403 ? "auth" : "invalid-payload";
            current.accountFailure = { kind, status: response.status, message: `account: ${message}` };
            log("warn", "agentrouter.account-failed", { key: name, status: response.status, kind });
            return;
        }
        // new-api keeps a signed quota: a negative balance is real (overdrawn), not an error.
        current.account = {
            balanceUsd: Math.round(quota / QUOTA_PER_USD * 100) / 100,
            usedUsd: Math.round(used / QUOTA_PER_USD * 100) / 100,
            ...(num(data?.request_count) === undefined ? {} : { requests: num(data?.request_count)! }),
            ...(str(data?.group) ? { group: str(data?.group)! } : {}),
            at: now(),
        };
        delete current.accountFailure;
        log("debug", "agentrouter.account", { key: name, balanceUsd: current.account.balanceUsd });
    }

    const accountAttempts = new Map<string, number>();
    let running: Promise<void> | undefined;
    return {
        tick(): Promise<void> {
            running ??= (async () => {
                for (const entry of options.keys()) {
                    const current = state.get(entry.name) ?? { name: entry.name };
                    state.set(entry.name, current);
                    try {
                        const logDue = !current.logAt || now() - current.logAt >= logEvery
                            || startOfDay(current.logAt, timeZone) !== startOfDay(now(), timeZone);
                        // A log read re-anchors today's spend, so it takes a fresh billing total first.
                        if (logDue || !current.billingAt || now() - current.billingAt >= billingEvery) await readBilling(entry, current);
                        if (logDue && !current.failure) await readLog(entry, current);
                        if (!entry.accessToken) { delete current.account; delete current.accountFailure; }
                        else if (now() - (accountAttempts.get(entry.name) ?? 0) >= accountEvery) {
                            // Same cadence for failures: never hammer a WAF or a revoked token.
                            accountAttempts.set(entry.name, now());
                            try { await readAccount(entry, current); }
                            catch (error) { current.accountFailure = { kind: "network", message: error instanceof Error ? error.message : String(error) }; }
                        }
                    } catch (error) {
                        const failed = failure(0, error instanceof Error ? error.message : String(error));
                        current.failure = failed;
                        log("warn", "agentrouter.failed", { key: entry.name, error: failed?.message });
                    }
                }
                for (const name of [...state.keys()]) if (!options.keys().some(entry => entry.name === name)) state.delete(name);
                options.save?.(Object.fromEntries(state));
            })().finally(() => { running = undefined; });
            return running;
        },
        snapshot(): AgentRouterKeyStats[] {
            return [...state.values()].map(({ billingBaseline: _baseline, ...stats }) => stats);
        },
    };
}
