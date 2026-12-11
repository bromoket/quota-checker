import { expect, test } from "bun:test";
import { CHATGPT_OAUTH, chatgptCompleteDevice, chatgptRefresh, chatgptStartDevice } from "../src/oauth/chatgpt.ts";
import { CLAUDE_OAUTH, claudeAuthorizeUrl, claudeExchangeCode, claudeRefresh } from "../src/oauth/claude.ts";
import { commandcodeSignInUrl, commandcodeVerify, parseCommandCodeCallback, startCommandCodeCallbackServer } from "../src/oauth/commandcode.ts";
import { createPkce, OAuthError, parseAuthorizationInput } from "../src/oauth/common.ts";
import type { OAuthCredential } from "../src/types.ts";
import { jwt, NOW, scriptedFetch } from "./helpers.ts";

const now = () => NOW;

test("PKCE S256: challenge is base64url(SHA-256(verifier))", async () => {
    const { verifier, challenge } = await createPkce();
    expect(verifier).toMatch(/^[\w-]{43}$/);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(challenge).toBe(Buffer.from(digest).toString("base64url"));
});

test("pasted authorization input: code#state, redirect URL, query and bare code", () => {
    expect(parseAuthorizationInput("abc#xyz")).toEqual({ code: "abc", state: "xyz" });
    expect(parseAuthorizationInput("https://platform.claude.com/oauth/code/callback?code=abc&state=xyz")).toEqual({ code: "abc", state: "xyz" });
    expect(parseAuthorizationInput("?code=abc&state=xyz")).toEqual({ code: "abc", state: "xyz" });
    expect(parseAuthorizationInput("  abc  ")).toEqual({ code: "abc" });
    expect(parseAuthorizationInput("")).toEqual({});
});

test("Claude authorize URL: copy-code redirect, PKCE S256, least-privilege scopes, separate state", () => {
    const url = new URL(claudeAuthorizeUrl("CHALLENGE", "STATE"));
    expect(url.origin + url.pathname).toBe(CLAUDE_OAUTH.authorizeUrl);
    expect(Object.fromEntries(url.searchParams)).toEqual({
        code: "true", client_id: CLAUDE_OAUTH.clientId, response_type: "code", redirect_uri: "https://platform.claude.com/oauth/code/callback",
        scope: "user:profile user:inference", code_challenge: "CHALLENGE", code_challenge_method: "S256", state: "STATE",
    });
});

test("Claude code exchange and rotating refresh", async () => {
    const { calls, fetchImpl } = scriptedFetch(call => {
        const body = JSON.parse(call.body!);
        if (body.grant_type === "authorization_code") return Response.json({ access_token: "A1", refresh_token: "R1", expires_in: 28800, scope: "user:profile user:inference", account: { email_address: "me@example.com" } });
        return Response.json({ access_token: "A2", refresh_token: "R2", expires_in: 28800 });
    });
    const first = await claudeExchangeCode({ code: "C", state: "S", verifier: "V" }, fetchImpl, now);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ grant_type: "authorization_code", client_id: CLAUDE_OAUTH.clientId, code: "C", state: "S", redirect_uri: CLAUDE_OAUTH.redirectUri, code_verifier: "V" });
    expect(first).toEqual({ type: "oauth", access: "A1", refresh: "R1", expiresAt: NOW + 28_800_000, obtainedAt: NOW, email: "me@example.com", scopes: ["user:profile", "user:inference"] });
    const later = () => NOW + 1000;
    const second = await claudeRefresh(first, fetchImpl, later);
    expect(JSON.parse(calls[1]!.body!)).toEqual({ grant_type: "refresh_token", client_id: CLAUDE_OAUTH.clientId, refresh_token: "R1" });
    // New tokens; login identity (obtainedAt, email, scopes) carried over.
    expect(second).toMatchObject({ access: "A2", refresh: "R2", obtainedAt: NOW, email: "me@example.com", expiresAt: NOW + 1000 + 28_800_000 });
});

