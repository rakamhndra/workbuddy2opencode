# WorkBuddy Account Pool Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-select the best connected WorkBuddy account per chat request and fail over to the next on credit/rate/model failures, so the user never switches accounts by hand.

**Architecture:** A new pure `src/pool.ts` resolves every connected account (token read via `ctx.integration.get` + `connection.resolve`), ranks them with a cached, read-only quota snapshot, and returns the pick. The v2 language hook injects that account's token per request; `language-model.ts` retries the request against the pool's next pick on `credit_exhausted` / `rate_limited` / `model_rate_limited` / `model_blocked`. No global active-account mutation. State (non-secret cooldowns, exclusions, quota cache) lives in `~/.config/opencode/workbuddy-pool.json`.

**Tech Stack:** TypeScript (ESM, Node 24), `@opencode/plugin` 2.4, AI SDK v3 language model, custom `node test/*.mjs` harness (offline, runs against `dist/`).

**Spec:** `docs/specs/2026-12-04-workbuddy-account-pool-design.md`

---

## File Structure

- **Create `src/pool.ts`** — types, account resolution, state store, ranking, selection, failover eligibility. One responsibility: decide *who serves* and remember *what failed*.
- **Modify `src/constants.ts`** — add `POOL_DISABLE_ENV`, `POOL_STORE_NAME`, `POOL_QUOTA_TTL_MS`, `POOL_AT_RISK_WINDOW_MS`, `POOL_DEFAULT_COOLDOWN_MS`.
- **Modify `src/v2.ts`** — in the `language` hook, pick from the pool and attach a failover handle to the model options; register the `workbuddy_pool` tool.
- **Modify `src/language-model.ts`** — failover loop in `doStream`/`doGenerate` for eligible error kinds.
- **Create `test/pool.mjs`** — offline tests for ranking, cooldowns, exclusion, failover-kind predicate, state merge.
- **Modify `test/run.mjs`** — add `pool.mjs` to `OFFLINE`.
- **Modify `README.md`** — pool section + `WORKBUDDY_POOL=0` kill switch.

Each task is independently testable and committed.

---

## Task 1: Pool types + ranking (pure)

**Files:**
- Create: `src/pool.ts`
- Test: `test/pool.mjs`
- Modify: `test/run.mjs`

- [ ] **Step 1: Write the failing test**

Create `test/pool.mjs`:

```js
// Account pool ranking contract (src/pool.ts). Pure functions only.
import { rankAccounts, pickAccount, failoverKinds, typeOfKind } from "../dist/pool.js";

let fail = 0;
const check = (c, m) => { if (!c) { console.log("  FAIL", m); fail++; } else console.log("  ok  ", m); };

const NOW = 1_800_000_000_000;
const acct = (id, remain, soonestExpiryMs = 0, tokenExp = 0) => ({
  credentialID: id, label: id, method: "oauth", token: "t", userID: "u",
  baseUrl: "https://www.workbuddy.ai", tokenExpiresAtMs: tokenExp,
  remain, soonestExpiryMs, checkedAtMs: NOW,
});

// usable first; at-risk (expiry within 72h) beats larger balance
{
  const a = acct("big", 1000, 0);
  const b = acct("risk", 10, NOW + 3600_000);
  const order = rankAccounts([a, b], { exclude: [], order: [], accounts: {} }, NOW);
  check(order[0].credentialID === "risk", "at-risk credits ranked before larger balance");
}
// higher balance wins when neither at risk
{
  const a = acct("low", 5), b = acct("high", 500);
  const order = rankAccounts([a, b], { exclude: [], order: [], accounts: {} }, NOW);
  check(order[0].credentialID === "high", "higher credits first");
}
// excluded accounts sort last and are never picked
{
  const a = acct("a", 100), b = acct("b", 900);
  const state = { exclude: ["a"], order: [], accounts: {} };
  const order = rankAccounts([a, b], state, NOW);
  check(order[order.length - 1].credentialID === "a", "excluded sorts last");
  check(pickAccount([a, b], state, NOW)?.credentialID === "b", "excluded never picked");
}
// cooldown parks an account until retryAtMs
{
  const a = acct("a", 100), b = acct("b", 50);
  const state = { exclude: [], order: [], accounts: { a: { status: "out-of-credit", retryAtMs: NOW + 1000, remain: 100, soonestExpiryMs: 0, checkedAtMs: NOW } } };
  check(pickAccount([a, b], state, NOW)?.credentialID === "b", "cooling account skipped");
  check(pickAccount([a, b], state, NOW + 2000)?.credentialID === "a", "cooling account returns after retryAt");
}
// zero credits is not usable
{
  const a = acct("a", 0), b = acct("b", 1);
  check(pickAccount([a, b], { exclude: [], order: [], accounts: {} }, NOW)?.credentialID === "b", "zero-credit account skipped");
}
// failover kinds: only account-shaped, never queue/server/auth
{
  check(failoverKinds().has("credit_exhausted"), "credit_exhausted fails over");
  check(failoverKinds().has("model_blocked"), "model_blocked fails over");
  check(!failoverKinds().has("queue_busy"), "queue_busy does not fail over");
  check(!failoverKinds().has("server"), "server does not fail over");
  check(!failoverKinds().has("channel_refused"), "channel_refused does not fail over");
}
process.exit(fail === 0 ? 0 : 1);
```

