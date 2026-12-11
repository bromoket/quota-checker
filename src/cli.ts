// Operator CLI: bun src/cli.ts login <claude|chatgpt|commandcode> | logout <provider> | status | check
// Logins are interactive and headless-friendly; the browser may be on any machine.
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createChecker } from "./checker.ts";
import { chatgptCompleteDevice, chatgptStartDevice } from "./oauth/chatgpt.ts";
import { claudeAuthorizeUrl, claudeExchangeCode } from "./oauth/claude.ts";
import { COMMANDCODE_AUTH, commandcodeSignInUrl, commandcodeVerify, parseCommandCodeCallback, startCommandCodeCallbackServer } from "./oauth/commandcode.ts";
import { createPkce, parseAuthorizationInput, randomToken } from "./oauth/common.ts";
import { PROVIDERS } from "./providers/index.ts";
import { createFileStore, jsonFile } from "./store.ts";
import { isProviderId, type Credential, type ProviderId } from "./types.ts";

const root = process.env.QUOTA_CHECKER_STATE ?? join(homedir(), ".local/state/quota-checker");
const store = createFileStore(root);
const [command, argument, name, ...rest] = process.argv.slice(2);
const agentrouterFile = jsonFile<{ version: 1; keys: Array<{ name: string; key: string; accessToken?: string; accountUserId?: number }> }>(join(root, "credentials", "agentrouter.json"));
const rl = createInterface({ input: process.stdin, output: process.stdout });

function describe(credential: Credential | undefined): string {
    if (!credential) return "not logged in";
    const since = new Date(credential.obtainedAt).toISOString();
    if (credential.type === "account-key") return `signed in as ${credential.userName ?? credential.userId ?? "?"} (key "${credential.keyName ?? "?"}", since ${since})`;
    const who = credential.email ?? credential.accountId ?? "account";
    return `${who}, since ${since}; access token ${credential.expiresAt > Date.now() ? `valid until ${new Date(credential.expiresAt).toISOString()}` : "expired (refreshes on next check)"}`;
}

async function login(provider: ProviderId): Promise<Credential> {
    if (provider === "claude") {
        const { verifier, challenge } = await createPkce(), state = randomToken(32);
        console.log(`\nOpen in any browser and sign in to Claude:\n\n  ${claudeAuthorizeUrl(challenge, state)}\n`);
        const parsed = parseAuthorizationInput(await rl.question("Paste the code shown after sign-in (code#state): "));
        if (!parsed.code) throw new Error("no authorization code entered");
        if (parsed.state && parsed.state !== state) throw new Error("state mismatch; start the login again");
        return claudeExchangeCode({ code: parsed.code, state, verifier });
    }
    if (provider === "chatgpt") {
        const device = await chatgptStartDevice();
        console.log(`\nOpen ${device.verificationUrl} in any browser, sign in to ChatGPT and enter:\n\n  ${device.userCode}\n\nWaiting for approval (15 min)…`);
        return chatgptCompleteDevice(device);
    }
    const state = randomToken(32);
    let callback: ReturnType<typeof startCommandCodeCallbackServer>;
    try { callback = startCommandCodeCallbackServer(state, COMMANDCODE_AUTH.callbackPort); }
    catch { callback = startCommandCodeCallbackServer(state); } // fixed port busy: any free port
    try {
        console.log(`\nOpen in a browser and sign in to Command Code:\n\n  ${commandcodeSignInUrl(callback.port, state)}\n`);
        console.log(`If the browser is on another machine, forward this port from that machine first, e.g.:\n\n  ssh -N -L ${callback.port}:127.0.0.1:${callback.port} <this-host>\n`);
        console.log("Studio sends the key straight to that port; the login finishes here by itself.\n");
        const pasted = rl.question("Waiting for the browser… (or paste a redirect URL that contains apiKey=…): ").then(input => parseCommandCodeCallback(input, state));
        const result = await Promise.race([callback.result, pasted]);
        return commandcodeVerify(result);
    } finally { callback.close(); }
}

