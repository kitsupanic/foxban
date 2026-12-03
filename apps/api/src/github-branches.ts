import { DEVELOPMENT_TEXT_MAX, DevelopmentBranchSchema } from "@foxban/shared";
import { z } from "zod";
import { boardClient } from "./board-client";
import type { BranchWrite } from "./development-info";
import { createInstallationToken, getBranchHead, type GitHubBranchHead } from "./github";
import type { InstanceApp } from "./github-app";
import { routedBranchBoardIds } from "./github-branch-routes";
import { boardsNamedIn } from "./github-development";
import { readLiveRepo } from "./github-repos";

/**
 * `push` names the ref (`refs/heads/x`); `create` and `delete` name the bare ref and
 * its kind. None of them carries a usable clock (`create` and `delete` have none, and
 * `push` has only committer-supplied commit times), so none is trusted for state.
 */
const BranchEventSchema = z.object({
  ref: z.string(),
  ref_type: z.string().optional(),
  repository: z.object({ id: z.number().int(), full_name: z.string().min(1) }),
});

/** Whether the board's schema takes the name (at most 255 characters). A longer one is never shown, so it is not worth a GitHub read. */
export const branchNameFits = (name: string): boolean => DevelopmentBranchSchema.shape.name.safeParse(name).success;

function branchName(event: string, ref: string, refType: string | undefined): string | null {
  if (event === "push") return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  return refType === "branch" ? ref : null;
}

/**
 * Turns a `push`, `create` or `delete` event from a connected repo into development
 * info (ADR 0064). A board is told when the branch name holds one of its keys, or when
 * it already links the branch through the routing table, which is how a branch keeps
 * updating (and a delete still applies) after its board's key is edited or its card moves
 * to another board. Only then is the branch worth a GitHub call: it is re-read with an
 * installation token, so the card shows what GitHub says now (the new tip, or no branch
 * at all) whatever order the events arrive in. Returns whether any card changed.
 */
export async function handleBranchEvent(env: Env, app: InstanceApp, event: string, payload: unknown, installationId: number): Promise<boolean> {
  const { ref, ref_type, repository } = BranchEventSchema.parse(payload);
  const name = branchName(event, ref, ref_type);
  if (name === null || !branchNameFits(name)) return false;
  const boards = await boardsNamedIn(env, [name]);
  for (const boardId of await routedBranchBoardIds(env, repository.id, name)) {
    if (!boards.has(boardId)) boards.set(boardId, []);
  }
  if (boards.size === 0) return false;

  // `installationId` is the connected repo's own (the caller checked the event came from it). The token is scoped to
  // this repo but still reads any public repo, so the repo is read by id (ADR 0106): a late or redelivered event's
  // name may be stale (renamed, and a public repo took the name), and reading by it would show, or delete, the wrong branch.
  const observedAt = Date.now();
  const token = await createInstallationToken(env.GITHUB_API_BASE, app.appId, app.privateKey, installationId, [repository.id]);
  const live = await readLiveRepo(env, token, repository.id, repository.full_name);
  const head = await getBranchHead(env.GITHUB_API_BASE, token, live.fullName, name);
  return writeBranch(env, { id: repository.id, fullName: live.fullName }, name, head, observedAt, boards);
}

/**
 * Writes one branch's re-read (`head`, or null when it is gone) to each board that
 * names it. `observedAt` must be taken before the read, as it orders writes. Shared by
 * webhook events and the backfill, so both land the same way. True when any card changed.
 * `relink` is for a member asking for the branch on a card: it lifts that card's unlink, which an event never does.
 * A name or URL the board's schema refuses (over 255 or 2048 characters; a long non-ASCII name can fit and still
 * percent-encode past the URL's limit) is not shown at all, rather than failing the event or the whole repo's backfill on every retry.
 */
export async function writeBranch(
  env: Env,
  repository: { id: number; fullName: string },
  name: string,
  head: GitHubBranchHead | null,
  observedAt: number,
  boards: Map<string, number[]>,
  relink = false,
): Promise<boolean> {
  if (head && !DevelopmentBranchSchema.shape.url.safeParse(head.url).success) return false;
  const results = await Promise.all(
    [...boards].map(([boardId, taskNumbers]) => {
      const write: BranchWrite = {
        repositoryId: repository.id,
        repository: repository.fullName,
        name,
        head: head && { ...head, message: (head.message.split("\n", 1)[0] ?? "").slice(0, DEVELOPMENT_TEXT_MAX) },
        observedAt,
        taskNumbers,
        relink,
      };
      return boardClient(env, boardId).writeBranch(write);
    }),
  );
  return results.some(Boolean);
}