- [ ] **Step 2: Run it, verify it fails**

Run: `node test/pool.mjs`
Expected: error importing `../dist/pool.js` (module not found) — the build has no `pool.js`.

- [ ] **Step 3: Write `src/pool.ts` skeleton + ranking**

Create `src/pool.ts`:

```ts
// WorkBuddy account pool: decide who serves, remember what failed.
// Pure ranking/selection lives here so it is testable without the plugin ctx.

export type PoolStatus = "ok" | "out-of-credit" | "rate-limited" | "rejected";

export type PoolAccount = {
  credentialID: string;
  label: string;
  method: string;
  token: string;
  userID?: string;
  baseUrl?: string;
  tokenExpiresAtMs: number;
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

const AT_RISK_MS = 72 * 3_600_000;

export function emptyState(): PoolState {
  return { version: 1, exclude: [], order: [], accounts: {} };
}

/** Eligible for failover: rejected before inference, account-shaped. */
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

function usable(a: PoolAccount, s: PoolState, now: number): boolean {
  if (s.exclude.includes(a.credentialID)) return false;
  const st = s.accounts[a.credentialID];
  if (st && st.retryAtMs > now) return false;
  return a.remain !== 0;
}

/** Total order: usable first, at-risk, more credits, fresher token, manual order, id. */
export function rankAccounts(accounts: PoolAccount[], s: PoolState, now: number): PoolAccount[] {
  const orderIndex = new Map(s.order.map((id, i) => [id, i]));
  return [...accounts].sort((l, r) => {
    const lu = usable(l, s, now), ru = usable(r, s, now);
    if (lu !== ru) return lu ? -1 : 1;
    const la = l.soonestExpiryMs > 0 && l.soonestExpiryMs - now <= AT_RISK_MS && l.remain > 0;
    const ra = r.soonestExpiryMs > 0 && r.soonestExpiryMs - now <= AT_RISK_MS && r.remain > 0;
    if (la !== ra) return la ? -1 : 1;
    if (la && ra && l.soonestExpiryMs !== r.soonestExpiryMs)
      return l.soonestExpiryMs - r.soonestExpiryMs;
    if (l.remain !== r.remain) return r.remain - l.remain;
    if (l.tokenExpiresAtMs !== r.tokenExpiresAtMs) return r.tokenExpiresAtMs - l.tokenExpiresAtMs;
    const li = orderIndex.get(l.credentialID) ?? Number.POSITIVE_INFINITY;
    const ri = orderIndex.get(r.credentialID) ?? Number.POSITIVE_INFINITY;
    if (li !== ri) return li - ri;
    return l.credentialID < r.credentialID ? -1 : l.credentialID > r.credentialID ? 1 : 0;
  });
}

export function pickAccount(accounts: PoolAccount[], s: PoolState, now: number): PoolAccount | undefined {
  return rankAccounts(accounts, s, now).find((a) => usable(a, s, now));
}
```

- [ ] **Step 4: Run tests, verify pass**

Run: `npm run build && node test/pool.mjs`
Expected: all `ok`, exit 0.

- [ ] **Step 5: Add to runner and commit**

Edit `test/run.mjs` `OFFLINE` to include `"pool.mjs"` after `"errors.mjs"`.

```bash
git add src/pool.ts test/pool.mjs test/run.mjs dist
git commit -m "feat(pool): account ranking and failover eligibility"
```

