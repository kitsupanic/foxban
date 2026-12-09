import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConfig, ensureBucket, newEncryptionKey, parseEnvFile, parseSecretNames, stripJsonc } from "./deploy.mjs";

test("parseEnvFile: comments, blanks, quotes, = in values", () => {
  const env = parseEnvFile("# c\n\nA=1\nB=\"two words\"\nC='x'\nD=a=b\r\n  E = 5 \nnoequals\n");
  assert.deepEqual(env, { A: "1", B: "two words", C: "x", D: "a=b", E: "5" });
});

test("parseEnvFile: a trailing comment is not part of the value", () => {
  const env = parseEnvFile(
    'A=me@x.com # me\nB="me@x.com" # me\nC=\'q\' # c\nD=a#b\nE=https://k.example.com\nP="pa\\"ss" # p\n',
  );
  assert.deepEqual(env, { A: "me@x.com", B: "me@x.com", C: "q", D: "a#b", E: "https://k.example.com", P: 'pa\\"ss' });
});

test("parseEnvFile: multi-line double-quoted value and \\n escapes", () => {
  const env = parseEnvFile('K="-----BEGIN KEY-----\nab=c\n-----END KEY-----"\nN="a\\nb"\nAFTER=1\n');
  assert.deepEqual(env, { K: "-----BEGIN KEY-----\nab=c\n-----END KEY-----", N: "a\nb", AFTER: "1" });
});

test("parseEnvFile: a quote that never closes throws, naming the key and not the lines after it", () => {
  const namesKeyOnly = (error) =>
    /missing closing quote for APP_ORIGIN/.test(error.message) && !error.message.includes("secret123");
  assert.throws(
    () => parseEnvFile('APP_ORIGIN="https://kb.example.com\nCLOUDFLARE_API_TOKEN=secret123\n'),
    namesKeyOnly,
  );
  assert.throws(
    () => parseEnvFile("APP_ORIGIN='https://kb.example.com\nCLOUDFLARE_API_TOKEN=secret123\n"),
    namesKeyOnly,
  );
  // A later quoted value must not close it.
  assert.throws(
    () =>
      parseEnvFile(
        'APP_ORIGIN="https://kb.example.com\nCLOUDFLARE_API_TOKEN=secret123\nK="-----BEGIN KEY-----\nAB==\n-----END KEY-----"\n',
      ),
    namesKeyOnly,
  );
  assert.deepEqual(parseEnvFile('K="-----BEGIN KEY-----\nAB==\nQ=\n-----END KEY-----"\n'), {
    K: "-----BEGIN KEY-----\nAB==\nQ=\n-----END KEY-----",
  });
  assert.deepEqual(parseEnvFile("E=\"\"\nS=''\n"), { E: "", S: "" });
});

test("stripJsonc keeps // inside strings and drops comments", () => {
  const text = '{ // line\n "u": "https://x.test/a", /* block */ "n": 1 /* tail */ }';
  assert.deepEqual(JSON.parse(stripJsonc(text)), { u: "https://x.test/a", n: 1 });
  assert.deepEqual(JSON.parse(stripJsonc('{"q": "say \\"//\\" // not a comment"}')), {
    q: 'say "//" // not a comment',
  });
});

