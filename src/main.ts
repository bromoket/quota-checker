// Service entry: `bun src/main.ts`. Environment (all optional):
//   QUOTA_CHECKER_STATE      state/credential directory (default ~/.local/state/quota-checker)
//   QUOTA_CHECKER_PORT       default 8795
//   QUOTA_CHECKER_BIND       default: this node's Tailscale IPv4
//   QUOTA_CHECKER_ALLOWED_LOGINS  comma list; default: this node's own tailnet login
//   QUOTA_CHECKER_INTERVAL_<CLAUDE|CHATGPT|COMMANDCODE>_SECONDS  override a provider's cadence
//     (defaults: Claude 900 — its usage endpoint throttles hard; ChatGPT 60 — the Codex client's own; Command Code 300)
import { homedir } from "node:os";
import { join } from "node:path";
import { createChecker, type Log } from "./checker.ts";
import { PROVIDERS } from "./providers/index.ts";
import { createHandler, createTailnetAuthorizer, tailscaleLocalApi } from "./server.ts";
import { createAgentRouterMonitor, type AgentRouterKeyStats } from "./accounts/agentrouter.ts";
import { createTelemetry, type TelemetryData } from "./telemetry.ts";
import { agentRouterKeys, createFileHistoryStore, createFileStore, jsonFile } from "./store.ts";

const env = process.env;
const log: Log = (level, event, fields) => console.log(JSON.stringify({ at: new Date().toISOString(), level, event, ...(fields ? { fields } : {}) }));
const stateDir = env.QUOTA_CHECKER_STATE ?? join(homedir(), ".local/state/quota-checker");
const port = Number(env.QUOTA_CHECKER_PORT ?? 8795);
const intervals = Object.fromEntries(PROVIDERS.flatMap(provider => {
    const value = env[`QUOTA_CHECKER_INTERVAL_${provider.id.toUpperCase()}_SECONDS`];
    return value === undefined ? [] : [[provider.id, Math.max(30, Number(value)) * 1000]];
}));

const tailscale = tailscaleLocalApi(env.QUOTA_CHECKER_TAILSCALE_SOCKET);
const self = await tailscale.status();
const bind = env.QUOTA_CHECKER_BIND ?? self.addresses.find(address => address.includes("."));
const allowedLogins = (env.QUOTA_CHECKER_ALLOWED_LOGINS ?? self.login ?? "").split(",").map(value => value.trim()).filter(Boolean);
if (!bind || !allowedLogins.length) throw new Error("cannot determine the Tailscale bind address or the allowed tailnet login");

const checker = createChecker({ store: createFileStore(stateDir), history: createFileHistoryStore(stateDir), providers: PROVIDERS, log, intervals });
const agentrouterState = jsonFile<Record<string, AgentRouterKeyStats>>(join(stateDir, "state", "agentrouter.json"));
const agentrouter = createAgentRouterMonitor({ keys: agentRouterKeys(stateDir), log, load: () => agentrouterState.read(), save: value => agentrouterState.write(value) });
const telemetry = createTelemetry({ store: jsonFile<TelemetryData>(join(stateDir, "state", "telemetry.json")) as { read(): TelemetryData; write(value: TelemetryData): void }, log });
const handle = createHandler(checker, createTailnetAuthorizer({ allowedLogins, whoisLogin: address => tailscale.whoisLogin(address) }), log,
    { accounts: () => agentrouter.snapshot(), telemetry });
const server = Bun.serve({ hostname: bind, port, fetch: (request, srv) => handle(request, srv.requestIP(request)?.address ?? "") });
log("info", "service.started", { bind, port, intervals: Object.fromEntries(PROVIDERS.map(provider => [provider.id, intervals[provider.id] ?? provider.intervalMs])) });

// Ticks are cheap: only due providers make requests; blocked/not-logged-in ones only re-read their file.
let ticking: Promise<void> | undefined;
const tick = () => {
    ticking ??= Promise.all([checker.tick(), agentrouter.tick()]).then(() => telemetry.flush())
        .catch(error => log("error", "tick.failed", { error: String(error) })).finally(() => { ticking = undefined; });
};
tick();
const timer = setInterval(tick, 15_000);

async function stop(signal: string) {
    log("info", "service.stopping", { signal });
    clearInterval(timer);
    server.stop();
    await ticking; // never cut off a refresh between rotation and persistence
    telemetry.flush();
    process.exit(0);
}
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