try {
    if ((command === "login" || command === "logout") && argument === "agentrouter-account") {
        // Account balance: attach a dashboard *system access token* (+ user id) to an existing key entry.
        // `login agentrouter-account <name> <userId>` reads the token from stdin; logout removes only the token.
        const userId = Number(rest[0]);
        if (!name || !/^[\w-]{1,32}$/.test(name) || (command === "login" && (!Number.isSafeInteger(userId) || userId <= 0)))
            throw new Error("usage: quota-checker login agentrouter-account <name> <userId> | logout agentrouter-account <name>");
        const file = agentrouterFile.read() ?? { version: 1 as const, keys: [] };
        const entry = file.keys.find(item => item.name === name);
        if (!entry) throw new Error(`no AgentRouter key named "${name}" — add it first: quota-checker login agentrouter ${name}`);
        if (command === "login") {
            const token = (await rl.question(`AgentRouter system access token for "${name}" (user ${userId}): `)).trim();
            if (token.length < 8) throw new Error("no token entered");
            const check = await fetch("https://agentrouter.org/api/user/self", { headers: { Authorization: token, "New-Api-User": String(userId), Accept: "application/json",
                "User-Agent": "quota-checker/1.0" }, signal: AbortSignal.timeout(20000) });
            const text = await check.text();
            if (text.trimStart().startsWith("<")) throw new Error("AgentRouter served its WAF page; nothing stored");
            const body = JSON.parse(text) as { success?: boolean; message?: string; data?: { quota?: number; used_quota?: number; id?: number } };
            if (!check.ok || body.success === false || typeof body.data?.quota !== "number") throw new Error(`AgentRouter rejected the token: ${body.message ?? `HTTP ${check.status}`}`);
            if (body.data.id !== undefined && body.data.id !== userId) throw new Error(`token belongs to user ${body.data.id}, not ${userId}`);
            entry.accessToken = token; entry.accountUserId = userId;
            console.log(`agentrouter/${name}: account linked — balance $${(body.data.quota / 500000).toFixed(2)}, used $${((body.data.used_quota ?? 0) / 500000).toFixed(2)}.`);
        } else { delete entry.accessToken; delete entry.accountUserId; console.log(`agentrouter/${name}: account token removed (key kept).`); }
        agentrouterFile.write(file);
    } else if ((command === "login" || command === "logout") && argument === "agentrouter") {
        // API keys, not logins: `login agentrouter <name>` reads the key from stdin (piped or typed).
        if (!name || !/^[\w-]{1,32}$/.test(name)) throw new Error("usage: quota-checker login|logout agentrouter <name>");
        const existing = agentrouterFile.read()?.keys ?? [];
        const linked = existing.find(entry => entry.name === name);
        const keys = existing.filter(entry => entry.name !== name);
        if (command === "login") {
            const key = (await rl.question(`AgentRouter API key for "${name}": `)).trim();
            if (key.length < 8) throw new Error("no key entered");
            const check = await fetch("https://agentrouter.org/v1/dashboard/billing/usage", { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
            const usage = await check.json().catch(() => undefined) as { total_usage?: number } | undefined;
            if (!check.ok || typeof usage?.total_usage !== "number") throw new Error(`AgentRouter rejected the key: HTTP ${check.status}`);
            // Replacing a key keeps the account link (access token) of the same name.
            keys.push({ name, key, ...(linked?.accessToken && linked.accountUserId ? { accessToken: linked.accessToken, accountUserId: linked.accountUserId } : {}) });
            console.log(`agentrouter/${name}: stored (lifetime spend $${(usage.total_usage / 100).toFixed(2)}).`);
        } else console.log(`agentrouter/${name}: removed.`);
        agentrouterFile.write({ version: 1, keys });
    } else if (command === "login" && argument && isProviderId(argument)) {
        const credential = await login(argument);
        store.writeCredential(argument, credential);
        console.log(`\n${argument}: ${describe(credential)}\nThe running service picks this up within 15 s.`);
    } else if (command === "logout" && argument && isProviderId(argument)) {
        store.deleteCredential(argument);
        console.log(`${argument}: credential removed (revoke the session in the provider's account settings too).`);
    } else if (command === "status") {
        for (const provider of PROVIDERS) {
            let text: string;
            try { text = describe(store.readCredential(provider.id)); } catch (error) { text = `unreadable: ${error instanceof Error ? error.message : error}`; }
            const state = store.readState(provider.id)?.last;
            console.log(`${provider.label.padEnd(13)} ${text}${state ? `\n${"".padEnd(14)}last check: ${state.failure ? `${state.failure.kind} – ${state.unavailable}` : state.windows.map(w => `${w.label} ${Math.round(w.usedPct)}%`).join(", ")}` : ""}`);
        }
        const keys = agentrouterFile.read()?.keys ?? [];
        console.log(`${"AgentRouter".padEnd(13)} ${keys.length ? keys.map(entry => entry.name).join(", ") : "no keys"}`);
    } else if (command === "check") {
        // One immediate read of every logged-in provider, using the same rotation-safe path as the service.
        const checker = createChecker({ store, providers: PROVIDERS, manualMinGapMs: 0 });
        for (const provider of PROVIDERS) {
            const quota = await checker.refresh(provider.id);
            console.log(`${provider.label.padEnd(13)} ${!quota ? "-" : quota.failure ? `${quota.failure.kind}: ${quota.unavailable}` : quota.windows.map(w => `${w.label} ${w.usedPct.toFixed(1)}%`).join("  ")}`);
        }
        console.log("Note: run `check` sparingly while the service is running; it shares the providers' rate limits.");
    } else {
        console.log("usage: quota-checker login <claude|chatgpt|commandcode> | login agentrouter <name> | login agentrouter-account <name> <userId> | logout <provider> | logout agentrouter[-account] <name> | status | check");
        process.exitCode = 2;
    }
} catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
} finally { rl.close(); }