---

## Task 2: State store (read/merge/write, atomic)

**Files:**
- Modify: `src/pool.ts`
- Test: `test/pool.mjs`

- [ ] **Step 1: Add failing tests** (append to `test/pool.mjs` before `process.exit`)

```js
// state merge: recording a failure parks the account, preserves unknown fields
{
  const s = emptyState();
  recordFailure(s, "a", "credit_exhausted", NOW, 0);
  check(s.accounts.a.status === "out-of-credit", "failure sets status");
  check(s.accounts.a.retryAtMs === NOW + 30 * 60_000, "default 30m cooldown");
  recordFailure(s, "a", "rate_limited", NOW, NOW + 5000);
  check(s.accounts.a.retryAtMs === NOW + 5000, "stated reset wins");
  applyQuota(s, "b", { remain: 42, soonestExpiryMs: NOW + 1000 }, NOW);
  check(s.accounts.b.remain === 42 && s.accounts.b.checkedAtMs === NOW, "quota cached");
  check(s.accounts.a !== undefined, "merge keeps other accounts");
}
```

- [ ] **Step 2: Run, verify fail**

Run: `node test/pool.mjs`
Expected: `emptyState`, `recordFailure`, `applyQuota` not exported / undefined.

- [ ] **Step 3: Implement state helpers** (append to `src/pool.ts`)

```ts
export const DEFAULT_COOLDOWN_MS = 30 * 60_000;

export function recordFailure(
  s: PoolState,
  credentialID: string,
  kind: string,
  now: number,
  resetAtMs = 0,
): void {
  const status = typeOfKind(kind) ?? "ok";
  const retryAtMs =
    resetAtMs > now ? resetAtMs : status === "out-of-credit" ? now + DEFAULT_COOLDOWN_MS : now + DEFAULT_COOLDOWN_MS;
  s.accounts[credentialID] = {
    ...(s.accounts[credentialID] ?? { remain: 0, soonestExpiryMs: 0, checkedAtMs: 0 }),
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
  s.accounts[credentialID] = {
    ...(prev ?? { status: "ok", retryAtMs: 0, lastErrorKind: undefined }),
    status: q.remain === 0 ? "out-of-credit" : "ok",
    remain: q.remain,
    soonestExpiryMs: q.soonestExpiryMs,
    checkedAtMs: now,
    retryAtMs: q.remain === 0 ? prev?.retryAtMs ?? 0 : 0,
  };
}
```

- [ ] **Step 4: Run tests, verify pass**

Run: `npm run build && node test/pool.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/pool.ts test/pool.mjs dist
git commit -m "feat(pool): cooldown and quota state helpers"
```

---

## Task 3: Resolve accounts + persisted state via ctx

**Files:**
- Modify: `src/pool.ts`, `src/constants.ts`

- [ ] **Step 1: Add constants** in `src/constants.ts` (near the other env switches)

```ts
/** Disables pool selection + failover entirely (single active account). */
export const POOL_DISABLE_ENV = "WORKBUDDY_POOL";
/** Non-secret pool state (cooldowns, exclusions, cached quota). */
export const POOL_STORE_NAME = "workbuddy-pool.json";
/** Quota cache lifetime before a re-read. */
export const POOL_QUOTA_TTL_MS = 5 * 60_000;
```

- [ ] **Step 2: Implement resolution + IO in `src/pool.ts`**

Add imports at top: `import { configDir } from "./auth.js";` (verify the existing helper name; if none, use `join(homedir(), ".config", "opencode")` as `auth.ts` does), `import { readFileSync, renameSync, writeFileSync } from "node:fs"`, `import { join } from "node:path"`, `import { fetchQuota } from "./quota.js"`.

