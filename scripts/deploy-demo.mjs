#!/usr/bin/env node
// Builds the demo (ADR 0132) and deploys it as a static-assets-only Worker with
// apps/web/wrangler.demo.jsonc. The domain comes from DEMO_DOMAIN (the `demo`
// GitHub Environment in CI); without it nothing deploys, so a fork never
// publishes a demo by accident.
//
//   node scripts/deploy-demo.mjs [--dry-run]
//
// Node >= 20, no dependencies. Runs on a laptop or in CI, never in Workers.
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = "apps/web/wrangler.demo.jsonc";

/** `{ skip }` when there is nothing to deploy, else the `wrangler` arguments. Throws on a half-set environment. */
export function demoDeployPlan(env, { dryRun = false } = {}) {
  const domain = (env.DEMO_DOMAIN ?? "").trim();
  if (!domain) return { skip: "DEMO_DOMAIN is not set; not deploying the demo." };
  // A bare hostname: a scheme or path would reach wrangler as a broken custom domain.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(domain)) {
    throw new Error("DEMO_DOMAIN must be a bare hostname, like demo.example.com");
  }
  if (!dryRun && !env.CLOUDFLARE_API_TOKEN) throw new Error("DEMO_DOMAIN is set but CLOUDFLARE_API_TOKEN is not");
  return { args: ["deploy", "--config", CONFIG, "--domain", domain, ...(dryRun ? ["--dry-run"] : [])] };
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const plan = demoDeployPlan(process.env, { dryRun });
  if (plan.skip) {
    console.log(`::notice::${plan.skip}`);
    return;
  }
  run("pnpm", ["build:demo"]);
  run("pnpm", ["exec", "wrangler", ...plan.args]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
