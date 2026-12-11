import { expect, test } from "bun:test";
import { createChecker } from "../src/checker.ts";
import type { Provider } from "../src/providers/provider.ts";
import { createHandler, createTailnetAuthorizer, tailscaleLocalApi } from "../src/server.ts";
import { createMemoryStore } from "../src/store.ts";
import { NOW } from "./helpers.ts";

const provider: Provider = {
    id: "claude", label: "Claude",
    renew: async c => c,
    fetchQuota: async (_c, context) => ({ provider: "claude", label: "Claude", fetchedAt: context.now(), windows: [{ id: "5h", label: "5h", usedPct: 12, observedAt: context.now() }] }),
};
function checker() {
    const store = createMemoryStore();
    store.credentials.set("claude", { type: "account-key", key: "k", obtainedAt: NOW });
    return createChecker({ store, providers: [provider], now: () => NOW, manualMinGapMs: 0 });
}

test("routes: snapshot v1, health, manual refresh; unknown routes and providers 404", async () => {
    const c = checker();
    await c.tick();
    const handle = createHandler(c, async () => true);
    const snapshot = await (await handle(new Request("http://q/v1/quota"), "100.64.0.1")).json();
    expect(snapshot).toMatchObject({ version: 1, generatedAt: NOW, quotas: { claude: { windows: [{ usedPct: 12 }] } } });
    expect((await handle(new Request("http://q/healthz"), "100.64.0.1")).status).toBe(200);
    const refreshed = await (await handle(new Request("http://q/v1/refresh/claude", { method: "POST" }), "100.64.0.1")).json();
    expect(refreshed.quota.windows[0].usedPct).toBe(12);
    expect((await handle(new Request("http://q/v1/refresh/openai", { method: "POST" }), "100.64.0.1")).status).toBe(404);
    expect((await handle(new Request("http://q/v1/observe/claude", { method: "POST", body: "{" }), "100.64.0.1")).status).toBe(400);
    expect((await handle(new Request("http://q/v1/observe/claude", { method: "POST", body: "x".repeat(20000) }), "100.64.0.1")).status).toBe(413);
    // This fake provider declares no observable windows.
    expect((await handle(new Request("http://q/v1/observe/claude", { method: "POST", body: JSON.stringify({ windows: [] }) }), "100.64.0.1")).status).toBe(422);
});

test("every route, including health, rejects an unauthorized peer", async () => {
    const handle = createHandler(checker(), async () => false);
    for (const path of ["/healthz", "/v1/quota"]) expect((await handle(new Request(`http://q${path}`), "100.64.0.1")).status).toBe(403);
    const failing = createHandler(checker(), async () => { throw new Error("whois down"); });
    expect((await failing(new Request("http://q/v1/quota"), "100.64.0.1")).status).toBe(403);
});

test("tailnet authorizer: tailnet addresses only, allowed login only, decisions cached", async () => {
    let lookups = 0, clock = NOW;
    const authorize = createTailnetAuthorizer({
        allowedLogins: ["Owner@Example.com"], now: () => clock, ttlMs: 1000,
        whoisLogin: async address => { lookups++; return address === "100.100.10.20" ? "owner@example.com" : "guest@example.com"; },
    });
    for (const address of ["192.168.1.5", "127.0.0.1", "10.0.0.1"]) expect(await authorize(address)).toBe(false);
    expect(lookups).toBe(0);
    expect(await authorize("100.100.10.20")).toBe(true);
    expect(await authorize("::ffff:100.100.10.20")).toBe(true);
    expect(lookups).toBe(1);
    expect(await authorize("100.70.1.2")).toBe(false);
    clock += 1001; expect(await authorize("100.100.10.20")).toBe(true);
    expect(lookups).toBe(3);
    const down = createTailnetAuthorizer({ allowedLogins: ["owner@example.com"], whoisLogin: async () => { throw new Error("down"); } });
    expect(await down("100.100.10.20")).toBe(false);
});

test("Tailscale LocalAPI client: status (own IPs + login) and whois over the Unix socket", async () => {
    const requests: Array<{ url: string; unix: unknown }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit & { unix?: string }) => {
        requests.push({ url: String(input), unix: init?.unix });
        if (String(input).includes("/status")) return Response.json({ Self: { TailscaleIPs: ["100.100.10.10", "fd7a::1"], UserID: 7 }, User: { "7": { LoginName: "owner@example.com" } } });
        return Response.json({ UserProfile: { LoginName: "owner@example.com" } });
    }) as typeof fetch;
    const api = tailscaleLocalApi("/run/ts.sock", fetchImpl);
    expect(await api.status()).toEqual({ addresses: ["100.100.10.10", "fd7a::1"], login: "owner@example.com" });
    expect(await api.whoisLogin("100.100.10.20")).toBe("owner@example.com");
    expect(requests).toEqual([
        { url: "http://local-tailscaled.sock/localapi/v0/status", unix: "/run/ts.sock" },
        { url: "http://local-tailscaled.sock/localapi/v0/whois?addr=100.100.10.20", unix: "/run/ts.sock" },
    ]);
});

test("real HTTP: Bun.serve with the handler and peer address from the socket", async () => {
    const c = checker(); await c.tick();
    const handle = createHandler(c, async peer => peer === "127.0.0.1" || peer === "::ffff:127.0.0.1");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, srv) => handle(request, srv.requestIP(request)?.address ?? "") });
    try {
        const body = await (await fetch(`http://127.0.0.1:${server.port}/v1/quota`)).json();
        expect(body.quotas.claude.windows[0].usedPct).toBe(12);
    } finally { server.stop(true); }
});