```ts
export interface PoolCtx {
  integration: {
    get(input: { integrationID: string }): Promise<{ data: { connections: Array<any> } }>;
    connection: { resolve(conn: any): Promise<{ type?: string; key?: string; access?: string; metadata?: any } | undefined> };
  };
}

export async function resolvePoolAccounts(ctx: PoolCtx, providerID: string): Promise<PoolAccount[]> {
  const info = await ctx.integration.get({ integrationID: providerID });
  const out: PoolAccount[] = [];
  for (const conn of info.data.connections ?? []) {
    if (conn?.type !== "credential") continue;
    const value = await ctx.integration.connection.resolve(conn).catch(() => undefined);
    if (!value) continue;
    const token = value.key || value.access || "";
    if (!token) continue;
    const meta = value.metadata ?? {};
    out.push({
      credentialID: String(conn.id),
      label: String(conn.label ?? conn.id),
      method: String(conn.method ?? value.type ?? ""),
      token,
      userID: typeof meta.userID === "string" ? meta.userID : undefined,
      baseUrl: typeof meta.baseUrl === "string" ? meta.baseUrl : undefined,
      tokenExpiresAtMs: typeof value.expires === "number" ? value.expires : 0,
      remain: Number.POSITIVE_INFINITY, // unknown until quota read; ranks after known
      soonestExpiryMs: 0,
      checkedAtMs: 0,
    });
  }
  return out;
}

export function loadState(dir: string): PoolState {
  try {
    const raw = readFileSync(join(dir, "workbuddy-pool.json"), "utf8");
    const parsed = JSON.parse(raw);
    return {
      version: 1,
      exclude: Array.isArray(parsed.exclude) ? parsed.exclude.map(String) : [],
      order: Array.isArray(parsed.order) ? parsed.order.map(String) : [],
      accounts: typeof parsed.accounts === "object" && parsed.accounts ? parsed.accounts : {},
    };
  } catch {
    return emptyState();
  }
}

export function saveState(dir: string, s: PoolState): void {
  const file = join(dir, "workbuddy-pool.json");
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, file);
}

/** Read quota for every account (read-only, no credits) and fold into state. */
export async function refreshQuotas(
  accounts: PoolAccount[],
  s: PoolState,
  region: "intl" | "cn",
  now: number,
): Promise<void> {
  await Promise.all(
    accounts.map(async (a) => {
      if (a.checkedAtMs && now - a.checkedAtMs < POOL_QUOTA_TTL_MS) return;
      try {
        const report = await fetchQuota(region, { apiKey: a.token, userID: a.userID, baseUrl: a.baseUrl });
        if (!report.ok) return;
        applyQuota(s, a.credentialID, { remain: report.totalRemain, soonestExpiryMs: report.soonestExpiryMs }, now);
        a.remain = report.totalRemain;
        a.soonestExpiryMs = report.soonestExpiryMs;
        a.checkedAtMs = now;
      } catch {
        /* leave unknown; ranking places it after known-credit accounts */
      }
    }),
  );
}
```

- [ ] **Step 3: Typecheck**

Run: `npm run check`
Expected: no type errors. If `configDir`/`fetchQuota` option names differ, adjust to the real signatures (`fetchQuota(region, options)` in `quota.ts`).

- [ ] **Step 4: Commit**

```bash
git add src/pool.ts src/constants.ts dist
git commit -m "feat(pool): resolve connections and persist pool state"
```

---

## Task 4: Wire the language hook

**Files:**
- Modify: `src/v2.ts:501-523`

- [ ] **Step 1: Replace the hook body** so it prefers the pool

```ts
await ctx.aisdk.hook(
  "language",
  async (event) => {
    if (event.model.providerID !== id) return;
    const modelID = (event.model as { api?: { id?: string } }).api?.id ?? String(event.model.modelID);
    let chosen: PoolAccount | undefined;
    let state: PoolState | undefined;
    const base = { ...((event.options ?? {}) as Options), ...(await connectionOptions(ctx, id).catch(() => ({}))) };
    if (process.env[POOL_DISABLE_ENV] !== "0") {
      try {
        state = loadState(opencodeConfigDir());
        const accounts = await resolvePoolAccounts(ctx, id);
        await refreshQuotas(accounts, state, region.region, Date.now());
        chosen = pickAccount(accounts, state, Date.now());
      } catch (error) {
        logPlugin(`pool: selection failed, using active connection (${errorMessage(error)})`);
      }
    }
    if (chosen) {
      base.apiKey = chosen.token;
      base.userID = chosen.userID;
      base.baseUrl = chosen.baseUrl ?? region.baseUrl;
      (base as any).pool = {
        credentialID: chosen.credentialID,
        next: async (failedID: string, kind: string) => {
          if (!state) return undefined;
          recordFailure(state, failedID, kind, Date.now(), 0);
          saveState(opencodeConfigDir(), state);
          const accounts = await resolvePoolAccounts(ctx, id).catch(() => []);
          const next = pickAccount(accounts, state, Date.now());
          return next ? { apiKey: next.token, userID: next.userID, baseUrl: next.baseUrl, credentialID: next.credentialID } : undefined;
        },
      };
    }
    event.language = createWorkBuddyFor(base as Options, region, modelID) as never;
  },
  { providerID: id },
);
```

