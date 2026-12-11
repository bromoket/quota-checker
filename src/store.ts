// One file per provider and kind, so a login for one provider never races a refresh of another.
// Writes are atomic (exclusive temp file + rename) and private (dir 0700, files 0600).
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { HistoryStore, WindowHistory } from "./history.ts";
import type { Credential, ProviderId, Quota, QuotaWindow } from "./types.ts";

export interface ProviderState {
    version: 1;
    /** Last response with windows; failures keep showing these, aged by their own timestamps. */
    lastGood?: Quota;
    last?: Quota;
    nextAt: number;
    failures: number;
    lastAttemptAt?: number;
    /** `obtainedAt` of the credential that failed authentication; skip until it changes. */
    authBlockedFor?: number;
    /** Windows reported by clients from provider response headers, newest per window id. */
    observed?: QuotaWindow[];
}

export interface Store {
    readCredential(provider: ProviderId): Credential | undefined;
    writeCredential(provider: ProviderId, credential: Credential): void;
    deleteCredential(provider: ProviderId): void;
    readState(provider: ProviderId): ProviderState | undefined;
    writeState(provider: ProviderId, state: ProviderState): void;
}

function atomicWrite(path: string, value: unknown): void {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
}

function readJson<T>(path: string): T | undefined {
    try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > 1 << 20) throw new Error(`refusing to read ${path}`);
        return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

function validCredential(value: unknown): value is Credential {
    const c = value as Credential | undefined;
    if (!c || typeof c !== "object" || typeof c.obtainedAt !== "number") return false;
    if (c.type === "oauth") return typeof c.access === "string" && typeof c.refresh === "string" && typeof c.expiresAt === "number";
    return c.type === "account-key" && typeof c.key === "string" && c.key.length > 0;
}

export function createFileStore(root: string): Store {
    const credentials = join(root, "credentials"), state = join(root, "state");
    for (const dir of [root, credentials, state]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    return {
        readCredential(provider) {
            const value = readJson<unknown>(join(credentials, `${provider}.json`));
            if (value === undefined) return undefined;
            if (!validCredential(value)) throw new Error(`invalid ${provider} credential file`);
            return value;
        },
        writeCredential(provider, credential) { atomicWrite(join(credentials, `${provider}.json`), credential); },
        deleteCredential(provider) { rmSync(join(credentials, `${provider}.json`), { force: true }); },
        readState(provider) {
            const value = readJson<ProviderState>(join(state, `${provider}.json`));
            return value?.version === 1 && typeof value.nextAt === "number" && typeof value.failures === "number" ? value : undefined;
        },
        writeState(provider, value) { atomicWrite(join(state, `${provider}.json`), value); },
    };
}

/** A private JSON document (dir 0700, file 0600, atomic replace). */
export function jsonFile<T>(path: string): { read(): T | undefined; write(value: T): void } {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    return { read: () => readJson<T>(path), write: value => atomicWrite(path, value) };
}

/** AgentRouter API keys: `credentials/agentrouter.json` = { version: 1, keys: [{ name, key }] }. */
export function agentRouterKeys(root: string): () => Array<{ name: string; key: string; accessToken?: string; accountUserId?: number }> {
    const file = jsonFile<{ version?: number; keys?: Array<{ name?: unknown; key?: unknown; accessToken?: unknown; accountUserId?: unknown }> }>(join(root, "credentials", "agentrouter.json"));
    return () => {
        const value = file.read();
        if (!value || value.version !== 1 || !Array.isArray(value.keys)) return [];
        return value.keys.flatMap(entry => typeof entry.name === "string" && /^[\w-]{1,32}$/.test(entry.name) && typeof entry.key === "string" && entry.key.length >= 8
            ? [{ name: entry.name, key: entry.key,
                // Optional dashboard access token (account balance); both fields or neither.
                ...(typeof entry.accessToken === "string" && entry.accessToken.length >= 8 && Number.isSafeInteger(entry.accountUserId) && (entry.accountUserId as number) > 0
                    ? { accessToken: entry.accessToken, accountUserId: entry.accountUserId as number } : {}) }] : []);
    };
}

/** Per-provider history files next to the state files; written only when samples change. */
export function createFileHistoryStore(root: string): HistoryStore {
    const state = join(root, "state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    return {
        read(provider) {
            const value = readJson<{ version?: number; windows?: WindowHistory }>(join(state, `${provider}.history.json`));
            return value?.version === 1 && value.windows && typeof value.windows === "object" ? value.windows : {};
        },
        write(provider, history) { atomicWrite(join(state, `${provider}.history.json`), { version: 1, windows: history }); },
    };
}

export function createMemoryStore(): Store & { credentials: Map<ProviderId, Credential>; states: Map<ProviderId, ProviderState> } {
    const credentials = new Map<ProviderId, Credential>(), states = new Map<ProviderId, ProviderState>();
    return {
        credentials, states,
        readCredential: provider => credentials.get(provider),
        writeCredential: (provider, credential) => { credentials.set(provider, structuredClone(credential)); },
        deleteCredential: provider => { credentials.delete(provider); },
        readState: provider => states.get(provider),
        writeState: (provider, value) => { states.set(provider, structuredClone(value)); },
    };
}
