#!/usr/bin/env node
// Deploys foxban to your own Cloudflare account: ensures the D1 database and R2
// bucket exist, writes a git-ignored wrangler config with your values, then
// builds, migrates, deploys and uploads secrets. See .env.deploy.example.
//
//   node scripts/deploy.mjs [--dry-run]
//
// Node >= 22.18 (package.json engines), no dependencies. Runs on a laptop or in CI, never in Workers.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const GENERATED = "wrangler.generated.jsonc";

/**
 * KEY=VALUE lines; `#` comments (whole-line, or after a value and a space) and blanks ignored; one pair of surrounding quotes stripped.
 * A double-quoted value may span lines (a pasted PEM key), and `\n` inside double quotes
 * becomes a newline. A quote that never closes throws.
 */
export function parseEnvFile(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      // A `\"` inside double quotes does not close the value.
      const close = () => (quote === '"' ? value.slice(1).search(/(?<!\\)"/) + 1 : value.indexOf(quote, 1));
      let end = close();
      // A next line that starts a setting means the quote was never closed: a later value's quote must not close
      // it. Base64 padding (`AB==`) has nothing but `=` after its `=`, so a PEM line never looks like one.
      while (end < 1 && quote === '"' && i + 1 < lines.length && !/^[A-Z_][A-Z0-9_]*=[^=\s]/.test(lines[i + 1])) {
        value += `\n${lines[++i].trimEnd()}`;
        end = close();
      }
      // The value is never echoed: it may be a secret, or hold the lines after it.
      if (end < 1) throw new Error(`.env.deploy: missing closing quote for ${line.slice(0, eq).trim()}`);
      // The value ends at its closing quote; a ` # comment` after it is not part of it.
      value = quote === '"' ? value.slice(1, end).replace(/\\n/g, "\n") : value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

/** The key that seals the instance GitHub App's secrets in D1. Generated once, never rotated: a new key would orphan them. */
const ENCRYPTION_KEY_SECRET = "GITHUB_APP_ENCRYPTION_KEY";

/** Names from `wrangler secret list` JSON. Throws on anything else, so a key is never generated on a guess. */
export function parseSecretNames(stdout) {
  const start = stdout.indexOf("[");
  if (start < 0) throw new Error("no JSON list in the secret list output");
  return JSON.parse(stdout.slice(start)).map((secret) => secret.name);
}

/** 32 random bytes, base64: an AES-256 key. */
export function newEncryptionKey() {
  return randomBytes(32).toString("base64");
}

/** Removes // and /* *\/ comments without touching string contents (URLs contain //). */
export function stripJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) throw new Error("unterminated block comment");
    } else out += c;
  }
  return out;
}

/** The origin of an `*_ORIGIN` setting; anything that is not an http(s) URL stops the deploy. */
function originOf(name, value) {
  let url;
  try {
    url = new URL(value);
  } catch {}
  if (url?.protocol !== "https:" && url?.protocol !== "http:")
    throw new Error(`${name} must be a full URL like https://kb.example.com`);
  return url.origin;
}

/** The committed config with this instance's values filled in. */
export function buildConfig(base, env, d1Id) {
  const name = env.WORKER_NAME || "foxban";
  const cfg = structuredClone(base);
  cfg.name = name;
  cfg.d1_databases = base.d1_databases.map((d) => ({
    ...d,
    database_name: env.D1_DATABASE_NAME || name,
    database_id: d1Id,
  }));
  cfg.r2_buckets = base.r2_buckets.map((b) => ({ ...b, bucket_name: env.R2_BUCKET_NAME || `${name}-attachments` }));
  // Each limiter needs its own namespace: RATE_LIMIT_NAMESPACE_ID is the first, the next limiters take the ids after it.
  const firstNamespace = env.RATE_LIMIT_NAMESPACE_ID ? Number(env.RATE_LIMIT_NAMESPACE_ID) : 0;
  if (!Number.isInteger(firstNamespace) || (env.RATE_LIMIT_NAMESPACE_ID && firstNamespace < 1)) {
    throw new Error(`RATE_LIMIT_NAMESPACE_ID must be a positive whole number, not "${env.RATE_LIMIT_NAMESPACE_ID}"`);
  }
  cfg.ratelimits = base.ratelimits.map((r, i) => ({
    ...r,
    namespace_id: firstNamespace ? String(firstNamespace + i) : r.namespace_id,
  }));
  cfg.vars = { ...base.vars };
  // Only the origin is kept: the API appends paths to it, so a trailing slash would make `//webhooks/github`.
  for (const key of ["APP_ORIGIN", "MCP_API_ORIGIN"]) if (env[key]) cfg.vars[key] = originOf(key, env[key]);
  const domain = env.CUSTOM_DOMAIN?.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (domain) {
    cfg.workers_dev = false;
    cfg.routes = [{ pattern: domain, custom_domain: true }];
  }
  return cfg;
}

