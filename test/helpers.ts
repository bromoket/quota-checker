export const NOW = 1_800_000_000_000;

export function jwt(claims: Record<string, unknown>): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

export interface Call { url: string; method: string; headers: Record<string, string>; body?: string }

/** Scripted fetch: each handler sees the request; records every call (never a real network). */
export function scriptedFetch(handler: (call: Call) => Response | Promise<Response>) {
    const calls: Call[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const call: Call = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers), ...(init?.body !== undefined ? { body: await request.text() } : {}) };
        calls.push(call);
        return handler(call);
    }) as typeof fetch;
    return { calls, fetchImpl };
}
