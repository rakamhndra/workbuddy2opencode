# Security policy

## Supported versions

The latest published version gets fixes. Older versions are not maintained.

## Reporting a problem

Do not open a public issue for a security problem. Use GitHub's private
vulnerability reporting on the repository page, or email the maintainer listed in
`package.json`.

Include the version, the platform, and the steps to reproduce. Never include a
real access token or refresh token; redact it first.

## Scope

Things worth reporting:

- a token, refresh token, or credential written to a log file or a state file
- a request header or signature that lets a request leave the intended account
- a path that sends a request after the user has asked for it to stop
- a dependency with a known advisory that affects the build or the runtime

The account pool reads every connected account's token in memory to pick one per
request. It is designed to never write those tokens to `workbuddy-pool.json` or
to a log. If you find a path where that happens, that is a security bug.

## Response

You will get an acknowledgement, a decision on severity, and a fix or an
explanation. Please give the maintainer a reasonable window before you publish
details.
