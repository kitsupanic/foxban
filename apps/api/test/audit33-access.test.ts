import { SELF, applyD1Migrations, createExecutionContext, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../src/index";
import { firstWorkspaceId } from "./first-workspace";

/**
 * Audit 33, access changes: a reservation whose response is lost, or that a concurrent request with the same attempt
 * id made first, is driven on instead of answered as refused.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

const ORIGIN = "https://foxban.test";

function post(path: string, body: unknown, cookie?: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

/** An Operator (`@foxban.test` signs up as an admin, see admin-signups.ts). */
async function signup(): Promise<{ cookie: string; id: string }> {
  const response = await post("/auth/signup", { email: `audit33-${crypto.randomUUID()}@foxban.test`, name: "Audit", password: "correct horse battery" });
  expect(response.status).toBe(200);
  return { cookie: response.headers.get("set-cookie")!.split(";")[0]!, id: (await response.json<{ id: string }>()).id };
}

async function newBoard(cookie: string): Promise<string> {
  const key = `T${crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  const response = await post("/boards", { name: key, key, workspaceId: await firstWorkspaceId(cookie) }, cookie);
  expect(response.status).toBe(200);
  return (await response.json<{ id: string }>()).id;
}

/**
 * Sends the request with `around` in place of its first D1 batch, the reservation; `run` is that batch. `down` makes
 * every later query fail.
 */
async function aroundReservation(path: string, body: unknown, cookie: string, around: (run: () => Promise<unknown>) => Promise<unknown>, d1 = { down: false }) {
  let reserving = true;
  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === "batch" && reserving) {
        return (statements: D1PreparedStatement[]) => {
          reserving = false;
          return around(() => target.batch(statements));
        };
      }
      if (d1.down) throw new Error("D1 unavailable");
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return (await worker.fetch!(
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }) as never,
    { ...env, DB: db } as unknown as typeof env,
    createExecutionContext(),
  )) as Response;
}

const operation = (id: string) => env.DB.prepare("SELECT phase, outcome FROM access_change_operations WHERE id = ?").bind(id).first();
const isMember = async (boardId: string, userId: string) =>
  (await env.DB.prepare("SELECT 1 FROM board_members WHERE board_id = ? AND user_id = ?").bind(boardId, userId).first()) !== null;

describe("a reservation that did not answer", () => {
  it("is driven on when it committed and only its response was lost", async () => {
    const owner = await signup();
    const target = await signup();
    const boardId = await newBoard(owner.cookie);
    const operationId = crypto.randomUUID();

    const response = await aroundReservation(`/boards/${boardId}/members`, { userId: target.id, operationId }, owner.cookie, async (run) => {
      await run();
      throw new Error("Network connection lost.");
    });

    expect(response.status).toBe(200);
    expect(await operation(operationId)).toEqual({ phase: "completed", outcome: "committed" });
    expect(await isMember(boardId, target.id)).toBe(true);
  });

  it("answers 500, not a refusal, when the journal cannot be read either; the same id then finishes it", async () => {
    const owner = await signup();
    const target = await signup();
    const boardId = await newBoard(owner.cookie);
    const body = { userId: target.id, operationId: crypto.randomUUID() };
    const d1 = { down: false };

    const response = await aroundReservation(`/boards/${boardId}/members`, body, owner.cookie, async (run) => {
      await run();
      d1.down = true;
      throw new Error("Network connection lost.");
    }, d1);

    expect(response.status).toBe(500);
    expect((await post(`/boards/${boardId}/members`, body, owner.cookie)).status).toBe(200);
    expect(await isMember(boardId, target.id)).toBe(true);
  });

  it("is driven on when a concurrent request with its id reserved first, and refused when that one asked for something else", async () => {
    const owner = await signup();
    const target = await signup();
    const boardId = await newBoard(owner.cookie);
    const path = `/boards/${boardId}/members`;
    const same = { userId: target.id, operationId: crypto.randomUUID() };
    const response = await aroundReservation(path, same, owner.cookie, async (run) => {
      expect((await post(path, same, owner.cookie)).status).toBe(200);
      return run();
    });
    expect(response.status).toBe(200);
    expect(await operation(same.operationId)).toEqual({ phase: "completed", outcome: "committed" });

    const operationId = crypto.randomUUID();
    const first = await signup();
    const second = await signup();
    const refused = await aroundReservation(path, { userId: second.id, operationId }, owner.cookie, async (run) => {
      expect((await post(path, { userId: first.id, operationId }, owner.cookie)).status).toBe(200);
      return run();
    });
    expect(refused.status).toBe(409);
    expect(await isMember(boardId, first.id)).toBe(true);
    expect(await isMember(boardId, second.id)).toBe(false);
  });
});