test("token errors: dead grant means re-login; server trouble does not; tokens never appear in messages", async () => {
    const credential: OAuthCredential = { type: "oauth", access: "SECRET-ACCESS", refresh: "SECRET-REFRESH", expiresAt: NOW, obtainedAt: NOW };
    const dead = scriptedFetch(() => Response.json({ error: "invalid_grant", error_description: "Refresh token revoked" }, { status: 400 }));
    const error = await claudeRefresh(credential, dead.fetchImpl, now).then(() => { throw new Error("expected failure"); }, (e: unknown) => e as OAuthError);
    expect(error).toBeInstanceOf(OAuthError);
    expect(error.reauthenticate).toBe(true);
    expect(error.message).toContain("invalid_grant");
    expect(error.message).not.toContain("SECRET");
    const down = scriptedFetch(() => new Response("bad gateway", { status: 502 }));
    expect((await chatgptRefresh(credential, down.fetchImpl, now).then(() => { throw new Error("expected failure"); }, (e: unknown) => e as OAuthError)).reauthenticate).toBe(false);
});

test("ChatGPT device login: start, pending, slow_down (+5 s), approval, code exchange at the device redirect", async () => {
    const access = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } });
    let polls = 0;
    const { calls, fetchImpl } = scriptedFetch(call => {
        if (call.url === CHATGPT_OAUTH.deviceUserCodeUrl) return Response.json({ device_auth_id: "dev-1", user_code: "ABCD-1234", interval: "5" });
        if (call.url === CHATGPT_OAUTH.deviceTokenUrl) {
            polls++;
            if (polls === 1) return new Response(null, { status: 403 });
            if (polls === 2) return Response.json({ error: "slow_down" }, { status: 400 });
            return Response.json({ authorization_code: "AUTH", code_verifier: "VERIFIER" });
        }
        return Response.json({ access_token: access, refresh_token: "R1", expires_in: 864000, id_token: jwt({ email: "me@example.com" }) });
    });
    const device = await chatgptStartDevice(fetchImpl, now);
    expect(device).toMatchObject({ deviceAuthId: "dev-1", userCode: "ABCD-1234", intervalMs: 5000, verificationUrl: "https://auth.openai.com/codex/device" });
    const sleeps: number[] = [];
    const credential = await chatgptCompleteDevice(device, { fetchImpl, now, sleep: async ms => { sleeps.push(ms); } });
    expect(sleeps).toEqual([5000, 10000]);
    const exchange = calls.at(-1)!;
    expect(exchange.url).toBe(CHATGPT_OAUTH.tokenUrl);
    expect(Object.fromEntries(new URLSearchParams(exchange.body))).toEqual({ grant_type: "authorization_code", client_id: CHATGPT_OAUTH.clientId, code: "AUTH", code_verifier: "VERIFIER", redirect_uri: "https://auth.openai.com/deviceauth/callback" });
    expect(credential).toMatchObject({ type: "oauth", refresh: "R1", accountId: "acct-1", email: "me@example.com", expiresAt: NOW + 864_000_000 });
});

test("ChatGPT device login: disabled for the account, and timeout", async () => {
    const disabled = scriptedFetch(() => new Response("", { status: 404 }));
    await expect(chatgptStartDevice(disabled.fetchImpl, now)).rejects.toThrow(/not enabled/);
    let clock = NOW;
    const pending = scriptedFetch(() => new Response(null, { status: 403 }));
    const device = { deviceAuthId: "d", userCode: "u", intervalMs: 60_000, verificationUrl: "", expiresAt: NOW + 120_000 };
    await expect(chatgptCompleteDevice(device, { fetchImpl: pending.fetchImpl, now: () => clock, sleep: async ms => { clock += ms; } })).rejects.toThrow(/timed out/);
});

test("ChatGPT token without an account id is refused", async () => {
    const { fetchImpl } = scriptedFetch(() => Response.json({ access_token: jwt({}), refresh_token: "R", expires_in: 10 }));
    await expect(chatgptRefresh({ type: "oauth", access: "x", refresh: "R0", expiresAt: 0, obtainedAt: 0 }, fetchImpl, now)).rejects.toThrow(/chatgpt_account_id/);
});

