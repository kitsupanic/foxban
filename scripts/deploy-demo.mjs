#!/usr/bin/env node
// Builds the demo (ADR 0021) and deploys it as a static-assets-only Worker with
// apps/web/wrangler.demo.jsonc, from a maintainer's machine (CI deploys nothing, ADR 0022).
// The domain comes from DEMO_DOMAIN and is never committed; without it nothing
// deploys. Wrangler signs in with `wrangler login`, or with CLOUDFLARE_API_TOKEN when set.
//
//   DEMO_DOMAIN=demo.example.com node scripts/deploy-demo.mjs [--dry-run]
//
// Node >= 22.18, no dependencies. Runs on a laptop, never in Workers.
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = "apps/web/wrangler.demo.jsonc";

/** `{ skip }` when there is nothing to deploy, else the `wrangler` arguments. Throws on a domain that is not a bare host. */
export function demoDeployPlan(env, { dryRun = false } = {}) {
  const domain = (env.DEMO_DOMAIN ?? "").trim();
  if (!domain) return { skip: "DEMO_DOMAIN is not set; not deploying the demo." };
  // A bare hostname: a scheme or path would reach wrangler as a broken custom domain.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) {
    throw new Error("DEMO_DOMAIN must be a bare hostname, like demo.example.com");
  }
  return { args: ["deploy", "--config", CONFIG, "--domain", domain, ...(dryRun ? ["--dry-run"] : [])] };
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (result.error) {
    console.error(`deploy:demo: could not run ${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const plan = demoDeployPlan(process.env, { dryRun });
  if (plan.skip) {
    console.log(plan.skip);
    return;
  }
  run("pnpm", ["build:demo"]);
  run("pnpm", ["exec", "wrangler", ...plan.args]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