/**
 * Creates the R2 bucket only when `wrangler r2 bucket info` cannot find it, so a redeploy does
 * not print wrangler's "bucket already exists" error. `quiet` runs wrangler without echoing its
 * output; `loud` echoes it. True when the bucket exists afterwards.
 */
export function ensureBucket(bucket, quiet, loud) {
  if (quiet(["r2", "bucket", "info", bucket]).status === 0) return true;
  // `info` also fails on a network or auth error, so a create that races an existing bucket still passes.
  const r = loud(["r2", "bucket", "create", bucket]);
  return r.status === 0 || /already exists/i.test(`${r.stdout}${r.stderr}`);
}

function fail(message) {
  console.error(`deploy: ${message}`);
  process.exit(1);
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const envFile = join(root, ".env.deploy");
  const env = { ...(existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {}), ...process.env };

  // Deploy to Cloudflare button (Workers Builds sets WORKERS_CI=1): the button has already
  // provisioned D1/R2 into the committed wrangler.jsonc and prompted for ADMIN_EMAILS as a secret.
  if (!env.ADMIN_EMAILS && env.WORKERS_CI) {
    if (dryRun) {
      console.log(`deploy: would run deploy:button, then add ${ENCRYPTION_KEY_SECRET} if the Worker has none`);
      process.exit(0);
    }
    const r = spawnSync("pnpm", ["run", "deploy:button"], { cwd: root, stdio: "inherit" });
    if (r.status !== 0) process.exit(r.status ?? 1);
    // The button skips the secret upload below, so add the sealing key here. A failure only
    // warns: the Worker is live, and the GitHub page tells the Admin how to set the key by hand.
    const manual = `set ${ENCRYPTION_KEY_SECRET} to the output of \`openssl rand -base64 32\``;
    const listed = spawnSync("pnpm", ["exec", "wrangler", "secret", "list"], { cwd: root, encoding: "utf8", env });
    let names;
    try {
      names = parseSecretNames(listed.status === 0 ? listed.stdout : "");
    } catch {
      process.stderr.write(listed.stderr ?? "");
      console.warn(`deploy: could not read the Worker's secret list; ${manual}`);
      process.exit(0);
    }
    if (!names.includes(ENCRYPTION_KEY_SECRET)) {
      console.log(`deploy: adding ${ENCRYPTION_KEY_SECRET}`);
      const put = spawnSync("pnpm", ["exec", "wrangler", "secret", "put", ENCRYPTION_KEY_SECRET], {
        cwd: root,
        env,
        input: newEncryptionKey(),
        stdio: ["pipe", "inherit", "inherit"],
      });
      if (put.status !== 0) console.warn(`deploy: could not add the key; ${manual}`);
    }
    process.exit(0);
  }
  if (!env.ADMIN_EMAILS) fail("ADMIN_EMAILS is required (set it in .env.deploy or the environment).");
  // Wildcards are ignored, so a list of only `*@...` entries would deploy with no admin.
  if (!env.ADMIN_EMAILS.split(",").some((entry) => entry.trim() && !entry.trim().startsWith("*@"))) {
    fail("ADMIN_EMAILS needs at least one exact address; `*@domain` entries are ignored.");
  }

  const wrangler = (args, opts = {}) => {
    console.log(`> wrangler ${args.join(" ")}`);
    if (dryRun) return { status: 0, stdout: "" };
    const r = spawnSync("pnpm", ["exec", "wrangler", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
      ...opts,
    });
    process.stdout.write(r.stdout ?? "");
    process.stderr.write(r.stderr ?? "");
    return r;
  };
  const must = (r, what) => r.status === 0 || fail(`${what} failed`);

  const base = JSON.parse(stripJsonc(readFileSync(join(root, "wrangler.jsonc"), "utf8")));
  const name = env.WORKER_NAME || "foxban";
  const d1Name = env.D1_DATABASE_NAME || name;
  const bucket = env.R2_BUCKET_NAME || `${name}-attachments`;

  const findD1 = () => {
    const r = wrangler(["d1", "list", "--json"]);
    must(r, "d1 list");
    return dryRun ? "<d1-id>" : JSON.parse(r.stdout.slice(r.stdout.indexOf("["))).find((d) => d.name === d1Name)?.uuid;
  };
  console.log(`deploy: ensuring D1 database ${d1Name} and R2 bucket ${bucket}`);
  let d1Id = findD1();
  if (!d1Id) {
    must(wrangler(["d1", "create", d1Name]), "d1 create");
    d1Id = findD1() || fail(`D1 database ${d1Name} not found after creating it`);
  }
  // `info` is run quietly: on a first deploy its "not found" error is the expected answer.
  const quiet = (args) => {
    console.log(`> wrangler ${args.join(" ")}`);
    if (dryRun) return { status: 1, stdout: "", stderr: "" };
    return spawnSync("pnpm", ["exec", "wrangler", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
  };
  if (!ensureBucket(bucket, quiet, wrangler)) fail("r2 bucket create failed");

  const cfg = buildConfig(base, env, d1Id);
  const generated = join(root, GENERATED);
  console.log(`deploy: ${dryRun ? "would write" : "writing"} ${GENERATED}`);
  const json = JSON.stringify(cfg, null, 2);
  if (dryRun) console.log(json);
  else writeFileSync(generated, `${json}\n`);

  const step = (label, cmd, args, opts) => {
    console.log(`deploy: ${label}`);
    console.log(`> ${cmd} ${args.join(" ")}`);
    if (dryRun) return { status: 0, stdout: "" };
    return spawnSync(cmd, args, { cwd: root, stdio: "inherit", env, ...opts });
  };
  must(step("building web", "pnpm", ["--filter", "@foxban/web", "build"]), "web build");
  must(wrangler(["d1", "migrations", "apply", "DB", "--remote", "-c", GENERATED]), "migrations");
  const dep = wrangler(["deploy", "-c", GENERATED]);
  must(dep, "wrangler deploy");

  const secrets = { ADMIN_EMAILS: env.ADMIN_EMAILS };
  // Added only when the Worker has none, and only after reading its secret list successfully.
  if (dryRun) console.log(`deploy: would add ${ENCRYPTION_KEY_SECRET} if the Worker has none`);
  else {
    const listed = wrangler(["secret", "list", "-c", GENERATED]);
    must(listed, "secret list");
    let names;
    try {
      names = parseSecretNames(listed.stdout);
    } catch {
      fail(`could not read the Worker's secret list, so ${ENCRYPTION_KEY_SECRET} was not generated`);
    }
    if (!names.includes(ENCRYPTION_KEY_SECRET)) secrets[ENCRYPTION_KEY_SECRET] = newEncryptionKey();
  }
  console.log(`deploy: uploading secrets ${Object.keys(secrets).join(", ")}`);
  if (dryRun) console.log("> wrangler secret bulk <temp file> -c " + GENERATED);
  else {
    const dir = mkdtempSync(join(tmpdir(), "foxban-"));
    let r;
    try {
      const file = join(dir, "secrets.json");
      writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 });
      r = wrangler(["secret", "bulk", file, "-c", GENERATED]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    must(r, "secret bulk"); // after cleanup: process.exit would skip `finally`
  }

  const domain = cfg.routes?.[0]?.pattern;
  const url = domain ? `https://${domain}` : dep.stdout?.match(/https:\/\/\S+\.workers\.dev/)?.[0];
  console.log(url ? `Open ${url}` : "deploy: done (see the URL printed by wrangler above)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
