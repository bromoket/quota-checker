import type { Checker, Log } from "./checker.ts";
import { record, str } from "./http.ts";
import type { Telemetry } from "./telemetry.ts";
import { isProviderId } from "./types.ts";

export type Authorize = (peer: string) => Promise<boolean>;

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** HTTP surface. Every route, including health, requires an authorized peer. */
export interface HandlerExtras {
    /** AgentRouter per-key spend/usage/health (`GET /v1/accounts`). */
    accounts?: () => unknown;
    /** Provider telemetry from every harness (`POST`/`GET /v1/telemetry`). */
    telemetry?: Telemetry;
}

export function createHandler(checker: Checker, authorize: Authorize, log: Log = () => {}, extras: HandlerExtras = {}) {
    return async (request: Request, peer: string): Promise<Response> => {
        if (!(await authorize(peer).catch(() => false))) {
            log("warn", "http.forbidden", { peer });
            return json({ error: "forbidden" }, 403);
        }
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/healthz") return json({ ok: true, generatedAt: checker.snapshot().generatedAt });
        if (request.method === "GET" && url.pathname === "/v1/quota") return json(checker.snapshot());
        if (request.method === "GET" && url.pathname === "/v1/accounts" && extras.accounts) {
            return json({ version: 1, generatedAt: Date.now(), agentrouter: extras.accounts() });
        }
        if (url.pathname === "/v1/telemetry" && extras.telemetry) {
            if (request.method === "GET") {
                const hours = Number(url.searchParams.get("hours") ?? 24);
                if (!Number.isInteger(hours) || hours < 1 || hours > 168) return json({ error: "hours must be an integer from 1 to 168" }, 400);
                return json({ version: 1, generatedAt: Date.now(), hours, providers: extras.telemetry.summary(hours) });
            }
            if (request.method === "POST") {
                const text = await request.text();
                if (text.length > 131_072) return json({ error: "body too large" }, 413);
                let body: unknown;
                try { body = JSON.parse(text); } catch { return json({ error: "invalid json" }, 400); }
                const result = extras.telemetry.ingest(body);
                return json(result, result.error ? 422 : 200);
            }
        }
        if (request.method === "GET" && url.pathname === "/v1/history") {
            const points = Number(url.searchParams.get("points") ?? 24);
            if (!Number.isInteger(points) || points < 4 || points > 96) return json({ error: "points must be an integer from 4 to 96" }, 400);
            return json({ version: 1, generatedAt: Date.now(), history: checker.history(points) });
        }
        const refresh = /^\/v1\/refresh\/([a-z]+)$/.exec(url.pathname)?.[1];
        if (request.method === "POST" && refresh && isProviderId(refresh)) return json({ quota: await checker.refresh(refresh) ?? null });
        const observe = /^\/v1\/observe\/([a-z]+)$/.exec(url.pathname)?.[1];
        if (request.method === "POST" && observe && isProviderId(observe)) {
            const text = await request.text();
            if (text.length > 16_384) return json({ error: "body too large" }, 413);
            let body: unknown;
            try { body = JSON.parse(text); } catch { return json({ error: "invalid json" }, 400); }
            const result = checker.observe(observe, body);
            return json(result, result.error ? 422 : 200);
        }
        return json({ error: "not found" }, 404);
    };
}

/** Tailscale LocalAPI over its Unix socket: no CLI subprocess. */
export interface Tailscale {
    status(): Promise<{ addresses: string[]; login?: string }>;
    whoisLogin(address: string): Promise<string | undefined>;
}

export function tailscaleLocalApi(socket = "/var/run/tailscale/tailscaled.sock", fetchImpl: typeof fetch = fetch): Tailscale {
    const get = async (path: string) => {
        const response = await fetchImpl(`http://local-tailscaled.sock${path}`, { unix: socket, signal: AbortSignal.timeout(5000) } as RequestInit);
        if (!response.ok) throw new Error(`tailscale LocalAPI ${path.split("?")[0]}: HTTP ${response.status}`);
        return response.json() as Promise<unknown>;
    };
    return {
        async status() {
            const body = record(await get("/localapi/v0/status"));
            const self = record(body?.Self);
            const addresses = Array.isArray(self?.TailscaleIPs) ? self.TailscaleIPs.filter((ip): ip is string => typeof ip === "string") : [];
            const login = str(record(record(body?.User)?.[String(self?.UserID)])?.LoginName);
            return { addresses, ...(login ? { login } : {}) };
        },
        async whoisLogin(address) {
            return str(record(record(await get(`/localapi/v0/whois?addr=${encodeURIComponent(address)}`))?.UserProfile)?.LoginName);
        },
    };
}

const TAILNET_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/;
const TAILNET_V6 = /^fd7a:115c:a1e0:/i;

/** Admits tailnet peers whose node belongs to an allowed login; decisions are cached briefly. */
export function createTailnetAuthorizer(options: { allowedLogins: readonly string[]; whoisLogin: (address: string) => Promise<string | undefined>; now?: () => number; ttlMs?: number }): Authorize {
    const now = options.now ?? Date.now, ttl = options.ttlMs ?? 300_000;
    const allowed = new Set(options.allowedLogins.map(login => login.toLowerCase()));
    const cache = new Map<string, { ok: boolean; at: number }>();
    return async peer => {
        const address = peer.replace(/^::ffff:/, "");
        if (!TAILNET_V4.test(address) && !TAILNET_V6.test(address)) return false;
        const hit = cache.get(address);
        if (hit && now() - hit.at < ttl) return hit.ok;
        const login = (await options.whoisLogin(address).catch(() => undefined))?.toLowerCase();
        const ok = login !== undefined && allowed.has(login);
        cache.set(address, { ok, at: now() });
        return ok;
    };
}
