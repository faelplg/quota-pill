import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { exec } from "../exec.ts";
import { clampPct, UnavailableError, type Adapter, type QuotaWindow } from "../types.ts";

const USAGE_SUMMARY_URL = "https://cursor.com/api/usage-summary";
const CURRENT_PERIOD_URL = "https://cursor.com/api/dashboard/get-current-period-usage";
const CREDIT_GRANTS_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCreditGrantsBalance";
const PREPAID_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetUserPrepaidBilling";
const ORIGIN = "https://cursor.com";
const AUTH_KEY = "cursorAuth/accessToken";
const NO_SESSION =
  "No Cursor session found. Sign in to the Cursor IDE, or run `agent login` / `cursor-agent login`.";

interface UsageBucket {
  enabled?: boolean;
  used?: number;
  limit?: number | null;
  remaining?: number | null;
  totalPercentUsed?: number;
  autoPercentUsed?: number;
  apiPercentUsed?: number;
}

export interface UsageSummary {
  billingCycleStart?: string;
  billingCycleEnd?: string;
  membershipType?: string;
  isUnlimited?: boolean;
  individualUsage?: {
    plan?: UsageBucket;
    onDemand?: UsageBucket;
  };
  teamUsage?: {
    onDemand?: UsageBucket;
  };
}

/**
 * The included-usage period, which plans like Premium reset weekly. Unlike the
 * summary's calendar-month cycle, its percentages track what the dashboard shows.
 */
export interface CurrentPeriodUsage {
  /** Epoch milliseconds, as a string. */
  billingCycleStart?: string;
  billingCycleEnd?: string;
  enabled?: boolean;
  spendLimitUsage?: {
    individualLimit?: number | null;
    individualUsed?: number;
    individualRemaining?: number;
    limit?: number | null;
    used?: number;
    remaining?: number;
    pooledLimit?: number | null;
    pooledUsed?: number;
    pooledRemaining?: number;
    limitType?: string;
  };
  planUsage?: {
    /** Cents; when present, the dashboard's included meter is includedSpend / limit. */
    includedSpend?: number;
    limit?: number;
    remaining?: number;
    /** A weighted model metric that can diverge from the included meter. */
    totalPercentUsed?: number;
    autoPercentUsed?: number;
    apiPercentUsed?: number;
  };
}

const PLANS: Record<string, string> = {
  free: "Free",
  hobby: "Hobby",
  pro: "Pro",
  pro_plus: "Pro+",
  pro_plus_annual: "Pro+",
  ultra: "Ultra",
  business: "Business",
  enterprise: "Enterprise",
  team: "Team",
};

const usdFromCents = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Cookie user id is the JWT `sub`, or the segment after the final `|` when provider-qualified. */
export function cookieUserIdFromSub(sub: string): string | undefined {
  const id = sub.includes("|") ? sub.slice(sub.lastIndexOf("|") + 1) : sub;
  return id.length > 0 ? id : undefined;
}

function decodeJwtSub(token: string): string | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  try {
    const json = Buffer.from(payload, "base64url").toString("utf8");
    const sub = (JSON.parse(json) as { sub?: string }).sub;
    return typeof sub === "string" && sub.length > 0 ? cookieUserIdFromSub(sub) : undefined;
  } catch {
    return undefined;
  }
}

/** Cursor sometimes stores the JWT as a UTF-16LE blob; reading that as UTF-8 inserts NULs. */
export function normalizeAccessToken(raw: string | Uint8Array | Buffer): string | undefined {
  let text: string;
  if (typeof raw === "string") {
    text = raw.includes("\0") ? Buffer.from(raw, "utf8").toString("utf16le") : raw;
  } else {
    const buf = Buffer.from(raw);
    text = buf.includes(0) ? buf.toString("utf16le") : buf.toString("utf8");
  }
  text = text.replace(/\0/g, "").trim();
  return text.includes(".") ? text : undefined;
}

export function sessionCookie(accessToken: string): string | undefined {
  const sub = decodeJwtSub(accessToken);
  if (!sub) return undefined;
  return `WorkosCursorSessionToken=${encodeURIComponent(`${sub}::${accessToken}`)}`;
}

