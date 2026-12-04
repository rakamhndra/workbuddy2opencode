# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1] - 2026-12-04

### Added

- A prompt-based install method in the README. An opencode session can install
  the package, register the plugin, and check the setup.

### Changed

- CI and the release workflow use `actions/checkout@v7` and
  `actions/setup-node@v7`.
- The release workflow skips the publish step when the package version is
  already on npm, so tagging an existing release does not fail.

## [0.2.0] - 2026-12-04

### Added

- Account pool: the plugin picks the serving WorkBuddy account on every request
  and fails over to the next one on credit exhaustion, rate limits, or a model
  the account cannot use. Ranking follows usable accounts first, then credits
  that expire soonest, then the larger balance, then the fresher token.
- `workbuddy_pool` tool to list accounts, exclude or include an account, refresh
  the cached quota, and switch the host's active account.
- `w2o` command line helper with `status`, `quota`, `pool`, `login`, `doctor`,
  and `version`.
- `WORKBUDDY_POOL=0` turns automatic selection and failover off.

### Fixed

- The billing client now reads quota for an account resolved from a raw token.
  A raw-token account has no domain, so the base URL comes from the account.
- A `key` credential's `token|uid|base` triple is split before use.
- The 401/403 renewal replay is bounded, so a refresh endpoint that keeps
  returning a rejected token falls through to the error instead of looping.
- A successful quota read no longer clears a live rate-limit or model-blocked
  cooldown.
- `workbuddy_pool op=refresh` forces a quota re-read instead of returning the
  cache.
- The chosen account's `userID` is cleared when it has none, so it is not sent
  with a different account's token.
- The quota cache is persisted, so the five-minute TTL applies across requests.
- `w2o login` reports a missing `opencode` binary instead of a raw stack trace.
- The CN credential file name comes from the shared constant.
- LICENSE keeps the upstream copyright notice.

### Changed

- The package is published as `workbuddy2opencode`.
- The international integration point is on by default; `WORKBUDDY_ENABLE_INTL=0`
  disables it.

## [0.1.0]

Initial fork of
[opencode-workbuddy-connect](https://github.com/leezone/opencode-workbuddy-connect)
by leezone. It provides the WorkBuddy AI and WorkBuddy CN providers, model
discovery, the billing tools, and the growth tools.
