import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("first workspace", () => {
  it("names a new account's workspace after them, with them as its admin", async () => {
    await env.DB.prepare(
      `INSERT INTO users(id,email,name,password_hash,created_at) VALUES('ada','ada@example.test','Ada Lovelace','hash',?)`,
    )
      .bind(Date.now())
      .run();
    expect(
      await env.DB.prepare(
        `SELECT w.id,w.name,w.owner_id AS ownerId,w.default_board_access AS access,wm.role FROM workspaces w JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id='ada' WHERE w.owner_id='ada'`,
      ).first(),
    ).toEqual({
      id: "personal_ada",
      name: "Ada Lovelace's workspace",
      ownerId: "ada",
      access: "restricted",
      role: "admin",
    });
  });

  it("fits a long name into the 40-character workspace name limit", async () => {
    const long = "Bartholomew ".repeat(10).trim();
    await env.DB.prepare(
      `INSERT INTO users(id,email,name,password_hash,created_at) VALUES('long','long@example.test',?,'hash',?)`,
    )
      .bind(long, Date.now())
      .run();
    const row = await env.DB.prepare(`SELECT name FROM workspaces WHERE id='personal_long'`).first<{ name: string }>();
    expect(row?.name).toBe("Bartholomew Bartholomew Bart's workspace");
  });
});
