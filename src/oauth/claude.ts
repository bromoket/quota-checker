// Claude (claude.ai subscription) OAuth 2.0 authorization code + PKCE, headless "copy code" variant:
// the browser can be on any machine; Anthropic shows `code#state` for pasting.
import { record, requestJson, str, type Fetch } from "../http.ts";
import type { OAuthCredential } from "../types.ts";
import { OAuthError, tokenFailure } from "./common.ts";

export const CLAUDE_OAUTH = {
    /** Claude Code's public OAuth client (a native/public client: no secret). */
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://platform.claude.com/v1/oauth/token",
    redirectUri: "https://platform.claude.com/oauth/code/callback",
    /** Least privilege for reading plan usage. Widen only if the usage endpoint demands it. */
    scopes: ["user:profile", "user:inference"],
} as const;

/** Refresh this long before expiry. */
export const CLAUDE_REFRESH_MARGIN_MS = 5 * 60_000;

export function claudeAuthorizeUrl(challenge: string, state: string): string {
    const url = new URL(CLAUDE_OAUTH.authorizeUrl);
    for (const [key, value] of Object.entries({
        code: "true", client_id: CLAUDE_OAUTH.clientId, response_type: "code", redirect_uri: CLAUDE_OAUTH.redirectUri,
        scope: CLAUDE_OAUTH.scopes.join(" "), code_challenge: challenge, code_challenge_method: "S256", state,
    })) url.searchParams.set(key, value);
    return url.toString();
}

function credentialFrom(body: unknown, now: number, previous?: OAuthCredential): OAuthCredential {
    const token = record(body);
    const access = str(token?.access_token), refresh = str(token?.refresh_token) ?? previous?.refresh;
    const expiresIn = typeof token?.expires_in === "number" ? token.expires_in : undefined;
    if (!access || !refresh || expiresIn === undefined) throw new OAuthError("Claude token response is missing access_token, refresh_token or expires_in", 200, false);
    const email = str(record(token?.account)?.email_address) ?? previous?.email;
    const scopes = typeof token?.scope === "string" ? token.scope.split(/\s+/).filter(Boolean) : previous?.scopes;
    return { type: "oauth", access, refresh, expiresAt: now + expiresIn * 1000, obtainedAt: previous?.obtainedAt ?? now,
        ...(email ? { email } : {}), ...(scopes ? { scopes } : {}) };
}

export async function claudeExchangeCode(input: { code: string; state: string; verifier: string }, fetchImpl: Fetch = fetch, now = Date.now): Promise<OAuthCredential> {
    const result = await requestJson(fetchImpl, CLAUDE_OAUTH.tokenUrl, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ grant_type: "authorization_code", client_id: CLAUDE_OAUTH.clientId, code: input.code, state: input.state,
            redirect_uri: CLAUDE_OAUTH.redirectUri, code_verifier: input.verifier }),
    }, now);
    if (result.status !== 200) throw tokenFailure("Claude", "exchange", result);
    return credentialFrom(result.body, now());
}

/** Refresh tokens rotate: the caller must persist the returned credential before using it. */
export async function claudeRefresh(credential: OAuthCredential, fetchImpl: Fetch = fetch, now = Date.now): Promise<OAuthCredential> {
    const result = await requestJson(fetchImpl, CLAUDE_OAUTH.tokenUrl, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ grant_type: "refresh_token", client_id: CLAUDE_OAUTH.clientId, refresh_token: credential.refresh }),
    }, now);
    if (result.status !== 200) throw tokenFailure("Claude", "refresh", result);
    return credentialFrom(result.body, now(), credential);
}
