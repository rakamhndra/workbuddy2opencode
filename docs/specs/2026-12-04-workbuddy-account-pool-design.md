# WorkBuddy Account Pool — Design

- Date: 2026-12-04
- Status: Approved (design), pending implementation
- Repo: `opencode-workbuddy-connect`
- Author: OpenCode session (with user)

## 1. Problem

The plugin currently serves every chat request with the single WorkBuddy
account OpenCode marks *active* (`ctx.integration.connection.active`). With more
than one connected account, the user must switch manually (`opencode auth
switch`), and when an account runs out of credits or gets rate-limited the
request simply fails even though another healthy account exists.

The legacy `dsh-connect-workbuddy` plugin solved this with an **account pool**:
the user ticks accounts into a pool, the plugin picks who serves each request
(usable first, then credits expiring soonest, then more credits, then freshest
token), and on an account-shaped failure it retries the request against the next
usable account.

## 2. Goals

- Pick the serving account automatically from all connected WorkBuddy accounts.
- Fail over to the next usable account on account-shaped failures
  (credit exhausted, rate limited, model not served for this account).
- Read-only quota ranking with a short cache; no extra credit spend to rank.
- Never store tokens in the pool file; the host remains the source of truth.
- Optional manual exclusion of accounts and a chat tool to inspect/manage.
- A kill switch to restore today's single-active behavior.

## 3. Non-goals

- No change to the WorkBuddy model catalogue or provider rows.
- No new credential storage: accounts are still added through
  `opencode auth login/import`.
- No automatic daily check-in or credit claiming (mutations stay manual).
- No cross-account conversation migration; each request is independent.

## 4. Reference behavior (`dsh-connect-workbuddy`)

From its account-pool module:

- Membership is a set of accounts; ranking is: **usable first → credits at risk
  (expiring soonest) first → larger amount at risk → higher total credits →
  freshest credential → account id** (total order, stable).
- Failover runs in order; on failure the next usable member is tried until one
  serves or none is left.
- It rotates only on failures that are certainly *not billed and account-shaped*
  (credit exhausted `14018`, rate limit `429`). Generic upstream errors, auth
  errors and channel-check failures do **not** rotate (avoid double billing).
- Cooldowns: exhausted accounts are parked; a stated reset time is used when the
  upstream provides one, otherwise a default cooldown.

## 5. Architecture

Chosen approach: **per-request credential injection** (no global active-account
mutation). This is safe for the multiple concurrent OpenCode sessions that share
one server, and matches DSH's "never writes back your saved selection".

### 5.1 Account resolution (read-only)

`src/pool.ts`:

```
listPoolAccounts(ctx, providerID):
  info = await ctx.integration.get({ integrationID: providerID })
  for conn of info.data.connections where conn.type === "credential":
    value = await ctx.integration.connection.resolve(conn)
    -> { credentialID: conn.id, label: conn.label, method: conn.method,
         token: value.key | value.access, userID: value.metadata.userID,
         baseUrl: value.metadata.baseUrl, expiresAtMs }
```

This yields every connected account's token without touching the active one.
Tokens are used in memory only; they are never written to disk by this feature.

### 5.2 Pool state (persisted, non-secret)

`~/.config/opencode/workbuddy-pool.json`:

```
{
  "version": 1,
  "exclude": ["cred_..."],
  "order": ["cred_..."],            // optional manual priority (first = highest)
  "accounts": {
    "cred_...": {
      "status": "ok" | "out-of-credit" | "rate-limited" | "rejected",
      "retryAtMs": 1790000000000,
      "remain": 1234,
      "soonestExpiryMs": 1790000000000,
      "checkedAtMs": 1790000000000,
      "lastErrorKind": "credit_exhausted"
    }
  }
}
```

- No token/uid beyond what is needed for display is persisted.
- Quota cache TTL: 5 minutes (`POOL_QUOTA_TTL_MS`).
- `retryAtMs` clears an exclusion automatically once elapsed.
- Default exhausted cooldown: 30 minutes when the upstream gives no reset time.

### 5.3 Ranking

`rankAccounts(accounts, state, now)`:

