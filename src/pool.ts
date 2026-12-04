// WorkBuddy account pool: decide who serves a request and remember what failed.
//
// Two responsibilities live here, both deliberately free of the plugin context
// where possible so the ranking contract is unit-testable:
//   1. rank/pick an account from a read-only quota snapshot (pure),
//   2. resolve every connected account and persist non-secret cooldown state.
//
// The pool NEVER writes tokens to disk and NEVER mutates the host's active
// credential. It injects a chosen account's token into the request it builds.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./auth.js";
import {
  POOL_AT_RISK_WINDOW_MS,
  POOL_DEFAULT_COOLDOWN_MS,
  POOL_QUOTA_TTL_MS,
  POOL_STORE_NAME,
  type WBRegion,
} from "./constants.js";
import { writeJsonAtomic } from "./env-helpers.js";
import { errorMessage, logPlugin } from "./log.js";
import { fetchQuota } from "./quota.js";

export type PoolStatus = "ok" | "out-of-credit" | "rate-limited" | "rejected";

export type PoolAccount = {
  credentialID: string;
  label: string;
  method: string;
  token: string;
  userID?: string;
  baseUrl?: string;
  tokenExpiresAtMs: number;
  /** Remaining credits, or -1 when not yet read (ranks last, still usable). */
  remain: number;
  soonestExpiryMs: number;
  checkedAtMs: number;
};

export type PoolAccountState = {
  status: PoolStatus;
  retryAtMs: number;
  remain: number;
  soonestExpiryMs: number;
  checkedAtMs: number;
  lastErrorKind?: string;
};

export type PoolState = {
  version: number;
  exclude: string[];
  order: string[];
  accounts: Record<string, PoolAccountState>;
};

export function emptyState(): PoolState {
  return { version: 1, exclude: [], order: [], accounts: {} };
}

/**
 * Failover is limited to failures the upstream rejects BEFORE inference, so a
 * replay cannot be billed twice. `model_blocked` is included because model
 * entitlements differ per account; `queue_busy`/`server`/auth are excluded
 * because every account hits the same wall.
 */
const FAILOVER: ReadonlySet<string> = new Set([
  "credit_exhausted",
  "rate_limited",
  "model_rate_limited",
  "model_blocked",
]);

export function failoverKinds(): ReadonlySet<string> {
  return FAILOVER;
}

export function typeOfKind(kind: string): PoolStatus | undefined {
  if (kind === "credit_exhausted") return "out-of-credit";
  if (kind === "rate_limited" || kind === "model_rate_limited") return "rate-limited";
  if (kind === "model_blocked") return "rejected";
  return undefined;
}

type Effective = { remain: number; soonest: number };

/** Live quota when read this process; otherwise the cached state value. */
function effective(a: PoolAccount, s: PoolState): Effective {
  const st = s.accounts[a.credentialID];
  return {
    remain: a.remain >= 0 ? a.remain : (st?.remain ?? -1),
    soonest: a.soonestExpiryMs > 0 ? a.soonestExpiryMs : (st?.soonestExpiryMs ?? 0),
  };
}

function isUsable(a: PoolAccount, s: PoolState, now: number): boolean {
  if (s.exclude.includes(a.credentialID)) return false;
  const st = s.accounts[a.credentialID];
  if (st && st.retryAtMs > now) return false;
  return effective(a, s).remain !== 0;
}

function atRisk(a: PoolAccount, s: PoolState, now: number): boolean {
  const { remain, soonest } = effective(a, s);
  return remain > 0 && soonest > 0 && soonest - now <= POOL_AT_RISK_WINDOW_MS;
}

/**
 * Total order (DSH parity): usable first, then credits expiring soonest, then
 * higher balance, then fresher token, then manual order, then credential id.
 */
export function rankAccounts(accounts: PoolAccount[], s: PoolState, now: number): PoolAccount[] {
  const orderIndex = new Map(s.order.map((id, i) => [id, i]));
  return [...accounts].sort((l, r) => {
    const lu = isUsable(l, s, now);
    const ru = isUsable(r, s, now);
    if (lu !== ru) return lu ? -1 : 1;
    const la = atRisk(l, s, now);
    const ra = atRisk(r, s, now);
    if (la !== ra) return la ? -1 : 1;
    const le = effective(l, s);
    const re = effective(r, s);
    if (la && ra && le.soonest !== re.soonest) return le.soonest - re.soonest;
    if (le.remain !== re.remain) return re.remain - le.remain;
    if (l.tokenExpiresAtMs !== r.tokenExpiresAtMs) return r.tokenExpiresAtMs - l.tokenExpiresAtMs;
    const li = orderIndex.get(l.credentialID) ?? Number.POSITIVE_INFINITY;
    const ri = orderIndex.get(r.credentialID) ?? Number.POSITIVE_INFINITY;
    if (li !== ri) return li - ri;
    if (l.credentialID < r.credentialID) return -1;
    if (l.credentialID > r.credentialID) return 1;
    return 0;
  });
}

export function pickAccount(
  accounts: PoolAccount[],
  s: PoolState,
  now: number,
): PoolAccount | undefined {
  return rankAccounts(accounts, s, now).find((a) => isUsable(a, s, now));
}

