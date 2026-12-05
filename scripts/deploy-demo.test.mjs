import assert from "node:assert/strict";
import { test } from "node:test";
import { demoDeployPlan } from "./deploy-demo.mjs";

test("demoDeployPlan: without DEMO_DOMAIN nothing deploys, as in a fork", () => {
  assert.ok(demoDeployPlan({}).skip);
  assert.ok(demoDeployPlan({ DEMO_DOMAIN: "  ", CLOUDFLARE_API_TOKEN: "t" }).skip);
});

test("demoDeployPlan: with DEMO_DOMAIN it deploys the demo config to that domain", () => {
  assert.deepEqual(demoDeployPlan({ DEMO_DOMAIN: " demo.example.com ", CLOUDFLARE_API_TOKEN: "t" }), {
    args: ["deploy", "--config", "apps/web/wrangler.demo.jsonc", "--domain", "demo.example.com"],
  });
  assert.deepEqual(demoDeployPlan({ DEMO_DOMAIN: "demo.example.com" }, { dryRun: true }), {
    args: ["deploy", "--config", "apps/web/wrangler.demo.jsonc", "--domain", "demo.example.com", "--dry-run"],
  });
});

test("demoDeployPlan: a domain is enough on a maintainer's machine, where wrangler uses its own login", () => {
  assert.deepEqual(demoDeployPlan({ DEMO_DOMAIN: "demo.example.com" }), {
    args: ["deploy", "--config", "apps/web/wrangler.demo.jsonc", "--domain", "demo.example.com"],
  });
});

test("demoDeployPlan: a domain that is not a bare host throws", () => {
  assert.throws(() => demoDeployPlan({ DEMO_DOMAIN: "https://demo.example.com/" }), /DEMO_DOMAIN/);
});
