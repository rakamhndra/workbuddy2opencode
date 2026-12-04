#!/usr/bin/env node
// w2o — a small command line helper for the WorkBuddy provider plugin.
//
// It runs without the opencode host: it reads the plugin's own credential
// store plus the account-pool state, so it can report status, read the account
// balance, start the login flow, and self-check the environment. The interactive
// login still belongs to opencode (`opencode auth login workbuddy`).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { configDir, resolveWorkBuddyCredentials, type WorkBuddyProviderOptions } from "./auth.js";
import { CN_STORE_NAME, type WBRegion, WORKBUDDY_INTL_BASE } from "./constants.js";
import { loadState } from "./pool.js";
import { fetchQuota, formatQuota } from "./quota.js";

const HELP = `w2o — WorkBuddy for opencode

Usage: w2o <command> [options]

Commands:
  status            Show the signed-in account and the account pool
  quota [intl|cn]   Read the current account's balance
  pool              List pool accounts from the cached state
  login             Run "opencode auth login workbuddy"
  doctor            Check the local setup
  version           Print the CLI version
  help              Show this help

Environment:
  WORKBUDDY_POOL=0  Disable automatic account selection and failover`;

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function regionOptions(region: WBRegion): WorkBuddyProviderOptions {
  return region === "cn" ? { storeName: CN_STORE_NAME } : {};
}

async function cmdStatus(): Promise<number> {
  console.log(`w2o ${version()}`);
  console.log(`pool: ${process.env.WORKBUDDY_POOL === "0" ? "off" : "on"}`);
  for (const region of ["intl", "cn"] as const) {
    try {
      const cred = await resolveWorkBuddyCredentials(regionOptions(region));
      const who = cred.nickname ?? "(unknown)";
      const expires = cred.expiresAtMs ? new Date(cred.expiresAtMs).toISOString() : "unknown";
      console.log(
        `${region}: signed in as ${who} uid=${cred.uid || "(none)"} expires ${expires} domain=${cred.domain || "(default)"}`,
      );
    } catch (error) {
      console.log(`${region}: not signed in (${(error as Error).message})`);
    }
  }
  const state = loadState();
  const ids = Object.keys(state.accounts);
  console.log(`pool accounts (cached): ${ids.length}`);
  for (const id of ids) {
    const a = state.accounts[id];
    const credits = a.remain >= 0 ? String(a.remain) : "?";
    console.log(
      `  ${id.slice(0, 12)}  ${credits} credits  ${a.status}${state.exclude.includes(id) ? "  excluded" : ""}`,
    );
  }
  return 0;
}

async function cmdQuota(region: WBRegion): Promise<number> {
  try {
    const report = await fetchQuota(region, regionOptions(region));
    console.log(formatQuota(report));
    return report.ok ? 0 : 1;
  } catch (error) {
    console.error(`quota failed: ${(error as Error).message}`);
    return 1;
  }
}

function cmdPoolList(): number {
  const state = loadState();
  const ids = Object.keys(state.accounts);
  if (ids.length === 0) {
    console.log("pool is empty (no cached accounts yet)");
    return 0;
  }
  for (const id of ids) {
    const a = state.accounts[id];
    const credits = a.remain >= 0 ? String(a.remain) : "?";
    console.log(
      `${id}  ${credits} credits  ${a.status}${state.exclude.includes(id) ? "  excluded" : ""}`,
    );
  }
  return 0;
}

function cmdLogin(): number {
  const child = spawn("opencode", ["auth", "login", "workbuddy"], {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  child.on("error", (error) => {
    console.error(`login failed: could not run "opencode" (${(error as Error).message})`);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 0));
  return 0;
}

async function cmdDoctor(): Promise<number> {
  let fail = 0;
  const line = (cond: boolean, msg: string) => console.log(`${cond ? "ok  " : "WARN"} ${msg}`);
  const hard = (cond: boolean, msg: string) => {
    console.log(`${cond ? "ok  " : "FAIL"} ${msg}`);
    if (!cond) fail += 1;
  };
  hard(Number(process.versions.node.split(".")[0]) >= 20, `node ${process.versions.node}`);
  let signedIn = 0;
  for (const region of ["intl", "cn"] as const) {
    try {
      await resolveWorkBuddyCredentials(regionOptions(region));
      signedIn += 1;
      line(true, `${region} credential present`);
    } catch {
      line(false, `${region} credential missing`);
    }
  }
  hard(signedIn > 0, "at least one account is signed in");
  hard(configDir().length > 0, `config dir ${configDir()}`);
  try {
    const res = await fetch(`${WORKBUDDY_INTL_BASE}/`, { signal: AbortSignal.timeout(8000) });
    hard(res.status < 500, `gateway reachable (HTTP ${res.status})`);
  } catch (error) {
    hard(false, `gateway unreachable (${(error as Error).message})`);
  }
  return fail === 0 ? 0 : 1;
}

const [command, ...rest] = process.argv.slice(2);
const region: WBRegion = rest[0] === "cn" ? "cn" : "intl";
let code = 0;
switch (command) {
  case undefined:
  case "help":
  case "-h":
  case "--help":
    console.log(HELP);
    break;
  case "version":
  case "-v":
  case "--version":
    console.log(version());
    break;
  case "status":
    code = await cmdStatus();
    break;
  case "quota":
    code = await cmdQuota(region);
    break;
  case "pool":
    code = cmdPoolList();
    break;
  case "login":
    code = cmdLogin();
    break;
  case "doctor":
    code = await cmdDoctor();
    break;
  default:
    console.error(`unknown command: ${command}\n\n${HELP}`);
    code = 2;
}
if (command !== "login") process.exit(code);