test("buildConfig: defaults, custom domain, app origin", () => {
  const base = {
    name: "foxban",
    workers_dev: true,
    d1_databases: [{ binding: "DB", database_name: "foxban" }],
    r2_buckets: [{ binding: "ATTACHMENTS", bucket_name: "foxban-attachments" }],
    ratelimits: [
      { name: "R", namespace_id: "1001" },
      { name: "A", namespace_id: "1002" },
    ],
    vars: { GITHUB_OAUTH_BASE: "https://github.com" },
  };
  const plain = buildConfig(base, {}, "id1");
  assert.equal(plain.d1_databases[0].database_id, "id1");
  assert.equal(plain.workers_dev, true);
  assert.equal(plain.routes, undefined);
  const custom = buildConfig(
    base,
    {
      WORKER_NAME: "kb",
      CUSTOM_DOMAIN: "https://kb.example.com/",
      RATE_LIMIT_NAMESPACE_ID: 1002,
      APP_ORIGIN: "https://kb.example.com",
      MCP_API_ORIGIN: "https://kb.acct.workers.dev",
      GITHUB_APP_ID: "old-env-app",
    },
    "id2",
  );
  assert.equal(custom.name, "kb");
  assert.equal(custom.d1_databases[0].database_name, "kb");
  assert.equal(custom.r2_buckets[0].bucket_name, "kb-attachments");
  // Two limiters never share a namespace, or one limit would govern both keys.
  assert.deepEqual(
    custom.ratelimits.map((r) => r.namespace_id),
    ["1002", "1003"],
  );
  assert.deepEqual(
    plain.ratelimits.map((r) => r.namespace_id),
    ["1001", "1002"],
  );
  // A typo must stop the deploy, not fall back to the ids another instance may use.
  assert.throws(() => buildConfig(base, { RATE_LIMIT_NAMESPACE_ID: "1003a" }, "id3"), /RATE_LIMIT_NAMESPACE_ID/);
  // Zero is set but not a namespace: refuse it rather than fall back to the committed ids.
  assert.throws(() => buildConfig(base, { RATE_LIMIT_NAMESPACE_ID: "0" }, "id3"), /RATE_LIMIT_NAMESPACE_ID/);
  assert.deepEqual(custom.routes, [{ pattern: "kb.example.com", custom_domain: true }]);
  assert.equal(custom.workers_dev, false);
  assert.equal(custom.vars.APP_ORIGIN, "https://kb.example.com");
  assert.equal(custom.vars.MCP_API_ORIGIN, "https://kb.acct.workers.dev");
  // The GitHub App lives in D1 (ADR 0018): an App id left in the environment is not copied into the config.
  assert.equal(custom.vars.GITHUB_APP_ID, undefined);
  assert.equal(plain.vars.APP_ORIGIN, undefined);
  assert.equal(plain.vars.MCP_API_ORIGIN, undefined);
  // Only the origin is kept, so a trailing slash or path never doubles up a route's slash.
  const slashed = buildConfig(
    base,
    { APP_ORIGIN: "https://kb.example.com/", MCP_API_ORIGIN: "https://kb.acct.workers.dev/mcp" },
    "id4",
  );
  assert.equal(slashed.vars.APP_ORIGIN, "https://kb.example.com");
  assert.equal(slashed.vars.MCP_API_ORIGIN, "https://kb.acct.workers.dev");
  // A value with no scheme stops the deploy rather than shipping a broken origin.
  assert.throws(
    () => buildConfig(base, { APP_ORIGIN: "kb.example.com" }, "id5"),
    /APP_ORIGIN must be a full URL like https:\/\/kb\.example\.com/,
  );
  assert.throws(
    () => buildConfig(base, { MCP_API_ORIGIN: "kb.example.com:443" }, "id5"),
    /MCP_API_ORIGIN must be a full URL/,
  );
  // The bad value is not echoed: it may hold lines that followed it, a token among them.
  assert.throws(
    () => buildConfig(base, { APP_ORIGIN: "kb.example.com\nCLOUDFLARE_API_TOKEN=secret123" }, "id5"),
    (error) => /APP_ORIGIN/.test(error.message) && !error.message.includes("secret123"),
  );
});

test("parseSecretNames reads `wrangler secret list` output, ignoring log noise before the JSON", () => {
  const out =
    ' ⛅️ wrangler 4.0\n[{"name":"ADMIN_EMAILS","type":"secret_text"},{"name":"GITHUB_APP_ENCRYPTION_KEY","type":"secret_text"}]\n';
  assert.deepEqual(parseSecretNames(out), ["ADMIN_EMAILS", "GITHUB_APP_ENCRYPTION_KEY"]);
  assert.deepEqual(parseSecretNames("[]"), []);
});

test("parseSecretNames throws on output it cannot read, so a key is never generated on a guess", () => {
  assert.throws(() => parseSecretNames(""));
  assert.throws(() => parseSecretNames("Authentication error"));
});

test("newEncryptionKey is 32 random bytes in base64", () => {
  const key = newEncryptionKey();
  assert.equal(Buffer.from(key, "base64").length, 32);
  assert.notEqual(key, newEncryptionKey());
});

test("ensureBucket creates the bucket only when `r2 bucket info` cannot find it", () => {
  const calls = [];
  const runner =
    (status, out = {}) =>
    (args) => (calls.push(args.join(" ")), { status, stdout: "", stderr: "", ...out });
  // Found: no create, so a redeploy prints no "already exists" error.
  assert.equal(ensureBucket("b", runner(0), runner(1)), true);
  assert.deepEqual(calls.splice(0), ["r2 bucket info b"]);
  // Missing: created.
  assert.equal(ensureBucket("b", runner(1), runner(0)), true);
  assert.deepEqual(calls.splice(0), ["r2 bucket info b", "r2 bucket create b"]);
  // info failed for another reason but the bucket is there: still fine.
  assert.equal(
    ensureBucket("b", runner(1), runner(1, { stderr: "The bucket you tried to create already exists" })),
    true,
  );
  // A real create failure is reported.
  assert.equal(ensureBucket("b", runner(1), runner(1, { stderr: "Authentication error" })), false);
});
