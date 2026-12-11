import { record, str, type JsonResult } from "../http.ts";

export function randomToken(bytes = 32): string {
    return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** RFC 7636 S256 PKCE pair. */
export async function createPkce(): Promise<{ verifier: string; challenge: string }> {
    const verifier = randomToken(32);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return { verifier, challenge: Buffer.from(digest).toString("base64url") };
}

/**
 * A token-endpoint failure. `reauthenticate` is true when the grant itself is dead (revoked,
 * rotated elsewhere, expired): retrying cannot help and the operator must log in again.
 */
export class OAuthError extends Error {
    constructor(message: string, readonly status: number, readonly reauthenticate: boolean) {
        super(message);
        this.name = "OAuthError";
    }
}

export function tokenFailure(provider: string, operation: string, result: JsonResult): OAuthError {
    const body = record(result.body);
    const nested = record(body?.error);
    const code = str(body?.error) ?? str(nested?.code) ?? str(nested?.type);
    const description = str(body?.error_description) ?? str(nested?.message);
    const reauthenticate = result.status === 400 || result.status === 401 || result.status === 403
        ? code === undefined || /invalid_grant|invalid_token|expired|revoked|unauthorized|refresh_token/i.test(code)
        : false;
    // Never echo token material: only the status, the provider's error code and its description.
    return new OAuthError(`${provider} token ${operation} failed: HTTP ${result.status}${code ? ` ${code}` : ""}${description ? ` (${description.slice(0, 200)})` : ""}`, result.status, reauthenticate);
}

/** Accepts `code#state`, a bare code, a query string or a full redirect URL. */
export function parseAuthorizationInput(input: string): { code?: string; state?: string } {
    const value = input.trim();
    if (!value) return {};
    try {
        const url = new URL(value);
        return { ...(url.searchParams.get("code") ? { code: url.searchParams.get("code")! } : {}), ...(url.searchParams.get("state") ? { state: url.searchParams.get("state")! } : {}) };
    } catch { /* not a URL */ }
    if (value.includes("#")) {
        const [code, state] = value.split("#", 2);
        return { ...(code ? { code } : {}), ...(state ? { state } : {}) };
    }
    if (value.includes("code=")) {
        const params = new URLSearchParams(value.replace(/^\?/, ""));
        return { ...(params.get("code") ? { code: params.get("code")! } : {}), ...(params.get("state") ? { state: params.get("state")! } : {}) };
    }
    return { code: value };
}