test("Command Code sign-in URL and callback validation", () => {
    const url = new URL(commandcodeSignInUrl(4567, "ST/ATE"));
    expect(url.origin + url.pathname).toBe("https://commandcode.ai/studio/auth/cli");
    expect(Object.fromEntries(url.searchParams)).toEqual({ callback: "http://127.0.0.1:4567/callback", state: "ST/ATE", mode: "redirect" });
    const ok = "http://127.0.0.1:4567/callback?apiKey=KEY&state=S&userId=u1&userName=me&keyName=quota-checker";
    expect(parseCommandCodeCallback(ok, "S")).toEqual({ apiKey: "KEY", state: "S", userId: "u1", userName: "me", keyName: "quota-checker" });
    expect(() => parseCommandCodeCallback(ok, "OTHER")).toThrow(/state mismatch/);
    expect(() => parseCommandCodeCallback("?error=access_denied&state=S", "S")).toThrow(/access_denied/);
    expect(() => parseCommandCodeCallback("?apiKey=KEY&state=S", "S")).toThrow(/missing/);
    // What a browser shows when Studio could not reach the callback: no parameters at all.
    expect(() => parseCommandCodeCallback("http://127.0.0.1:53710/callback", "S")).toThrow(/Forward the port/);
});

test("Command Code loopback callback: browser GET resolves; a wrong state is ignored; Studio POST gets CORS", async () => {
    const receiver = startCommandCodeCallbackServer("S");
    try {
        const base = `http://127.0.0.1:${receiver.port}/callback`;
        expect((await fetch(`${base}?apiKey=K&state=WRONG&userId=u&userName=n&keyName=k`)).status).toBe(400);
        expect((await fetch(`${base}?apiKey=K&state=S&userId=u&userName=n&keyName=k`)).status).toBe(200);
        expect((await receiver.result).apiKey).toBe("K");
    } finally { receiver.close(); }
    const posted = startCommandCodeCallbackServer("S2");
    try {
        const response = await fetch(`http://127.0.0.1:${posted.port}/callback`, { method: "POST", headers: { origin: "https://commandcode.ai", "content-type": "application/json" },
            body: JSON.stringify({ apiKey: "K2", state: "S2", userId: "u", userName: "n", keyName: "k" }) });
        expect(response.headers.get("access-control-allow-origin")).toBe("https://commandcode.ai");
        expect((await posted.result).apiKey).toBe("K2");
    } finally { posted.close(); }
});

test("Command Code loopback callback: Studio's form POST (x-www-form-urlencoded) resolves the login", async () => {
    const receiver = startCommandCodeCallbackServer("S3");
    try {
        const response = await fetch(`http://127.0.0.1:${receiver.port}/callback`, { method: "POST", headers: { origin: "https://commandcode.ai" },
            body: new URLSearchParams({ apiKey: "K3", state: "S3", userId: "u", userName: "n", keyName: "k" }) });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/html");
        expect((await receiver.result).apiKey).toBe("K3");
    } finally { receiver.close(); }
});

test("Command Code key is verified against the account before it is stored", async () => {
    const callback = { apiKey: "K", state: "S", userId: "u1", userName: "me", keyName: "quota-checker" };
    const { calls, fetchImpl } = scriptedFetch(() => Response.json({ user: { id: "u1", userName: "me" } }));
    expect(await commandcodeVerify(callback, fetchImpl, now)).toEqual({ type: "account-key", key: "K", obtainedAt: NOW, userId: "u1", userName: "me", keyName: "quota-checker" });
    expect(calls[0]).toMatchObject({ url: "https://api.commandcode.ai/alpha/whoami", headers: { authorization: "Bearer K" } });
    const rejected = scriptedFetch(() => new Response("", { status: 401 }));
    await expect(commandcodeVerify(callback, rejected.fetchImpl, now)).rejects.toThrow(/HTTP 401/);
});