export function recordFailure(
  s: PoolState,
  credentialID: string,
  kind: string,
  now: number,
  resetAtMs = 0,
): void {
  const status = typeOfKind(kind) ?? "ok";
  const retryAtMs = resetAtMs > now ? resetAtMs : now + POOL_DEFAULT_COOLDOWN_MS;
  s.accounts[credentialID] = {
    ...(s.accounts[credentialID] ?? { remain: -1, soonestExpiryMs: 0, checkedAtMs: 0 }),
    status,
    retryAtMs,
    lastErrorKind: kind,
  };
}

export function applyQuota(
  s: PoolState,
  credentialID: string,
  q: { remain: number; soonestExpiryMs: number },
  now: number,
): void {
  const prev = s.accounts[credentialID];
  // A quota read only reflects the credit axis. Do not let it clear a cooldown
  // written by a recent account-shaped failure (rate limit, model blocked),
  // or that account is retried on the very next request.
  const stillCooling = prev !== undefined && prev.retryAtMs > now;
  s.accounts[credentialID] = {
    ...(prev ?? { status: "ok" as PoolStatus, retryAtMs: 0 as number }),
    status: q.remain === 0 ? "out-of-credit" : stillCooling ? prev.status : "ok",
    remain: q.remain,
    soonestExpiryMs: q.soonestExpiryMs,
    checkedAtMs: now,
    retryAtMs: stillCooling ? prev.retryAtMs : 0,
  };
}

// --- resolution + persistence -------------------------------------------------

interface IntegrationLike {
  get(input: { integrationID: string }): Promise<{ data: { connections?: Array<unknown> } }>;
  connection: {
    resolve(
      conn: unknown,
    ): Promise<
      | { type?: string; key?: string; access?: string; expires?: number; metadata?: unknown }
      | undefined
    >;
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function resolvePoolAccounts(
  ctx: { integration: unknown },
  providerID: string,
): Promise<PoolAccount[]> {
  const integration = ctx.integration as IntegrationLike;
  const info = await integration.get({ integrationID: providerID });
  const out: PoolAccount[] = [];
  for (const raw of info.data.connections ?? []) {
    const conn = asRecord(raw);
    if (conn?.type !== "credential") continue;
    const value = await integration.connection.resolve(raw).catch(() => undefined);
    if (!value) continue;
    const meta = asRecord(value.metadata) ?? {};
    // A "key" credential stores the pipe-joined `token|uid|base` triple in
    // `key` (that is the form the key method accepts); split it the same way
    // credentialToOptions does, so the pool reads a bare token.
    let token = value.key || value.access || "";
    let keyUid: string | undefined;
    let keyBase: string | undefined;
    if (value.key && (value.type === "key" || !value.access)) {
      const [t, u, b] = value.key.split("|");
      token = t || "";
      keyUid = u || undefined;
      keyBase = b || undefined;
    }
    if (!token) continue;
    out.push({
      credentialID: String(conn.id ?? ""),
      label: String(conn.label ?? conn.id ?? "account"),
      method: String(conn.method ?? value.type ?? ""),
      token,
      userID: (typeof meta.userID === "string" ? meta.userID : undefined) ?? keyUid,
      baseUrl: (typeof meta.baseUrl === "string" ? meta.baseUrl : undefined) ?? keyBase,
      tokenExpiresAtMs: typeof value.expires === "number" ? value.expires : 0,
      remain: -1,
      soonestExpiryMs: 0,
      checkedAtMs: 0,
    });
  }
  return out;
}

export function loadState(dir = configDir()): PoolState {
  try {
    const parsed = JSON.parse(
      readFileSync(join(dir, POOL_STORE_NAME), "utf8"),
    ) as Partial<PoolState>;
    const accounts = asRecord(parsed.accounts) as Record<string, PoolAccountState> | undefined;
    return {
      version: 1,
      exclude: Array.isArray(parsed.exclude) ? parsed.exclude.map(String) : [],
      order: Array.isArray(parsed.order) ? parsed.order.map(String) : [],
      accounts: accounts ?? {},
    };
  } catch {
    return emptyState();
  }
}

export function saveState(s: PoolState, dir = configDir()): void {
  writeJsonAtomic(join(dir, POOL_STORE_NAME), s);
}

/**
 * Read quota for every stale account (read-only, spends no credits) and fold
 * the result into the state. Folding also updates the in-memory accounts so the
 * same call can rank immediately.
 */
export async function refreshQuotas(
  accounts: PoolAccount[],
  s: PoolState,
  region: WBRegion,
  now: number,
  force = false,
): Promise<void> {
  await Promise.all(
    accounts.map(async (a) => {
      const cached = s.accounts[a.credentialID];
      if (cached && cached.checkedAtMs !== 0) {
        a.remain = cached.remain;
        a.soonestExpiryMs = cached.soonestExpiryMs;
        a.checkedAtMs = cached.checkedAtMs;
      }
      if (!force && a.checkedAtMs !== 0 && now - a.checkedAtMs < POOL_QUOTA_TTL_MS) return;
      try {
        const report = await fetchQuota(region, {
          apiKey: a.token,
          userID: a.userID,
          baseUrl: a.baseUrl,
        });
        if (!report.ok) return;
        applyQuota(
          s,
          a.credentialID,
          { remain: report.totalRemain, soonestExpiryMs: report.soonestExpiryMs },
          now,
        );
        a.remain = report.totalRemain;
        a.soonestExpiryMs = report.soonestExpiryMs;
        a.checkedAtMs = now;
      } catch (error) {
        logPlugin(`pool: quota read failed for ${a.credentialID} (${errorMessage(error)})`);
      }
    }),
  );
}
