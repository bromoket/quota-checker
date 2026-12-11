// Command Code credits: the account API its CLI uses for `cmd usage`
// (/alpha/billing/credits, /alpha/usage/summary, /alpha/billing/subscriptions).
import { epochSeconds, num, percent, record, requestJson, type JsonResult } from "../http.ts";
import { COMMANDCODE_AUTH } from "../oauth/commandcode.ts";
import type { QuotaWindow } from "../types.ts";
import { failedQuota, observedQuota, type Provider, type ProviderContext } from "./provider.ts";

const LABEL = "Command Code";
const blocking = (result: JsonResult) => result.status === 401 || result.status === 403 || result.status === 429;

export const commandcodeProvider: Provider = {
    id: "commandcode",
    label: LABEL,
    // Unmeasured: conservative until observed otherwise.
    intervalMs: 5 * 60_000,
    observableWindows: ["5h", "7d"],
    // The account key does not expire.
    async renew(credential) {
        if (credential.type !== "account-key") throw new Error("Command Code needs an account sign-in; log in again");
        return credential;
    },
    async fetchQuota(credential, context: ProviderContext) {
        if (credential.type !== "account-key") throw new Error("Command Code needs an account sign-in; log in again");
        const headers = { Authorization: `Bearer ${credential.key}`, Accept: "application/json", "User-Agent": "cli" };
        const get = (path: string) => requestJson(context.fetch, `${COMMANDCODE_AUTH.apiBase}${path}`, { headers }, context.now);
        const credits = await get("/alpha/billing/credits");
        const body = record(credits.body);
        if (credits.status !== 200 || !body) return failedQuota("commandcode", LABEL, credits, context.now());
        const limits = record(body.windowLimits) ?? {};
        const windows: QuotaWindow[] = [];
        for (const [key, id] of [["fiveHour", "5h"], ["weekly", "7d"]] as const) {
            const entry = record(limits[key]);
            const used = num(entry?.used), cap = num(entry?.cap), usedPct = percent(used, cap);
            if (usedPct === undefined) continue;
            const resetAt = epochSeconds(entry?.resetAt);
            windows.push({ id, label: id, usedPct, used: used!, cap: cap!, unit: "credits", ...(resetAt === undefined ? {} : { resetAt }) });
        }
        // Monthly allowance = remaining monthly credits + what this billing period already spent.
        const remaining = num(record(body.credits)?.monthlyCredits);
        const summary = await get("/alpha/usage/summary");
        if (blocking(summary)) return failedQuota("commandcode", LABEL, summary, context.now());
        const spent = summary.status === 200 ? num(record(summary.body)?.totalMonthlyCredits) : undefined;
        const cap = remaining !== undefined && spent !== undefined ? remaining + spent : undefined;
        const monthly = percent(spent, cap);
        if (monthly !== undefined) {
            const subscription = await get("/alpha/billing/subscriptions");
            if (blocking(subscription)) return failedQuota("commandcode", LABEL, subscription, context.now());
            const resetAt = subscription.status === 200 ? epochSeconds(record(record(subscription.body)?.data)?.currentPeriodEnd) : undefined;
            windows.push({ id: "1mo", label: "1mo", usedPct: monthly, used: spent!, cap: cap!, unit: "credits", ...(resetAt === undefined ? {} : { resetAt }) });
        }
        if (!windows.length) return failedQuota("commandcode", LABEL, { ...credits, status: 200 }, context.now());
        const exceeded = (["fiveHour", "weekly"] as const).find(key => record(limits[key])?.exceeded === true);
        const status = exceeded ? `limit reached (${exceeded === "fiveHour" ? "5h" : "7d"})` : "ok";
        return observedQuota({ provider: "commandcode", label: LABEL, windows, fetchedAt: context.now(), status }, "commandcode:billing");
    },
};
