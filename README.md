# workbuddy2opencode

[![CI](https://github.com/rakamhndra/workbuddy2opencode/actions/workflows/ci.yml/badge.svg)](https://github.com/rakamhndra/workbuddy2opencode/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/workbuddy2opencode.svg)](https://www.npmjs.com/package/workbuddy2opencode)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Use WorkBuddy AI as a model provider inside [opencode](https://opencode.ai). The
plugin talks to the WorkBuddy gateway directly, exposes the international and CN
catalogues as separate providers, and keeps a pool of signed-in accounts so a
request goes to an account that can serve it.

The plugin needs no API key. If the WorkBuddy desktop app is signed in on the
machine, the plugin finds its credential. If not, you can log in from a browser
through `opencode auth login`.

## What you get

- The international (`workbuddy`) and CN (`workbuddy-cn`) gateways, each with its
  own login and its own credential file.
- Native 1M-token context on the models that support it, so opencode compacts
  later than the 200k default.
- Live model discovery: the plugin asks the gateway which models your account can
  buy, at their real token budgets, then merges that over a bundled table.
- Streaming responses with `reasoning_content` shown as thinking, parallel tool
  calls, and tool results replayed to the gateway.
- An account pool that picks the serving account on every request and fails over
  on credit exhaustion, rate limits, or a model the account cannot use.
- Account tools for balance, daily check-in, growth tasks, and the pool.
- A small `w2o` command for status, balance, doctor, and login.

## Requirements

- opencode with the 2.x plugin API (tested on 2.4.3)
- Node.js 20 or newer
- A WorkBuddy account, either signed in through the desktop app or added with a
  token or browser login

## Install

Paste this command into your opencode session and let the setup process run.
For the login step, you will still need to complete it via your browser.

```
Install the WorkBuddy provider plugin in this opencode setup.

1. Run `npm install -g workbuddy2opencode`.
2. Add `"workbuddy2opencode"` to the `plugins` array in
   `~/.config/opencode/opencode.json`. Keep the entries that are already there.
3. Tell me when to restart opencode, then check that the plugin loaded.
4. Run `opencode auth login workbuddy` and wait while I finish the browser
   login. Do not print the token.
5. Run `w2o doctor` and send one short test message with a WorkBuddy model, then
   report what worked and what failed.
```

### Installing manually

Install the package:

```bash
npm install -g workbuddy2opencode
```

Register it in `~/.config/opencode/opencode.json`:

```json
{
  "plugins": ["workbuddy2opencode"]
}
```

To load the CN provider as a second instance, pass its options in the array form:

```jsonc
{
  "plugins": [
    ["workbuddy2opencode", {}],
    ["workbuddy2opencode", {
      "providerID": "workbuddy-cn",
      "providerName": "WorkBuddy AI (CN)",
      "baseUrl": "https://www.workbuddy.cn",
      "storeName": "workbuddy-cn-auth.json"
    }]
  ]
}
```

For local development, clone the repository, run `npm install` and `npm run build`,
then point the plugin entry at the folder path instead of the package name.

The prompt installs the same package as the manual steps above. Use it when you
want the agent to edit the config and check the result for you.

### Providers

| Provider | Endpoint | Browser login opens | Credential store |
|---|---|---|---|
| `workbuddy` | `www.workbuddy.ai` | international login | `~/.config/opencode/workbuddy-auth.json` |
| `workbuddy-cn` | `www.workbuddy.cn` | CN login | `~/.config/opencode/workbuddy-cn-auth.json` |

An account on one gateway does not work on the other. Pick the provider by model
name, for example `workbuddy/hy3` or `workbuddy-cn/hy3`.

## Log in

```bash
opencode auth login workbuddy
```

Two methods are offered:

- Access Token: paste a raw token. You can also paste `token|uid|https://www.workbuddy.ai`
  to pin the account and the host.
- Browser Login: opens the WorkBuddy login page and polls until the login
  finishes.

If the desktop app is already signed in, the plugin reads its auth file, and you
can skip this step.

The credential lookup order is: plugin options, then environment variables, then
the plugin's own store, then the desktop app's auth file.

## Account pool

When more than one WorkBuddy account is connected, the plugin picks the account
for each request instead of always using the host's one active account.

The ranking is: usable accounts first, then credits that expire within 72 hours,
then the larger balance, then the fresher token. Ties fall back to a manual order
and then to the credential id. Credits are read through the balance endpoint and
cached for five minutes, so ranking does not spend credits.

On a failure that is shaped like an account problem, the request is retried on
the next ranked account. The failover set is credit exhaustion (`14018` or 402),
rate limits (`429`), and a model this account cannot buy (`11102`). A generic 5xx,
an auth error, or a channel check does not trigger a switch, so a request that may
already be billed is not sent twice.

The pool does not change the host's active account and does not write tokens to
disk. It stores exclusions, cooldowns, and cached numbers in
`~/.config/opencode/workbuddy-pool.json`.

Manage the pool with the `workbuddy_pool` tool: `op=list`, `op=exclude` or
`op=include` with `account`, `op=refresh`, and `op=switch`. Set
`WORKBUDDY_POOL=0` to turn automatic selection and failover off.

## The `w2o` command

```bash
w2o status          # signed-in account, pool state, cached credits
w2o quota [intl|cn] # read the current account's balance
w2o pool            # list cached pool accounts
w2o login           # run opencode auth login workbuddy
w2o doctor          # check node, credentials, config dir, gateway
w2o version
```

`w2o` reads the plugin's own credential store and the pool state, so it works
without the opencode host. The interactive login still belongs to opencode.

## Account tools

Each provider ships tools named after it, for example `workbuddy_quota` and
`workbuddy_cn_quota`.

| Tool | What it does |
|---|---|
| `_account` | Shows the resolved provider, uid, expiry, base URL, and credential source. Never the token. |
| `_quota` | Reads remaining credits across active grants, with per-package expiry. |
| `_checkin` | Claims the CN daily check-in or the international activity reward. Idempotent, and only runs on an explicit call. |
| `_tasks` | Lists growth tasks and can claim a completed one. |
| `_compensation` | Reads or claims a service compensation campaign. |
| `_pool` | Lists accounts, excludes or includes one, refreshes quota, or switches the active account. |

`_checkin`, `_tasks`, and `_compensation` change account state. They never run on
startup or on the request path.

## Environment variables

| Variable | Effect |
|---|---|
| `WORKBUDDY_POOL=0` | Disable automatic account selection and failover. |
| `WORKBUDDY_ENABLE_INTL=0` | Disable the international provider. It is on by default in this fork. |
| `WORKBUDDY_DISABLE_BILLING=1` | Disable `_quota` and `_checkin`. |
| `WORKBUDDY_DISABLE_CHECKIN=1` | Disable `_checkin` only. |
| `WORKBUDDY_TOKEN`, `WORKBUDDY_UID` | International credential, used before the store. |
| `WORKBUDDY_CN_TOKEN`, `WORKBUDDY_CN_UID` | CN credential, kept separate on purpose. |
| `WORKBUDDY_BASE_URL` | Override the gateway base URL. |
| `WORKBUDDY_AUTH_FILE` | Read a specific desktop auth file. |
| `WORKBUDDY_DEBUG=1` | Mirror the full trace to stderr. |
| `WORKBUDDY_LOG=debug\|info\|warn\|error` | Set what reaches opencode's log file. |
| `WORKBUDDY_SANITIZE=1` | Rewrite the CLI prompt fingerprints the content filter blocks. |

## Models

The two gateways sell different catalogues under similar names, so each provider
has its own table. The plugin refreshes it from the gateway at startup and falls
back to the bundled table when discovery fails.

International models include `gpt-6-astra`, `gpt-5.6-sol`, `gpt-5.6-terra`,
`gpt-5.6-luna`, `gpt-5.5`, `deepseek-v4.1-flash`, `deepseek-v4.1-flash-sg`,
`hy4-preview`, `kimi-k3`, `gemini-3.5-flash`, `glm-5.3`, and `glm-5.2`. CN models
include `hy4-preview`, `glm-5.3`, `kimi-k3-1`, `deepseek-v4-flash`, and
`deepseek-v4-pro`.

The flash models are capped at 16,384 output tokens per request because they can
loop and burn budget.

## Development

```bash
npm install
npm test          # type check, lint, build, offline suite
npm run test:live # a real request and a tool round trip; needs an account
```

The offline suite covers the pool ranking, failover, the CLI, error
classification, streaming, and the billing tools. It needs no account and no
network.

See `CONTRIBUTING.md` for the layout and the test rules.

## License

MIT. See `LICENSE`.

This project is a fork of
[opencode-workbuddy-connect](https://github.com/leezone/opencode-workbuddy-connect)
by leezone, also MIT. Thanks to the original author for the provider, model
discovery, and billing work. The account pool, the `w2o` command, and the repo
packaging are new here.
