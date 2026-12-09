import { applyD1Migrations, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { VIEWERS_OF_SUBJECTS_SQL, VISIBLE_TO_VIEWERS_SQL } from "../src/presence-do";

/**
 * A snapshot reads a workspace's members once, not once per board, and still shows exactly the
 * people the presence visibility rule allows.
 */
beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

type Board = { mode: "workspace" | "restricted"; owner: string; grants?: string[] };

/** A workspace with these members (the first is its admin) and boards; a board's `grants` are its `board_members` rows. */
async function workspace(id: string, members: string[], boards: Board[]): Promise<void> {
  const users = new Set([...members, ...boards.flatMap((board) => [board.owner, ...(board.grants ?? [])])]);
  await env.DB.batch([
    ...[...users].map((user) =>
      env.DB.prepare(
        "INSERT OR IGNORE INTO users(id, email, name, password_hash, created_at) VALUES (?, ?, ?, 'hash', 1)",
      ).bind(user, `${user}@case33.test`, user),
    ),
    env.DB.prepare("INSERT INTO workspaces(id, name, owner_id, created_at, updated_at) VALUES (?, ?, ?, 1, 1)").bind(
      id,
      id,
      members[0]!,
    ),
    ...members.map((user, i) =>
      env.DB.prepare(
        "INSERT OR REPLACE INTO workspace_members(workspace_id, user_id, role, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
      ).bind(id, user, i === 0 ? "admin" : "member"),
    ),
    ...boards.flatMap(({ mode, owner, grants = [] }, i) => [
      env.DB.prepare(
        "INSERT INTO boards(id, name, owner_id, board_key, workspace_id, access_mode, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)",
      ).bind(`${id}-${i}`, id, owner, `${id}${i}`.replaceAll("-", "").toUpperCase(), id, mode),
      ...grants.map((user) =>
        env.DB.prepare("INSERT OR IGNORE INTO board_members(board_id, user_id, role) VALUES (?, ?, 'member')").bind(
          `${id}-${i}`,
          user,
        ),
      ),
    ]),
  ]);
}

const read = (...viewers: string[]) =>
  env.DB.prepare(VISIBLE_TO_VIEWERS_SQL).bind(JSON.stringify(viewers)).all<{ viewer: string; id: string }>();
const seenBy = async (viewer: string) => (await read(viewer)).results.map((row) => row.id).sort();

describe("who a presence snapshot shows", () => {
  it("shows workspace members, only granted ones on a Private board, never a guest, and a removed creator as the owner", async () => {
    // `pa` administers, `pb` and `pc` are members, `pg` is a guest on both boards; `pr` made a board and has left.
    await workspace(
      "pw-open",
      ["pa", "pb", "pc"],
      [
        { mode: "workspace", owner: "pa", grants: ["pa", "pg"] },
        { mode: "workspace", owner: "pr" },
      ],
    );
    await workspace(
      "pw-private",
      ["qa", "qb", "qc"],
      [{ mode: "restricted", owner: "qa", grants: ["qa", "qb", "qg"] }],
    );

    const open = ["pa", "pb", "pc", "pr"];
    expect(await seenBy("pb")).toEqual(open);
    // The guest opens only the board they hold a row on, so not the one `pr` made; its members show.
    expect(await seenBy("pg")).toEqual(["pa", "pb", "pc"]);
    // The creator who left opens nothing.
    expect(await seenBy("pr")).toEqual([]);

    // The Private board shows its granted workspace members to whoever opens it: an admin, a grant holder, a guest.
    for (const viewer of ["qa", "qb", "qg"]) expect(await seenBy(viewer)).toEqual(["qa", "qb"]);
    expect(await seenBy("qc")).toEqual([]);

    // Several viewers at once: each pair once, as alone.
    const { results } = await read("pb", "qb", "qc");
    expect(results.map((row) => `${row.viewer} ${row.id}`).sort()).toEqual([
      ...open.map((id) => `pb ${id}`),
      "qb qa",
      "qb qb",
    ]);
  });

  it("sends live updates to exactly the viewers a snapshot shows the person to", async () => {
    // The fixtures above: a Workspace board with a guest, a board whose creator left, a Private board with a guest and an ungranted member.
    const everyone = JSON.stringify(["pa", "pb", "pc", "pg", "pr", "qa", "qb", "qc", "qg"]);
    const snapshot = await env.DB.prepare(VISIBLE_TO_VIEWERS_SQL).bind(everyone).all<{ viewer: string; id: string }>();
    const live = await env.DB.prepare(VIEWERS_OF_SUBJECTS_SQL)
      .bind(everyone, everyone)
      .all<{ subject: string; id: string }>();
    const shown = snapshot.results.map((row) => `${row.viewer} sees ${row.id}`).sort();
    expect(live.results.map((row) => `${row.id} sees ${row.subject}`).sort()).toEqual(shown);
    // The Private board's branch decides something here: the guest sees its granted members and not the ungranted one.
    expect(shown).toContain("qg sees qb");
    expect(shown).not.toContain("qg sees qc");
  });

  it("reads a workspace's members once for a viewer, not once per board", async () => {
    const members = Array.from({ length: 20 }, (_, i) => `rm${i}`);
    const boards = Array.from({ length: 20 }, (): Board => ({ mode: "workspace", owner: "rm0" }));
    await workspace("pw-rows", members, boards);
    const { results, meta } = await read("rm1");
    expect(results).toHaveLength(20);
    // 20 boards x 20 members alone would be 400.
    expect(meta.rows_read).toBeLessThan(250);
  });
});
