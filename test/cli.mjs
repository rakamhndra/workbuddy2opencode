// CLI contract (offline): version/help/unknown-command and a status/pool run
// against an empty sandboxed config root. Run: node test/cli.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dirname, "..", "dist", "cli.js");
const sandbox = mkdtempSync(join(tmpdir(), "w2o-cli-"));
const env = { ...process.env, XDG_CONFIG_HOME: sandbox, HOME: sandbox };
for (const key of [
  "WORKBUDDY_TOKEN",
  "WORKBUDDY_CN_TOKEN",
  "WORKBUDDY_POOL",
  "WORKBUDDY_AUTH_FILE",
]) {
  delete env[key];
}

let fail = 0;
const check = (c, m) => {
  if (!c) {
    console.log("  FAIL", m);
    fail += 1;
  } else {
    console.log("  ok  ", m);
  }
};

function run(args) {
  try {
    return {
      code: 0,
      out: execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" }),
    };
  } catch (error) {
    return {
      code: error.status ?? 1,
      out: String(error.stdout ?? "") + String(error.stderr ?? ""),
    };
  }
}

{
  const r = run(["version"]);
  check(r.code === 0 && /\d+\.\d+\.\d+/.test(r.out), "version prints a semver");
}
{
  const r = run(["help"]);
  check(r.code === 0 && r.out.includes("Usage: w2o"), "help prints usage");
}
{
  const r = run(["nope"]);
  check(r.code === 2, "unknown command exits 2");
}
{
  const r = run(["status"]);
  check(r.code === 0 && r.out.includes("pool:"), "status runs with an empty config root");
}
{
  const r = run(["pool"]);
  check(r.code === 0 && r.out.includes("pool is empty"), "empty pool message");
}

rmSync(sandbox, { recursive: true, force: true });

if (fail) {
  console.log(`FAIL x${fail}`);
  process.exit(1);
}
console.log("PASS");