function ideStatePaths(home = homedir()): string[] {
  const relative = join("Cursor", "User", "globalStorage", "state.vscdb");
  if (platform() === "darwin") {
    return [join(home, "Library", "Application Support", relative)];
  }
  // When `home` is overridden (tests), ignore process env so the fake tree is used.
  const useEnv = home === homedir();
  if (platform() === "win32") {
    const appData = useEnv && process.env.APPDATA
      ? process.env.APPDATA
      : join(home, "AppData", "Roaming");
    return [join(appData, relative)];
  }
  const xdg = useEnv && process.env.XDG_CONFIG_HOME
    ? process.env.XDG_CONFIG_HOME
    : join(home, ".config");
  return [join(xdg, relative)];
}

function readTokenFromDb(dbPath: string): string | undefined {
  using db = new Database(dbPath, { readonly: true });
  const row = db.query("SELECT value FROM ItemTable WHERE key = ?").get(AUTH_KEY) as
    | { value: string | Uint8Array | Buffer }
    | null;
  if (!row) return undefined;
  return normalizeAccessToken(row.value);
}

/** Prefer a copy so a locked WAL (Cursor open) does not block the read. */
export async function readIdeAccessToken(home = homedir()): Promise<string | undefined> {
  for (const path of ideStatePaths(home)) {
    if (!(await Bun.file(path).exists())) continue;
    const dir = await mkdtemp(join(tmpdir(), "quota-pill-cursor-"));
    const copy = join(dir, "state.vscdb");
    try {
      await copyFile(path, copy);
      for (const suffix of ["-wal", "-shm"] as const) {
        const side = path + suffix;
        if (await Bun.file(side).exists()) {
          await copyFile(side, copy + suffix).catch(() => undefined);
        }
      }
      const token = readTokenFromDb(copy);
      if (token) return token;
    } catch {
      try {
        const token = readTokenFromDb(path);
        if (token) return token;
      } catch {
        // Try the next known path.
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return undefined;
}

async function readCliAccessToken(): Promise<string | undefined> {
  if (platform() === "darwin") {
    const res = await exec([
      "security",
      "find-generic-password",
      "-a",
      "cursor-user",
      "-s",
      "cursor-access-token",
      "-w",
    ]);
    if (res.code === 0) {
      const token = normalizeAccessToken(res.stdout.trim());
      if (token) return token;
    }
  }

  const home = homedir();
  const candidates = [
    join(home, ".cursor", "auth.json"),
    join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "cursor", "auth.json"),
  ];
  for (const path of candidates) {
    try {
      const json = (await Bun.file(path).json()) as { accessToken?: string };
      const token = json.accessToken ? normalizeAccessToken(json.accessToken) : undefined;
      if (token) return token;
    } catch {
      // Missing or unreadable file — try the next candidate.
    }
  }
  return undefined;
}

export async function resolveAccessToken(home = homedir()): Promise<string | undefined> {
  return (await readIdeAccessToken(home)) ?? (await readCliAccessToken());
}

const DAY_MS = 86_400_000;

function epochMs(value: string | undefined): Date | undefined {
  const ms = Number(value);
  return value && Number.isFinite(ms) && ms > 0 ? new Date(ms) : undefined;
}

function periodWindow(period: CurrentPeriodUsage): QuotaWindow | undefined {
  const usage = period.planUsage;
  if (!period.enabled || !usage) return undefined;
  const { includedSpend: spent, limit } = usage;
  const fromSpend = spent !== undefined && limit !== undefined && limit > 0;
  const usedPct = fromSpend ? (spent / limit) * 100 : usage.totalPercentUsed;
  if (usedPct === undefined) return undefined;
  const start = epochMs(period.billingCycleStart);
  const end = epochMs(period.billingCycleEnd);
  const days = start && end ? Math.round((end.getTime() - start.getTime()) / DAY_MS) : undefined;
  return {
    id: "plan",
    label: days === 7 ? "Week" : "Plan",
    usedPct: clampPct(usedPct),
    resetsAt: end,
    detail: fromSpend
      ? `${usdFromCents(usage.remaining ?? Math.max(0, limit - spent))}/${usdFromCents(limit)}`
      : undefined,
  };
}

function planWindow(plan: UsageBucket | undefined, resetsAt: Date | undefined): QuotaWindow | undefined {
  if (!plan?.enabled) return undefined;
  const limit = plan.limit;
  const used = plan.used;
  const remaining = plan.remaining;
  if (limit == null || limit <= 0) {
    if (plan.totalPercentUsed === undefined) return undefined;
    return {
      id: "plan",
      label: "Plan",
      usedPct: clampPct(plan.totalPercentUsed),
      resetsAt,
    };
  }
  const usedPct = plan.totalPercentUsed !== undefined
    ? clampPct(plan.totalPercentUsed)
    : used !== undefined
    ? clampPct((used / limit) * 100)
    : remaining != null
    ? clampPct(((limit - remaining) / limit) * 100)
    : undefined;
  if (usedPct === undefined) return undefined;
  const left = remaining != null ? remaining : used !== undefined ? Math.max(0, limit - used) : undefined;
  return {
    id: "plan",
    label: "Plan",
    usedPct,
    resetsAt,
    detail: left !== undefined ? `${usdFromCents(left)}/${usdFromCents(limit)}` : undefined,
  };
}

function amount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function onDemandWindow(
  bucket: UsageBucket | undefined, resetsAt: Date | undefined, allowOmittedSpend = true,
): QuotaWindow | undefined {
  if (!bucket?.enabled) return undefined;
  const { limit, used, remaining } = bucket;
  if ((used !== undefined && !amount(used)) || (remaining != null && !amount(remaining))) return undefined;
  if (!allowOmittedSpend && used === undefined && remaining == null) return undefined;
  if (limit === null) {
    if (!allowOmittedSpend && used === undefined) return undefined;
    return {
      id: "extra",
      label: "Extra",
      usedPct: null,
      resetsAt,
      detail: `${usdFromCents(used ?? 0)} spent - no limit`,
    };
  }
  if (!amount(limit) || limit === 0) return undefined;
  const spent = used ?? (remaining != null ? Math.max(0, limit - remaining) : 0);
  const left = amount(remaining) ? remaining : Math.max(0, limit - spent);
  return {
    id: "extra",
    label: "Extra",
    usedPct: clampPct((spent / limit) * 100),
    resetsAt,
    detail: `${usdFromCents(left)}/${usdFromCents(limit)}`,
  };
}

function extraWindow(
  summary: UsageSummary, period: CurrentPeriodUsage, resetsAt: Date | undefined,
): QuotaWindow | undefined {
  const individual = summary.individualUsage?.onDemand;
  const team = summary.teamUsage?.onDemand;
  // An explicit summary cap of zero is authoritative over stale period values.
  if (individual?.enabled && individual.limit === 0) return undefined;
  const usage = period.spendLimitUsage;
  const type = usage?.limitType;
  const pooled = type === "team" || type === "pooled";
  const individualType = type === "individual";
  const individualAllowed = individual?.enabled !== false;
  const teamAllowed = team?.enabled !== false && !(team?.enabled && team.limit === 0);
  const periodResetsAt = epochMs(period.billingCycleEnd) ?? resetsAt;
  const periodBudgetWindow = (limit: UsageBucket["limit"], used?: number, remaining?: number) =>
    onDemandWindow({ enabled: true, limit, used, remaining }, periodResetsAt, false);
  // Keep each namespace intact. Generic fields only inherit scope from limitType.
  const generic = () => periodBudgetWindow(usage?.limit, usage?.used, usage?.remaining);
  if (individualAllowed) {
    const window = onDemandWindow(individual, resetsAt)
      ?? (!pooled ? periodBudgetWindow(usage?.individualLimit, usage?.individualUsed, usage?.individualRemaining) : undefined)
      ?? (individualType ? generic() : undefined);
    if (window) return window;
    if (!pooled && (usage?.individualLimit === 0 || individualType && usage?.limit === 0)) return undefined;
  }
  if (teamAllowed) {
    const window = onDemandWindow(team, resetsAt)
      ?? periodBudgetWindow(usage?.pooledLimit, usage?.pooledUsed, usage?.pooledRemaining)
      ?? (pooled ? generic() : undefined);
    if (window) return window;
  }
  // Without a scope, generic data must not override an explicit disablement.
  return !pooled && !individualType && individualAllowed && teamAllowed ? generic() : undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Connect JSON may encode int64 as decimal strings. Reject lossy or coerced values. */
function int64(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

interface CreditBalance {
  total: number;
  remaining: number;
}

function grantsBalance(response: unknown, now: Date): CreditBalance | undefined {
  if (!record(response) || !Array.isArray(response.grants)) return undefined;
  let total = 0;
  let remaining = 0;
  for (const grant of response.grants) {
    if (!record(grant)) continue;
    const cap = int64(grant.totalCents);
    // Proto3 JSON can omit a scalar int64 whose value is zero.
    const left = grant.remainingCents === undefined ? 0 : int64(grant.remainingCents);
    const nonExpiring = grant.expiresAtMs === undefined || grant.expiresAtMs === null;
    const expiry = int64(grant.expiresAtMs);
    if (cap === undefined || cap === 0 || left === undefined || left > cap) continue;
    if (!nonExpiring && (expiry === undefined || expiry <= now.getTime() || expiry > 8.64e15)) continue;
    if (!Number.isSafeInteger(total + cap) || !Number.isSafeInteger(remaining + left)) continue;
    total += cap;
    remaining += left;
  }
  if (!total) return undefined;
  return { total, remaining };
}

function prepaidBalance(response: unknown): CreditBalance | undefined {
  if (!record(response)) return undefined;
  const total = int64(response.fundedCents);
  if (total === undefined || total === 0) return undefined;
  const spent = int64(response.spentCents);
  // Proto3 may omit zero available credit; require spend evidence before inferring exhaustion.
  const remaining = response.availableCents === undefined && spent !== undefined && spent >= total
    ? 0 : int64(response.availableCents);
  if (remaining === undefined || remaining > total) return undefined;
  return { total, remaining };
}

function creditsWindow(prepaid: unknown, grants: unknown, now: Date): QuotaWindow | undefined {
  const purchased = prepaidBalance(prepaid);
  const granted = grantsBalance(grants, now);
  let balance = purchased ?? granted;
  if (!balance) return undefined;
  // Assume prepaid and granted credit do not overlap; unverified on an account holding both.
  if (purchased && granted) {
    const total = purchased.total + granted.total;
    const remaining = purchased.remaining + granted.remaining;
    // Keep the purchased source if the combined amounts would lose integer precision.
    if ([total, remaining].every(Number.isSafeInteger)) balance = { total, remaining };
  }
  return {
    id: "credits",
    label: "Credits",
    usedPct: clampPct((1 - balance.remaining / balance.total) * 100),
    creditBalance: true,
    detail: `${usdFromCents(balance.remaining)}/${usdFromCents(balance.total)}`,
  };
}

/** Amounts in the summary are cents. */
export function parseCursor({ summary, period, grants, prepaid, now = new Date() }: {
  summary: UsageSummary; period: CurrentPeriodUsage; grants?: unknown; prepaid?: unknown; now?: Date;
}) {
  const planName = summary.membershipType
    ? PLANS[summary.membershipType] ?? titleCase(summary.membershipType)
    : undefined;

  const resetsAt = summary.billingCycleEnd ? new Date(summary.billingCycleEnd) : undefined;
  const windows: QuotaWindow[] = [];
  const plan = summary.isUnlimited ? undefined : periodWindow(period) ?? planWindow(summary.individualUsage?.plan, resetsAt);
  if (plan) windows.push(plan);

  const extra = extraWindow(summary, period, resetsAt);
  if (extra) windows.push(extra);

  const credits = creditsWindow(prepaid, grants, now);
  if (credits) windows.push(credits);
  return {
    status: "ok" as const,
    plan: planName,
    windows,
    ...(summary.isUnlimited ? { message: "Unlimited plan." } : {}),
  };
}

function titleCase(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

async function fetchCursor<T>(url: string, cookie: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { Cookie: cookie, Accept: "application/json", ...init.headers },
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401 || res.status === 403) {
    throw new UnavailableError("Cursor session expired. Sign in to the Cursor IDE again.");
  }
  if (res.status >= 300 && res.status < 400) {
    throw new UnavailableError("Cursor session was rejected. Sign in to the Cursor IDE again.");
  }
  if (!res.ok) {
    throw new Error(`Cursor ${new URL(url).pathname} returned HTTP ${res.status}.`);
  }
  return (await res.json()) as T;
}

export function fetchUsageSummary(cookie: string): Promise<UsageSummary> {
  return fetchCursor(USAGE_SUMMARY_URL, cookie);
}

function errorClass(error: unknown): string {
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof DOMException && error.name === "TimeoutError") return "TimeoutError";
  if (error instanceof DOMException && error.name === "AbortError") return "AbortError";
  return error instanceof Error ? "Error" : "UnknownError";
}

/** Log only fixed outcomes and error classes, never response values or request options. */
async function fetchSupplemental<T>(
  request: "current-period" | "GetCreditGrantsBalance" | "GetUserPrepaidBilling",
  url: string,
  init: RequestInit,
  outcome: (value: T) => string,
): Promise<T> {
  const debug = process.env.QUOTA_PILL_DEBUG === "1";
  let status: number | undefined;
  let httpError = false;
  const diagnose = (result: () => string, error: string | null) => {
    if (!debug) return;
    try {
      process.stderr.write(`[quota-pill:cursor] ${JSON.stringify({
        request, status: status ?? null, errorClass: error, outcome: result(),
      })}\n`);
    } catch {
      // Diagnostics must never discard a response or replace a request error.
    }
  };
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(8000) });
    status = response.status;
    if (!response.ok) {
      httpError = true;
      throw new Error("Cursor supplemental request unavailable.");
    }
    const value = (await response.json()) as T;
    diagnose(() => outcome(value), null);
    return value;
  } catch (error) {
    diagnose(() => "dropped", httpError ? "HttpError" : errorClass(error));
    throw error;
  }
}