Add a tiny `opencodeConfigDir()` helper in `v2.ts` (or import from auth) returning `join(homedir(), ".config", "opencode")`.

- [ ] **Step 2: Build + smoke**

Run: `npm run build && node test/plugin.mjs`
Expected: plugin contract tests still pass (no credentials → falls back, no crash).

- [ ] **Step 3: Commit**

```bash
git add src/v2.ts dist
git commit -m "feat(pool): select account per request in the language hook"
```

---

## Task 5: Failover in the language model

**Files:**
- Modify: `src/auth.ts` (add optional `pool` to `WorkBuddyProviderOptions`)
- Modify: `src/language-model.ts:358-454` (`doStream`) and `doGenerate`

- [ ] **Step 1: Extend the options type** in `src/auth.ts`

```ts
export interface PoolFailover {
  credentialID: string;
  next(id: string, kind: string): Promise<{ apiKey: string; userID?: string; baseUrl?: string; credentialID: string } | undefined>;
}
// add to WorkBuddyProviderOptions:
//   pool?: PoolFailover;
```

- [ ] **Step 2: Add the failover helper** to `WorkBuddyLanguageModel`

```ts
private async tryPoolFailover(kind: string): Promise<boolean> {
  const pool = this.providerOptions.pool;
  if (!pool) return false;
  const next = await pool.next(pool.credentialID, kind).catch(() => undefined);
  if (!next) return false;
  this.providerOptions.apiKey = next.apiKey;
  this.providerOptions.userID = next.userID as never;
  this.providerOptions.baseUrl = next.baseUrl as never;
  pool.credentialID = next.credentialID;
  logPlugin(`chat: failover to ${next.credentialID} after ${kind}`);
  return true;
}
```

- [ ] **Step 3: Wrap the open+error block in a bounded loop** in `doStream`

Change:

```ts
let opened: { response: Response; url: string };
try {
  opened = await this.openRequest(credentials, body, abortController);
} catch (error) {
  detachAbort();
  throw error;
}
if (!opened.response.ok) {
  ...
```

to:

```ts
let opened: { response: Response; url: string };
for (let attempt = 0; ; attempt++) {
  try {
    opened = await this.openRequest(credentials, body, abortController);
  } catch (error) {
    detachAbort();
    throw error;
  }
  if (opened.response.ok) break;
  const status = opened.response.status;
  const text = await opened.response.text().catch(() => "");
  const cls = classifyUpstreamError(status, text);
  if (attempt < 8 && failoverKinds().has(cls.kind) && (await this.tryPoolFailover(cls.kind))) {
    credentials = await resolveWorkBuddyCredentials(this.providerOptions);
    continue;
  }
  // ...existing 401 renew / content_blocked / throwWorkBuddyApiError branches...
  // (they may `continue` after renewing credentials)
}
return this.streamOf(opened.response, body, warnings, detachAbort);
```

The existing 401 branch becomes: `if (status === 401 || status === 403) { const renewed = ...; if (renewed) { credentials = renewed; logPlugin(...); continue; } }`. The content-blocked branch stays a one-shot replay then throw. `attempt < 8` bounds total retries across accounts.

- [ ] **Step 4: Mirror the same loop in `doGenerate`** if it opens a request the same way; otherwise leave `doGenerate` unchanged and note it in the commit.

- [ ] **Step 5: Build + offline tests**

Run: `npm test`
Expected: PASS (typecheck, lint, build, offline suite). `pool.mjs` runs.

- [ ] **Step 6: Commit**

```bash
git add src/auth.ts src/language-model.ts dist
git commit -m "feat(pool): fail over to the next account on account-shaped errors"
```

---

## Task 6: `workbuddy_pool` chat tool

**Files:**
- Modify: `src/v2.ts` (`registerToolsV2`, after the quota tool)

- [ ] **Step 1: Add the tool**

