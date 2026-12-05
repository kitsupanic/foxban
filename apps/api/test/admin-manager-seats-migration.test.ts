import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("admin manager seat migration 0038 (ADR 0130)", () => {
  it("deletes a manager seat held by an admin of the board's workspace, and nothing else", async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name < "0038"));
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users(id,email,name,password_hash,created_at) VALUES ('admin','a@x.test','a','h',1), ('member','m@x.test','m','h',1), ('away','o@x.test','o','h',1)`,
      ),
      env.DB.prepare(`INSERT INTO workspaces(id,name,owner_id,created_at,updated_at) VALUES ('w','W','admin',1,1), ('v','V','away',1,1)`),
      // 'away' administers V, not W.
      env.DB.prepare(
        `INSERT INTO workspace_members(workspace_id,user_id,role,created_at,updated_at)
         VALUES ('w','admin','admin',1,1), ('w','member','member',1,1), ('w','away','member',1,1), ('v','away','admin',1,1)`,
      ),
      env.DB.prepare(
        `INSERT INTO boards(id,name,board_key,owner_id,workspace_id,access_mode,created_at)
         VALUES ('b','B','BB','member','w','restricted',1), ('c','C','CC','member','w','restricted',1)`,
      ),
      // The admin's seat goes. A seat held by an admin of another workspace, and an admin's plain row, stay.
      env.DB.prepare(
        `INSERT INTO board_members(board_id,user_id,role)
         VALUES ('b','admin','manager'), ('b','member','member'), ('b','away','manager'), ('c','admin','member')`,
      ),
    ]);

    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

    const { results } = await env.DB.prepare("SELECT board_id AS b, user_id AS u, role FROM board_members ORDER BY board_id, user_id").all();
    expect(results).toEqual([
      { b: "b", u: "away", role: "manager" },
      { b: "b", u: "member", role: "member" },
      { b: "c", u: "admin", role: "member" },
    ]);
  });
});
