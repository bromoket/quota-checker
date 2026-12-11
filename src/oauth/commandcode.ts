// Command Code account sign-in, as its official CLI performs `auth login`: Studio authenticates the
// account in the browser and redirects to a loopback callback with an account-bound, named key.
// Command Code offers no OAuth token grant for accounts; this key does not expire and needs no refresh.
import { record, requestJson, str, type Fetch } from "../http.ts";
import type { AccountKeyCredential } from "../types.ts";
import { OAuthError } from "./common.ts";

export const COMMANDCODE_AUTH = {
    studioUrl: "https://commandcode.ai/studio/auth/cli",
    apiBase: "https://api.commandcode.ai",
    callbackPath: "/callback",
    /** Fixed so `ssh -L 53710:127.0.0.1:53710 <server>` can be set up before login; random if taken. */
    callbackPort: 53710,
    /** Origins Studio may call the loopback callback from. */
    allowedOrigins: ["https://commandcode.ai"],
} as const;

export function commandcodeSignInUrl(port: number, state: string): string {
    const callback = `http://127.0.0.1:${port}${COMMANDCODE_AUTH.callbackPath}`;
    return `${COMMANDCODE_AUTH.studioUrl}?callback=${encodeURIComponent(callback)}&state=${encodeURIComponent(state)}&mode=redirect`;
}

export interface CommandCodeCallback { apiKey: string; state: string; userId: string; userName: string; keyName: string }

/** Validates a callback (query params, pasted redirect URL or JSON body) against the login's state. */
export function parseCommandCodeCallback(input: URLSearchParams | Record<string, unknown> | string, expectedState: string): CommandCodeCallback {
    let params: Record<string, unknown>;
    if (typeof input === "string") {
        const value = input.trim();
        let search: URLSearchParams;
        try { search = new URL(value).searchParams; } catch { search = new URLSearchParams(value.replace(/^\?/, "")); }
        params = Object.fromEntries(search);
    } else params = input instanceof URLSearchParams ? Object.fromEntries(input) : input;
    if (!str(params.apiKey) && !str(params.state) && !str(params.error)) {
        throw new OAuthError("That URL carries no sign-in result: Command Code delivers the key straight to the callback port. Forward the port (ssh -L) and open the sign-in URL again", 400, false);
    }
    const error = str(params.error);
    if (error) throw new OAuthError(`Command Code sign-in failed: ${error}${str(params.error_description) ? ` (${str(params.error_description)})` : ""}`, 400, false);
    if (str(params.state) !== expectedState) throw new OAuthError("Command Code sign-in state mismatch; start the login again", 400, false);
    const apiKey = str(params.apiKey), userId = str(params.userId), userName = str(params.userName), keyName = str(params.keyName);
    if (!apiKey || !userId || !userName || !keyName) throw new OAuthError("Command Code callback is missing apiKey, userId, userName or keyName", 400, false);
    return { apiKey, state: expectedState, userId, userName, keyName };
}

/** Confirms the key belongs to a signed-in account before storing it. */
export async function commandcodeVerify(callback: CommandCodeCallback, fetchImpl: Fetch = fetch, now = Date.now): Promise<AccountKeyCredential> {
    const result = await requestJson(fetchImpl, `${COMMANDCODE_AUTH.apiBase}/alpha/whoami`, {
        headers: { Authorization: `Bearer ${callback.apiKey}`, Accept: "application/json" },
    }, now);
    if (result.status !== 200) throw new OAuthError(`Command Code rejected the new key: HTTP ${result.status}`, result.status, result.status === 401 || result.status === 403);
    const user = record(record(result.body)?.user);
    return { type: "account-key", key: callback.apiKey, obtainedAt: now(), userId: str(user?.id) ?? callback.userId,
        userName: str(user?.userName) ?? callback.userName, keyName: callback.keyName };
}

/**
 * Loopback receiver for the browser redirect (GET query) or Studio's JSON POST. Usable when the
 * browser runs on this machine or reaches it through `ssh -L <port>:127.0.0.1:<port>`; otherwise
 * paste the final redirect URL instead.
 */
export function startCommandCodeCallbackServer(state: string, port = 0) {
    let resolve!: (value: CommandCodeCallback) => void, reject!: (error: Error) => void;
    const result = new Promise<CommandCodeCallback>((ok, fail) => { resolve = ok; reject = fail; });
    const cors = (origin: string | null): Record<string, string> => origin && (COMMANDCODE_AUTH.allowedOrigins as readonly string[]).includes(origin)
        ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", Vary: "Origin" } : {};
    const page = (title: string, status = 200, headers: Record<string, string> = {}) => new Response(
        `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:sans-serif;padding:3em">${title}. You can close this tab.</body>`,
        { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers } });
    const server = Bun.serve({
        hostname: "127.0.0.1", port,
        async fetch(request) {
            const url = new URL(request.url), origin = request.headers.get("origin");
            if (url.pathname !== COMMANDCODE_AUTH.callbackPath) return new Response("not found", { status: 404 });
            if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
            // Studio delivers the result as a browser form POST (application/x-www-form-urlencoded),
            // a JSON POST, or a GET redirect with query parameters.
            const json = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() === "application/json";
            try {
                let params: URLSearchParams | Record<string, unknown> = url.searchParams;
                if (request.method === "POST") {
                    const text = await request.text();
                    params = json ? record(JSON.parse(text)) ?? {} : new URLSearchParams(text);
                }
                resolve(parseCommandCodeCallback(params, state));
                return json ? Response.json({ ok: true }, { headers: cors(origin) }) : page("Signed in to Command Code", 200, cors(origin));
            } catch (error) {
                const failure = error instanceof Error ? error : new Error(String(error));
                if (!/state mismatch/.test(failure.message)) reject(failure);
                return page("Command Code sign-in failed", 400, cors(origin));
            }
        },
    });
    return { port: server.port as number, result, close: () => server.stop(true) };
}