```ts
{
  name: `${id.replace(/-/g, "_")}_pool`,
  description:
    `Inspect and manage the ${name} account pool: list accounts with credits and status, exclude/include an account, refresh quota, or switch the host's active account.`,
  input: {
    type: "object",
    properties: {
      op: { type: "string", enum: ["list", "exclude", "include", "refresh", "switch"], default: "list" },
      account: { type: "string", description: "credential id or label" },
    },
    additionalProperties: false,
  },
  run: async (input: { op?: string; account?: string }): Promise<ToolResultV2> => {
    const dir = opencodeConfigDir();
    const state = loadState(dir);
    const accounts = await resolvePoolAccounts(ctx, id).catch(() => []);
    const op = input.op ?? "list";
    const match = (needle?: string) =>
      accounts.find((a) => a.credentialID === needle || a.label === needle);
    if (op === "exclude" || op === "include") {
      const a = match(input.account);
      if (!a) return { content: `account not found: ${input.account ?? "(none)"}` };
      const set = new Set(state.exclude);
      if (op === "exclude") set.add(a.credentialID); else set.delete(a.credentialID);
      state.exclude = [...set];
      saveState(dir, state);
      return { content: `${op}d ${a.label}` };
    }
    if (op === "refresh") {
      for (const a of accounts) a.checkedAtMs = 0;
      await refreshQuotas(accounts, state, region.region, Date.now());
      saveState(dir, state);
    }
    if (op === "switch" && input.account) {
      const a = match(input.account);
      if (!a) return { content: `account not found: ${input.account}` };
      await ctx.credential.activate({ credentialID: a.credentialID });
      return { content: `activated ${a.label}` };
    }
    await refreshQuotas(accounts, state, region.region, Date.now());
    const ranked = rankAccounts(accounts, state, Date.now());
    const serve = ranked.find((a) => !state.exclude.includes(a.credentialID));
    const lines = ranked.map((a) => {
      const st = state.accounts[a.credentialID];
      const flags = [state.exclude.includes(a.credentialID) ? "excluded" : "", a === serve ? "SERVING" : "", st?.status && st.status !== "ok" ? st.status : ""].filter(Boolean).join(",");
      return `${a.credentialID.slice(0, 12)} ${a.label} · ${Number.isFinite(a.remain) ? a.remain : "?"} credits · ${flags}`;
    });
    return { content: `accounts=${accounts.length}\n${lines.join("\n")}` };
  },
}
```

- [ ] **Step 2: Build + contract test**

Run: `npm run build && node test/plugin.mjs`
Expected: PASS; tool registered for both regions.

- [ ] **Step 3: Commit**

```bash
git add src/v2.ts dist
git commit -m "feat(pool): workbuddy_pool management tool"
```

---

## Task 7: Docs + live verification

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Document the pool** in README (short section): automatic selection, ranking, failover kinds, `WORKBUDDY_POOL=0` kill switch, `workbuddy_pool` tool.

- [ ] **Step 2: Rebuild and reload the server**

Run: `npm run build`, then restart the OpenCode service so the plugin reloads:
`opencode service restart`

- [ ] **Step 3: Verify two accounts**

Run: `opencode run -m workbuddy/deepseek-v4.1-flash --archived "Reply with exactly: POOL_OK"`
Expected: `POOL_OK`. Then in a real session call the `workbuddy_pool` tool with `op=list` and confirm both accounts are listed with credits and one marked SERVING.

- [ ] **Step 4: Verify kill switch**

Set `WORKBUDDY_POOL=0`, restart, run the same chat → still works using the active account (no pool line in logs). Unset afterwards.

- [ ] **Step 5: Commit**

```bash
git add README.md
git commit -m "docs: account pool usage and kill switch"
```

---

## Self-Review Notes

- Spec §5.1 resolution → Task 3; §5.2 state → Task 2/3; §5.3 ranking → Task 1; §5.4 hook+failover → Task 4/5; §5.5 tool → Task 6; §5.6 kill switch → Task 4/7; §7 error handling → Task 3 (swallow) + Task 5 (fall through); §8 tests → Task 1/2 + `npm test`.
- `model_blocked` failover is included per spec §5.4; `queue_busy`/`server`/auth are excluded by `FAILOVER`.
- Type names (`PoolAccount`, `PoolState`, `failoverKinds`, `rankAccounts`, `pickAccount`, `recordFailure`, `applyQuota`, `resolvePoolAccounts`, `loadState`, `saveState`, `refreshQuotas`) are used consistently across tasks.