1. `usable` (not excluded, not cooling down) before `excluded`.
2. Among usable: accounts with credits **at risk** (soonestExpiry within
   72h and remain > 0) first; earlier expiry first.
3. Higher `remain` first.
4. Fresher token (`expiresAtMs`) first.
5. Manual `order` position, then stable `credentialID` tie-break.

An account whose ranked `remain` is 0 is treated as `out-of-credit` and parked.

### 5.4 Selection and failover in the language hook

In `ctx.aisdk.hook("language", …)` (v2):

1. Resolve accounts + cached quota.
2. Pick the top usable account.
3. Build `WorkBuddyLanguageModel` with that account's `apiKey`/`userID`/
   `baseUrl` plus a `pool` handle carrying:
   - the selected `credentialID`,
   - `onFailure(credentialID, kind)` → mark status/cooldown, return the next
     pick (or `undefined`).
4. If no usable account exists, fall back to the active connection (today's
   behavior) so a misconfiguration never breaks chat.

In `WorkBuddyLanguageModel.doStream` (and `doGenerate`), after a non-2xx:

- Classify with `classifyUpstreamError(status, body)`.
- If kind is in `FAILOVER_KINDS = { credit_exhausted, rate_limited,
  model_rate_limited, model_blocked }` and a `pool` handle is present:
  - record the failure/cooldown for the current `credentialID`,
  - ask the pool for the next account,
  - if found: update cached credentials + `providerOptions.apiKey/userID/
    baseUrl`, replay the request, repeat (bounded by account count),
  - if none: fall through to the existing error handling and surface the error.
- All other kinds keep today's behavior (401 renew-and-replay once,
  content-blocked neutral-prompt retry, else throw).

`model_blocked` (11102) is included because different accounts can have
different model entitlements; if no account serves the model the original error
is surfaced. Bounded by the number of accounts, so it cannot loop.

### 5.5 Chat tool

`ctx.tool` gains `workbuddy_pool` (per provider id):

- `op=list` → table of accounts: label, credentialID (short), status, credits,
  soonest expiry, active marker, excluded marker, which one would serve now.
- `op=exclude` / `op=include` with `account` (credentialID or label).
- `op=refresh` → drop the quota cache and re-read.
- `op=switch` → `ctx.credential.activate(credentialID)` for a manual pin (this
  only changes the host's active account; the pool keeps ranking).

### 5.6 Kill switch

`WORKBUDDY_POOL=0` disables pool selection and failover entirely; behavior is
exactly today's (active connection only). The tool still lists accounts.

## 6. Concurrency and safety

- No mutation of the active credential during normal serving; the pool only
  injects a token into the request it is building.
- Pool state writes are atomic (`writeJsonAtomic`) and merge-on-write.
- Failover never re-sends a request that may already have been billed, except
  the kinds above which the upstream rejects before inference.
- Retries are bounded: one attempt per distinct usable account per request.

## 7. Error handling

- Quota read failure → account stays `ok` but unranked by credits (sorted after
  accounts with known credits); chat still works.
- `connection.resolve` failure for one account → that account is skipped, others
  remain usable.
- No usable account → fall back to active connection; if that also fails, the
  existing error text is shown unchanged.

## 8. Testing

- Unit (`test/`): ranking order, at-risk window, cooldown expiry, exclusion,
  total-order stability.
- Classification: `FAILOVER_KINDS` membership; `queue_busy`/`server`/`auth` do
  not fail over.
- Integration (mocked connections + mocked fetch): first account returns 14018 →
  next account serves; 429 → next; 500 → no failover; all exhausted → original
  error surfaced.
- Live: with two real accounts, force-select the second via the tool and confirm
  chat still succeeds; confirm ranking uses cached quota without spending.

## 9. Rollout

1. Land `src/pool.ts` + tests (no behavior change while `WORKBUDDY_POOL` unset is
   *not* enough — pool is ON by default; tests pin it).
2. Wire the hook + failover; rebuild `dist/`.
3. Register the tool.
4. Verify with `opencode run -m workbuddy/<model>` on two accounts.
5. Document in README (pool section, kill switch).
