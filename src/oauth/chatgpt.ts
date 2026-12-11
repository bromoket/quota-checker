// ChatGPT account (Codex sign-in) OAuth: device-code login for a headless server, then the standard
// authorization-code exchange and rotating refresh tokens at auth.openai.com.
import { jwtClaims, record, requestJson, str, type Fetch } from "../http.ts";
import type { OAuthCredential } from "../types.ts";
import { OAuthError, tokenFailure } from "./common.ts";

const ISSUER = "https://auth.openai.com";
export const CHATGPT_OAUTH = {
    /** The Codex public OAuth client (no secret). */
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    tokenUrl: `${ISSUER}/oauth/token`,
    deviceUserCodeUrl: `${ISSUER}/api/accounts/deviceauth/usercode`,
    deviceTokenUrl: `${ISSUER}/api/accounts/deviceauth/token`,
    verificationUrl: `${ISSUER}/codex/device`,
    deviceRedirectUri: `${ISSUER}/deviceauth/callback`,
    deviceTimeoutMs: 15 * 60_000,
} as const;
const AUTH_CLAIM = "https://api.openai.com/auth";

export const CHATGPT_REFRESH_MARGIN_MS = 5 * 60_000;

export function chatgptAccountId(accessToken: string): string | undefined {
    return str(record(jwtClaims(accessToken)?.[AUTH_CLAIM])?.chatgpt_account_id);
}

function credentialFrom(body: unknown, now: number, previous?: OAuthCredential): OAuthCredential {
    const token = record(body);
    const access = str(token?.access_token), refresh = str(token?.refresh_token) ?? previous?.refresh;
    const expiresIn = typeof token?.expires_in === "number" ? token.expires_in : undefined;
    if (!access || !refresh || expiresIn === undefined) throw new OAuthError("ChatGPT token response is missing access_token, refresh_token or expires_in", 200, false);
    const accountId = chatgptAccountId(access);
    if (!accountId) throw new OAuthError("ChatGPT access token has no chatgpt_account_id claim", 200, true);
    const idClaims = typeof token?.id_token === "string" ? jwtClaims(token.id_token) : undefined;
    const email = str(idClaims?.email) ?? previous?.email;
    return { type: "oauth", access, refresh, expiresAt: now + expiresIn * 1000, obtainedAt: previous?.obtainedAt ?? now, accountId, ...(email ? { email } : {}) };
}

export interface DeviceCode { deviceAuthId: string; userCode: string; intervalMs: number; verificationUrl: string; expiresAt: number }

export async function chatgptStartDevice(fetchImpl: Fetch = fetch, now = Date.now): Promise<DeviceCode> {
    const result = await requestJson(fetchImpl, CHATGPT_OAUTH.deviceUserCodeUrl, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_id: CHATGPT_OAUTH.clientId }),
    }, now);
    if (result.status === 404) throw new OAuthError("Device-code login is not enabled for this ChatGPT account (ChatGPT settings → Security)", 404, false);
    const body = record(result.body);
    const interval = typeof body?.interval === "string" ? Number(body.interval) : body?.interval;
    if (result.status !== 200 || !str(body?.device_auth_id) || !str(body?.user_code) || typeof interval !== "number" || !Number.isFinite(interval)) {
        throw tokenFailure("ChatGPT", "device start", result);
    }
    return { deviceAuthId: body!.device_auth_id as string, userCode: body!.user_code as string, intervalMs: Math.max(1000, interval * 1000),
        verificationUrl: CHATGPT_OAUTH.verificationUrl, expiresAt: now() + CHATGPT_OAUTH.deviceTimeoutMs };
}

export type DevicePoll = { status: "pending" } | { status: "slow_down" } | { status: "complete"; authorizationCode: string; codeVerifier: string };

export async function chatgptPollDevice(device: DeviceCode, fetchImpl: Fetch = fetch, now = Date.now): Promise<DevicePoll> {
    const result = await requestJson(fetchImpl, CHATGPT_OAUTH.deviceTokenUrl, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_auth_id: device.deviceAuthId, user_code: device.userCode }),
    }, now);
    const body = record(result.body);
    if (result.status === 200) {
        const authorizationCode = str(body?.authorization_code), codeVerifier = str(body?.code_verifier);
        if (!authorizationCode || !codeVerifier) throw new OAuthError("ChatGPT device token response is missing authorization_code or code_verifier", 200, false);
        return { status: "complete", authorizationCode, codeVerifier };
    }
    if (result.status === 403 || result.status === 404) return { status: "pending" };
    const code = str(body?.error) ?? str(record(body?.error)?.code);
    if (code === "deviceauth_authorization_pending" || code === "authorization_pending") return { status: "pending" };
    if (code === "slow_down") return { status: "slow_down" };
    throw tokenFailure("ChatGPT", "device poll", result);
}

/** Polls until the user approves (RFC 8628 pacing: honour interval, +5 s on slow_down). */
export async function chatgptCompleteDevice(device: DeviceCode, options: { fetchImpl?: Fetch; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): Promise<OAuthCredential> {
    const fetchImpl = options.fetchImpl ?? fetch, now = options.now ?? Date.now, sleep = options.sleep ?? Bun.sleep;
    let interval = device.intervalMs;
    while (now() < device.expiresAt) {
        const poll = await chatgptPollDevice(device, fetchImpl, now);
        if (poll.status === "complete") return chatgptExchangeCode({ code: poll.authorizationCode, verifier: poll.codeVerifier, redirectUri: CHATGPT_OAUTH.deviceRedirectUri }, fetchImpl, now);
        if (poll.status === "slow_down") interval += 5000;
        await sleep(Math.min(interval, Math.max(0, device.expiresAt - now())));
    }
    throw new OAuthError("ChatGPT device login timed out; start again", 408, false);
}

export async function chatgptExchangeCode(input: { code: string; verifier: string; redirectUri: string }, fetchImpl: Fetch = fetch, now = Date.now): Promise<OAuthCredential> {
    const result = await requestJson(fetchImpl, CHATGPT_OAUTH.tokenUrl, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: CHATGPT_OAUTH.clientId, code: input.code,
            code_verifier: input.verifier, redirect_uri: input.redirectUri }),
    }, now);
    if (result.status !== 200) throw tokenFailure("ChatGPT", "exchange", result);
    return credentialFrom(result.body, now());
}

/** Refresh tokens rotate: the caller must persist the returned credential before using it. */
export async function chatgptRefresh(credential: OAuthCredential, fetchImpl: Fetch = fetch, now = Date.now): Promise<OAuthCredential> {
    const result = await requestJson(fetchImpl, CHATGPT_OAUTH.tokenUrl, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: CHATGPT_OAUTH.clientId, refresh_token: credential.refresh }),
    }, now);
    if (result.status !== 200) throw tokenFailure("ChatGPT", "refresh", result);
    return credentialFrom(result.body, now(), credential);
}
