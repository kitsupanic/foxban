import { SELF, applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { PASSWORD_ATTEMPT_CAP, pruneLoginFailures, sha256Hex } from "../src/auth";
import worker from "../src/index";
import { queriesOf, workerWithPausedD1 } from "./paused-d1";
import { ORIGIN, PASSWORD, post, signup } from "./http-kit";

/**
 * The cap on password checks per account is counted in D1, so it holds across Cloudflare locations, where the
 * `ACCOUNT_RATE_LIMITER` binding counts per location. Each attempt is counted before its check.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const WINDOW_MS = 60_000;
const attemptsOf = async (email: string) =>
  env.DB.prepare("SELECT window_start AS windowStart, attempts FROM password_attempts WHERE key_hash = ?")
    .bind(await sha256Hex(email))
    .first<{ windowStart: number; attempts: number }>();
const seed = async (email: string, attempts: number, windowStart = Date.now() - 1_000) =>
  env.DB.prepare("INSERT OR REPLACE INTO password_attempts (key_hash, window_start, attempts) VALUES (?, ?, ?)")
    .bind(await sha256Hex(email), windowStart, attempts)
    .run();

/** Both bindings say yes to everything, and record that they were asked: the per-location answer an attacker gets from a fresh location. */
function allowingEnv() {
  const asked: string[] = [];
  const open = { limit: async ({ key }: { key: string }) => (asked.push(key), { success: true }) };
  return { asked, env: { ...env, AUTH_RATE_LIMITER: open, ACCOUNT_RATE_LIMITER: open } as unknown as typeof env };
}

/** A login through a client address, so the bindings are consulted (they stand aside without one). */
function loginVia(runEnv: typeof env, email: string, password: string): Promise<Response> {
  return worker.fetch!(
    new Request(`${ORIGIN}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.77" },
      body: JSON.stringify({ email, password }),
    }) as never,
    runEnv,
    createExecutionContext(),
  ) as Promise<Response>;
}

const login = (email: string, password: string) => post("/auth/login", { email, password });

describe("the global cap on password checks", () => {
  it("refuses a login past the cap even when the per-location binding allows it, the right password included", async () => {
    const email = `cap-${crypto.randomUUID()}@foxban.test`;
    await signup(email);
    const windowStart = Date.now() - 1_000;
    await seed(email, PASSWORD_ATTEMPT_CAP - 1, windowStart);
    const allowing = allowingEnv();

    // The hundredth attempt is counted, and still checked.
    expect((await loginVia(allowing.env, email, "wrong password")).status).toBe(401);
    expect(await attemptsOf(email)).toMatchObject({ attempts: PASSWORD_ATTEMPT_CAP });

    for (const password of ["wrong password", PASSWORD]) {
      const refused = await loginVia(allowing.env, email, password);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ error: "too many requests" });
      expect(refused.headers.get("set-cookie")).toBeNull();
    }
    expect(allowing.asked).toContain(`account:${email}`);
    // A refusal checks no password. It is counted (the count is what refused it), and the window stays where it began.
    expect(await attemptsOf(email)).toEqual({ attempts: PASSWORD_ATTEMPT_CAP + 2, windowStart });
    // Another account is not held.
    const other = `cap-other-${crypto.randomUUID()}@foxban.test`;
    await signup(other);
    expect((await loginVia(allowing.env, other, PASSWORD)).status).toBe(200);
  });

  it("holds against a burst: each attempt takes its place under the cap before any password is checked", async () => {
    const email = `cap-burst-${crypto.randomUUID()}@foxban.test`;
    await signup(email);
    const seeded = PASSWORD_ATTEMPT_CAP - 3;
    await seed(email, seeded);
    const burst = 10;
    // Every request is held at its first query until all of them have reached it, so none has counted before any other
    // looked: the burst a read of the count, then a check, then a write would all let through.
    let arrived = 0;
    let release!: () => void;
    const allArrived = new Promise<void>((resolve) => (release = resolve));
    const held = workerWithPausedD1(async (n) => {
      if (n >= burst) return;
      if (++arrived === burst) release();
      await allArrived;
    });
    const statuses = await Promise.all(
      Array.from({ length: burst }, () =>
        held
          .fetch("/auth/login", "POST", { cookie: "" }, { email, password: "wrong password" })
          .then((response) => response.status),
      ),
    );
    expect(statuses.filter((status) => status === 401)).toHaveLength(PASSWORD_ATTEMPT_CAP - seeded);
    expect(statuses.filter((status) => status === 429)).toHaveLength(burst - (PASSWORD_ATTEMPT_CAP - seeded));
    // The cap is reached: the right password is refused too.
    expect((await login(email, PASSWORD)).status).toBe(429);
    expect(await attemptsOf(email)).toMatchObject({ attempts: seeded + burst + 1 });
  });

  it("counts an address with no account the same, so the answers do not say which accounts exist", async () => {
    const nobody = `cap-nobody-${crypto.randomUUID()}@foxban.test`;
    expect((await login(nobody, "wrong password")).status).toBe(401);
    expect(await attemptsOf(nobody)).toMatchObject({ attempts: 1 });
    await seed(nobody, PASSWORD_ATTEMPT_CAP);
    expect((await login(nobody, "wrong password")).status).toBe(429);
    // The address itself is never stored: only its hash, and the table has nowhere else to put it.
    const columns = await env.DB.prepare("SELECT name FROM pragma_table_info('password_attempts') ORDER BY cid").all<{
      name: string;
    }>();
    expect(columns.results.map((column) => column.name)).toEqual(["key_hash", "window_start", "attempts"]);
  });

  it("lets the right password in up to the cap, counting it like any other check", async () => {
    const email = `cap-below-${crypto.randomUUID()}@foxban.test`;
    await signup(email);
    await seed(email, PASSWORD_ATTEMPT_CAP - 1);
    expect((await login(email, PASSWORD)).status).toBe(200);
    expect(await attemptsOf(email)).toMatchObject({ attempts: PASSWORD_ATTEMPT_CAP });
  });

  it("starts a new window once the old one is over", async () => {
    const email = `cap-window-${crypto.randomUUID()}@foxban.test`;
    await signup(email);
    await seed(email, PASSWORD_ATTEMPT_CAP + 50, Date.now() - WINDOW_MS - 1);
    // A full window that is over holds nothing: the next attempt starts a new one.
    const before = Date.now();
    expect((await login(email, PASSWORD)).status).toBe(200);
    const row = await attemptsOf(email);
    expect(row?.attempts).toBe(1);
    expect(row?.windowStart).toBeGreaterThanOrEqual(before);
    expect((await login(email, "wrong password")).status).toBe(401);
    expect(await attemptsOf(email)).toEqual({ attempts: 2, windowStart: row?.windowStart });
  });

  it("holds email change, password change, GitHub linking and credential issuing too, and counts their checks", async () => {
    const email = `cap-routes-${crypto.randomUUID()}@foxban.test`;
    const cookie = await signup(email);
    const routes = [
      (currentPassword: string) => post("/auth/email", { email: `moved-${email}`, currentPassword }, cookie),
      (currentPassword: string) =>
        post("/auth/password", { currentPassword, newPassword: "a brand new passphrase" }, cookie),
      (currentPassword: string) => post("/auth/github/link", { currentPassword }, cookie),
      (currentPassword: string) =>
        post(
          "/me/agent-credentials",
          { name: "Agent", boardIds: ["any"], scopes: ["boards:read"], currentPassword },
          cookie,
        ),
    ];
    for (const route of routes) expect((await route("wrong password")).status).toBe(401);
    expect(await attemptsOf(email)).toMatchObject({ attempts: routes.length });

    await seed(email, PASSWORD_ATTEMPT_CAP);
    for (const route of routes) {
      const refused = await route(PASSWORD);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ error: "too many requests" });
    }
    // Nothing changed: the address and the password are what they were.
    await env.DB.prepare("DELETE FROM password_attempts").run();
    expect((await login(email, PASSWORD)).status).toBe(200);
  });

  it("adds one D1 query to a login, the count, the same for a known address and an unknown one", async () => {
    const email = `cap-queries-${crypto.randomUUID()}@foxban.test`;
    await signup(email);
    const loginQueries = (as: string, password: string) =>
      queriesOf((hooked) => hooked.fetch("/auth/login", "POST", { cookie: "" }, { email: as, password }));
    // Before: the user read; with a success, the session batch and the expired-session sweep.
    expect(await loginQueries(email, "wrong password")).toBe(2);
    expect(await loginQueries(`cap-queries-nobody-${crypto.randomUUID()}@foxban.test`, "wrong password")).toBe(2);
    expect(await loginQueries(email, PASSWORD)).toBe(4);
  });
});

describe("pruning attempt windows", () => {
  it("deletes the rows whose window is over and keeps the current ones", async () => {
    const now = Date.now();
    const over = `prune-over-${crypto.randomUUID()}@foxban.test`;
    const current = `prune-current-${crypto.randomUUID()}@foxban.test`;
    await seed(over, 3, now - WINDOW_MS);
    await seed(current, 3, now - WINDOW_MS + 1);
    await pruneLoginFailures(env, now);
    expect(await attemptsOf(over)).toBeNull();
    expect(await attemptsOf(current)).toMatchObject({ attempts: 3 });
  });
});