/** A dashboard endpoint: it answers 403 without a same-site Origin. */
export async function fetchCurrentPeriodUsage(cookie: string): Promise<CurrentPeriodUsage> {
  const period = await fetchSupplemental<CurrentPeriodUsage>("current-period", CURRENT_PERIOD_URL, {
    method: "POST",
    headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json", Origin: ORIGIN },
    body: "{}",
  }, value => {
    if (!record(value)) return "no-row:invalid-period";
    if (periodWindow(value)) return "row:plan";
    if (extraWindow({}, value, undefined)) return "row:extra";
    return "no-row:no-usable-period-usage";
  });
  return record(period) ? period : {};
}

function connectRequest(accessToken: string): RequestInit {
  return {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json",
      "Connect-Protocol-Version": "1" },
    body: "{}",
  };
}

/** Use the raw token only at fixed Cursor URLs; never follow redirects. */
async function fetchCreditGrants(accessToken: string, now: Date): Promise<unknown> {
  return fetchSupplemental("GetCreditGrantsBalance", CREDIT_GRANTS_URL, connectRequest(accessToken), grants => {
    if (!record(grants) || !Array.isArray(grants.grants)) return "no-row:missing-or-invalid-grants";
    if (!grants.grants.length) return "no-row:no-grants";
    return grantsBalance(grants, now) ? "row:credits" : "no-row:no-valid-active-grants";
  });
}

function fetchPrepaidBilling(accessToken: string): Promise<unknown> {
  return fetchSupplemental("GetUserPrepaidBilling", PREPAID_URL, connectRequest(accessToken), prepaid =>
    prepaidBalance(prepaid) ? "row:credits" : "no-row:no-valid-prepaid-balance");
}

/** Supplemental requests fail independently, preserving the summary report. */
export async function collectCursor(cookie: string, accessToken: string, now = new Date()) {
  const [summary, period, grants, prepaid] = await Promise.all([
    fetchUsageSummary(cookie),
    fetchCurrentPeriodUsage(cookie).catch((): CurrentPeriodUsage => ({})),
    fetchCreditGrants(accessToken, now).catch(() => undefined),
    fetchPrepaidBilling(accessToken).catch(() => undefined),
  ]);
  return parseCursor({ summary, period, grants, prepaid, now });
}

export const cursor: Adapter = {
  harness: "cursor",
  name: "Cursor",
  short: "CU",
  async collect(now) {
    const token = await resolveAccessToken();
    if (!token) throw new UnavailableError(NO_SESSION);
    const cookie = sessionCookie(token);
    if (!cookie) throw new UnavailableError(NO_SESSION);
    return collectCursor(cookie, token, now);
  },
};
