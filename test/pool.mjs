// Account pool contract (src/pool.ts). Pure functions only: no network, no env.
import {
  applyQuota,
  emptyState,
  failoverKinds,
  pickAccount,
  rankAccounts,
  recordFailure,
  resolvePoolAccounts,
  typeOfKind,
} from "../dist/pool.js";

let fail = 0;
const check = (c, m) => {
  if (!c) {
    console.log("  FAIL", m);
    fail += 1;
  } else {
    console.log("  ok  ", m);
  }
};

const NOW = 1_800_000_000_000;
const acct = (id, remain, soonestExpiryMs = 0, tokenExp = 0) => ({
  credentialID: id,
  label: id,
  method: "oauth",
  token: "t",
  userID: "u",
  baseUrl: "https://www.workbuddy.example",
  tokenExpiresAtMs: tokenExp,
  remain,
  soonestExpiryMs,
  checkedAtMs: NOW,
});

// usable first; at-risk (expiry within 72h) beats a larger balance
{
  const a = acct("big", 1000, 0);
  const b = acct("risk", 10, NOW + 3_600_000);
  const order = rankAccounts([a, b], emptyState(), NOW);
  check(order[0].credentialID === "risk", "at-risk credits ranked before larger balance");
}
// higher balance wins when neither is at risk
{
  const a = acct("low", 5);
  const b = acct("high", 500);
  check(rankAccounts([a, b], emptyState(), NOW)[0].credentialID === "high", "higher credits first");
}
// excluded accounts sort last and are never picked
{
  const a = acct("a", 100);
  const b = acct("b", 900);
  const state = emptyState();
  state.exclude = ["a"];
  const order = rankAccounts([a, b], state, NOW);
  check(order[order.length - 1].credentialID === "a", "excluded sorts last");
  check(pickAccount([a, b], state, NOW)?.credentialID === "b", "excluded never picked");
}
// cooldown parks an account until retryAtMs, then it returns
{
  const a = acct("a", 100);
  const b = acct("b", 50);
  const state = emptyState();
  recordFailure(state, "a", "credit_exhausted", NOW, 0);
  check(pickAccount([a, b], state, NOW)?.credentialID === "b", "cooling account skipped");
  check(
    pickAccount([a, b], state, NOW + 31 * 60_000)?.credentialID === "a",
    "cooling account returns after retryAt",
  );
}
// zero credits is not usable
{
  const a = acct("a", 0);
  const b = acct("b", 1);
  check(
    pickAccount([a, b], emptyState(), NOW)?.credentialID === "b",
    "zero-credit account skipped",
  );
}
// unknown quota (-1) is usable but ranks after known balances
{
  const known = acct("known", 5);
  const unknown = acct("unknown", -1);
  check(
    rankAccounts([unknown, known], emptyState(), NOW)[0].credentialID === "known",
    "unknown quota ranks after known",
  );
  check(
    pickAccount([unknown], emptyState(), NOW)?.credentialID === "unknown",
    "unknown quota still usable",
  );
}
// failover kinds: only account-shaped, never queue/server/auth
{
  check(failoverKinds().has("credit_exhausted"), "credit_exhausted fails over");
  check(failoverKinds().has("model_blocked"), "model_blocked fails over");
  check(!failoverKinds().has("queue_busy"), "queue_busy does not fail over");
  check(!failoverKinds().has("server"), "server does not fail over");
  check(!failoverKinds().has("channel_refused"), "channel_refused does not fail over");
}
// kind -> status mapping
{
  check(typeOfKind("credit_exhausted") === "out-of-credit", "credit -> out-of-credit");
  check(typeOfKind("rate_limited") === "rate-limited", "rate -> rate-limited");
  check(typeOfKind("model_blocked") === "rejected", "model_blocked -> rejected");
  check(typeOfKind("server") === undefined, "server has no pool status");
}
// state helpers: default cooldown, stated reset wins, quota merge preserves siblings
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
  applyQuota(s, "c", { remain: 0, soonestExpiryMs: 0 }, NOW);
  check(s.accounts.c.status === "out-of-credit", "zero quota marks out-of-credit");
}
// resolvePoolAccounts: credential connections only, and a "key" triple is split
{
  const ctx = {
    integration: {
      get: async () => ({
        data: {
          connections: [
            { type: "credential", id: "k1", label: "Key account", method: "key" },
            { type: "credential", id: "o1", label: "OAuth account", method: "oauth" },
            { type: "env", name: "SOME_ENV" },
          ],
        },
      }),
      connection: {
        resolve: async (c) =>
          c.id === "k1"
            ? { type: "key", key: "tok-1|uid-1|https://k.example" }
            : {
                type: "oauth",
                access: "acc-2",
                expires: 123,
                metadata: { userID: "uid-2", baseUrl: "https://o.example" },
              },
      },
    },
  };
  const accounts = await resolvePoolAccounts(ctx, "workbuddy");
  check(accounts.length === 2, "env connections are skipped");
  check(
    accounts[0].token === "tok-1" &&
      accounts[0].userID === "uid-1" &&
      accounts[0].baseUrl === "https://k.example",
    "key triple split into token/uid/base",
  );
  check(
    accounts[1].token === "acc-2" &&
      accounts[1].userID === "uid-2" &&
      accounts[1].tokenExpiresAtMs === 123,
    "oauth access token and metadata used",
  );
}
// a quota read must not clear a live failure cooldown
{
  const s = emptyState();
  recordFailure(s, "r", "rate_limited", NOW, NOW + 10 * 60_000);
  applyQuota(s, "r", { remain: 50, soonestExpiryMs: 0 }, NOW);
  check(
    s.accounts.r.status === "rate-limited" && s.accounts.r.retryAtMs === NOW + 10 * 60_000,
    "quota read keeps a live cooldown",
  );
  applyQuota(s, "r", { remain: 0, soonestExpiryMs: 0 }, NOW);
  check(s.accounts.r.status === "out-of-credit", "zero balance wins over the cooldown status");
}

if (fail) console.log(`\n${fail} failure(s)`);
process.exit(fail === 0 ? 0 : 1);
