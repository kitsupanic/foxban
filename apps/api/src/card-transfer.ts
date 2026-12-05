import { TRANSFER_TERMINAL_CODE, type CardDevelopment } from "@foxban/shared";
import { attachmentTransferObjectKey } from "./attachment-lifecycle";
import type { CardTransferReceipt, PreparedCardTransferBundle } from "./board-api";
import { BoardRetryError, boardClient, type Reply } from "./board-client";
import type { BranchWrite, PullRequestWrite } from "./development-info";

/**
 * The card transfer coordinator (ADRs 0038, 0048, 0061): the one place that knows
 * the saga's step order, its compensation, the destination receipt lookup and how
 * each participant's status maps to an outcome. `run` drives a transfer from the
 * Worker route; `settle` resolves a source lock against its destination, for the
 * alarm, the access fence, a stale-lock takeover and the release endpoint.
 *
 * It talks to the boards only through `SourceParticipant` / `DestinationParticipant`.
 * The real adapters below are thin wrappers over `boardClient`; tests pass fakes.
 */

type TransferIds = { transferId: string; sourceBoardId: string; cardId: string; destinationBoardId: string };
type ErrorBody = { error?: string; code?: string };
export type { Reply };
const ok = (r: Reply<unknown>) => r.status >= 200 && r.status < 300;

export interface SourceParticipant {
  prepare(): Promise<Reply<ErrorBody & { bundle?: PreparedCardTransferBundle }>>;
  /** 2xx: the source card is gone. 409 from a local adapter: the lock moved on, nothing was done. */
  finalize(): Promise<Reply>;
  /** 2xx: the lock was cleared. 409 from a local adapter: the lock moved on. */
  release(): Promise<Reply>;
  /** The card's pull requests and branches now; null when the card is gone. Throws when the board cannot answer. */
  development(): Promise<CardDevelopment | null>;
}

export interface DestinationParticipant {
  receipt(): Promise<Reply<ErrorBody & { receipt?: CardTransferReceipt }>>;
  /** The board's column ids; null when the board was deleted. Throws when the board cannot answer. */
  columnIds(): Promise<string[] | null>;
  /** 2xx when the board has room for this card (its size bounds, as import checks them); 409 with the refusal when not. */
  checkBounds(bundle: PreparedCardTransferBundle): Promise<Reply<ErrorBody>>;
  /** Fence the operation: answers the committed receipt, or records an abort tombstone. */
  abort(): Promise<Reply<ErrorBody & { committed?: boolean; aborted?: boolean; receipt?: CardTransferReceipt }>>;
  stageAttachment(attachment: { id: string; contentType: string; size: number; objectKey: string }): Promise<Reply>;
  /**
   * Copy one blob into the destination's transfer-scoped key; false when it could not (an R2 error, worth a retry),
   * "missing" when the source object is gone (no retry brings it back).
   */
  copyAttachment(sourceKey: string, destinationKey: string): Promise<boolean | "missing">;
  import(input: {
    destinationColumnId: string;
    assigneeId: string | null;
    bundle: PreparedCardTransferBundle;
  }): Promise<Reply<ErrorBody & { receipt?: CardTransferReceipt }>>;
  /** The imported card's pull requests and branches; null when it is missing or archived. Throws when the board cannot answer. */
  development(): Promise<CardDevelopment | null>;
  /** A webhook-shaped write to the destination board. Throws when the board refuses it. */
  writePullRequest(write: PullRequestWrite): Promise<unknown>;
  writeBranch(write: BranchWrite): Promise<unknown>;
}

export type RunOutcome =
  | { kind: "moved"; receipt: CardTransferReceipt }
  | {
      kind: "refused";
      status: 400 | 403 | 404 | 409 | 410 | 500 | 503;
      error: string;
      code?: typeof TRANSFER_TERMINAL_CODE | "access_change_pending";
    };

export type SettleOutcome =
  | { kind: "finalized" }
  | { kind: "released"; cleared: boolean }
  | { kind: "retry"; why: "unreachable" | "refused" | "mismatch" };

type Refused = Extract<RunOutcome, { kind: "refused" }>;

type Fence = { kind: "committed"; receipt: CardTransferReceipt } | { kind: "aborted" } | { kind: "retry"; why: "unreachable" | "refused" | "mismatch" };

const sameOperation = (receipt: CardTransferReceipt | undefined, ids: Omit<TransferIds, "destinationBoardId">): receipt is CardTransferReceipt =>
  !!receipt && receipt.transferId === ids.transferId && receipt.sourceBoardId === ids.sourceBoardId && receipt.cardId === ids.cardId;

/** Ask the destination to commit-or-abort this operation (ADR 0048 §3) and read its answer. */
async function fence(destination: DestinationParticipant, ids: Omit<TransferIds, "destinationBoardId">): Promise<Fence> {
  let reply;
  try {
    reply = await destination.abort();
  } catch {
    return { kind: "retry", why: "unreachable" };
  }
  // The receipt names another operation: import refuses it for good and receipts are never deleted, so this one can never commit.
  if (reply.status === 409 && reply.body.code === TRANSFER_TERMINAL_CODE) return { kind: "aborted" };
  if (!ok(reply)) return { kind: "retry", why: "refused" };
  if (!sameOperation(reply.body.receipt, ids)) return { kind: "retry", why: "mismatch" };
  if (reply.body.committed) return { kind: "committed", receipt: reply.body.receipt };
  if (reply.body.aborted) return { kind: "aborted" };
  return { kind: "retry", why: "refused" };
}

const terminal = (status: 409 | 410, error: string): Refused => ({ kind: "refused", status, error, code: TRANSFER_TERMINAL_CODE });
const failed = (error: string): Refused => ({ kind: "refused", status: 500, error });
const ACCESS_CHANGING: Refused = { kind: "refused", status: 503, error: "Board access is changing. Please retry.", code: "access_change_pending" };

function prepareRefusal({ status, body }: Reply): Refused {
  if (status === 404) return { kind: "refused", status: 404, error: "not found" };
  if (status === 403) return { kind: "refused", status: 403, error: "forbidden" };
  if (status === 503 && body.code === "access_change_pending") return ACCESS_CHANGING;
  if (status === 409) {
    if (body.code === TRANSFER_TERMINAL_CODE) return terminal(409, body.error ?? "transfer operation is no longer usable");
    if (body.error === "remove card links before transferring") return { kind: "refused", status: 409, error: body.error };
    return { kind: "refused", status: 409, error: "card transfer already in progress" };
  }
  return failed("could not prepare card transfer");
}

/**
 * Each attachment costs about three subrequests in the one invocation that runs the saga (stage, R2 get,
 * R2 put) and the Worker limit is about 1000, so a card past this could never move and every retry would
 * copy everything again. Refused before anything is copied.
 */
export const MAX_TRANSFER_ATTACHMENTS = 250;
/** The copy runs inside the source lock and the client's wait: a card whose files cannot be copied in that time never moves. */
export const MAX_TRANSFER_ATTACHMENT_BYTES = 1024 ** 3;
/** Comments and activities have no per-card bound, so the bundle is measured once before it is carried. */
export const MAX_TRANSFER_BUNDLE_CHARS = 16 * 1024 * 1024;
export const MISSING_ATTACHMENT_FILE = "An attachment's file is missing. Delete the attachment and try again.";

function importRefusal({ status, body }: Reply): Refused {
  if (status === 403) return { kind: "refused", status: 403, error: "forbidden" };
  if (status === 503 && body.code === "access_change_pending") return ACCESS_CHANGING;
  if (status === 400) return { kind: "refused", status: 400, error: body.error ?? "destination column not found" };
  // The destination board was deleted mid-transfer: stage and import both answer 410.
  if (status === 410) return terminal(410, "destination board was deleted");
  if (status === 409) {
    if (body.code === TRANSFER_TERMINAL_CODE) return terminal(409, body.error ?? "transfer operation is no longer usable");
    return { kind: "refused", status: 409, error: body.error ?? "card transfer conflict" };
  }
  return failed("could not import card");
}

/**
 * Webhooks keep linking the locked source card after prepare took the bundle (a push to
 * `fox-5-fix` names the old key), and finalize deletes those rows. So before finalize every pull
 * request and branch the source card holds that the destination card lacks is written to the
 * destination like a webhook naming its new task number. Updates of links the destination already
 * holds are left to the next event, which reaches it through the pointer the import wrote.
 * A link that lands after these reads and before finalize is still lost.
 */
async function carryLateLinks(source: SourceParticipant, destination: DestinationParticipant, taskNumber: number): Promise<void> {
  // The source first: when it holds nothing there is nothing to carry, so a destination that
  // cannot answer (deleted, or its access changing) does not hold the settled transfer back.
  const held = await source.development();
  if (!held || (held.pullRequests.length === 0 && held.branches.length === 0)) return;
  const landed = await destination.development();
  if (!landed) return;
  const pullRequests = new Set(landed.pullRequests.map((pr) => `${pr.repositoryId}#${pr.number}`));
  const branches = new Set(landed.branches.map((branch) => `${branch.repositoryId}:${branch.name}`));
  for (const pullRequest of held.pullRequests) {
    if (pullRequests.has(`${pullRequest.repositoryId}#${pullRequest.number}`)) continue;
    await destination.writePullRequest({ pullRequest, taskNumbers: [taskNumber] });
  }
  for (const { repositoryId, repository, name, ...head } of held.branches) {
    if (branches.has(`${repositoryId}:${name}`)) continue;
    // The source's `observedAt` is not on the read. 1 orders this copy before every real read: it
    // overwrites no row another destination card holds, and the next event for the branch replaces it.
    await destination.writeBranch({ repositoryId, repository, name, head, observedAt: 1, taskNumbers: [taskNumber] });
  }
}

/**
 * Run one transfer: receipt lookup → prepare → stage and copy attachments →
 * import → carry late links → finalize. A failure after prepare compensates: fence the destination,
 * then finalize the source if the destination had committed after all, or release
 * the source lock if it is now aborted. `destinationMembers` decides whether the
 * assignee survives the move.
 */
export async function run(
  ids: TransferIds,
  source: SourceParticipant,
  destination: DestinationParticipant,
  destinationColumnId: string,
  destinationMembers: ReadonlySet<string>,
): Promise<RunOutcome> {
  const finish = async (receipt: CardTransferReceipt): Promise<RunOutcome> => {
    // Like a failed finalize: the lock stays, and a retry (or the lock's settlement, which carries nothing) finishes.
    try {
      await carryLateLinks(source, destination, receipt.taskNumber);
    } catch (error) {
      return error instanceof BoardRetryError ? ACCESS_CHANGING : failed("transfer needs retry");
    }
    return ok(await source.finalize()) ? { kind: "moved", receipt } : failed("transfer needs retry");
  };

  const compensate = async (refusal: Refused): Promise<RunOutcome> => {
    const answer = await fence(destination, ids);
    if (answer.kind === "committed") return finish(answer.receipt);
    if (answer.kind !== "aborted" || !ok(await source.release())) return failed("transfer compensation failed; retry required");
    // The fence recorded an abort, so this id can never commit: mark it terminal so the client rotates it.
    return { ...refusal, code: TRANSFER_TERMINAL_CODE };
  };

  // A retry of an operation the destination already committed only finishes the source.
  const existing = await destination.receipt();
  // Neither can commit, so the client must rotate the id. The source lock goes first: an earlier compensation whose
  // release failed left it held, and the next id would be refused until the lock expired.
  if (existing.status === 409 || existing.status === 410) {
    if (!ok(await source.release())) return failed("transfer compensation failed; retry required");
    return existing.status === 409
      ? terminal(409, "transfer id already used for another transfer")
      : terminal(410, "transfer operation was aborted");
  }
  if (ok(existing)) {
    // No receipt in a success body is a broken answer, not a verdict: keep the id retryable.
    if (!existing.body.receipt) return failed("transfer needs retry");
    if (!sameOperation(existing.body.receipt, ids)) return terminal(409, "transfer operation identity mismatch");
    return finish(existing.body.receipt);
  }

  // A deleted column would only refuse at import, after every attachment was copied: one read refuses it first.
  // Compensated like an import refusal: a retry of an attempt killed mid-copy may still hold the source lock, which only
  // the fence-then-release frees. An unreadable or deleted board is left to prepare and import to answer.
  const columnIds = await destination.columnIds().catch(() => null);
  if (columnIds !== null && !columnIds.includes(destinationColumnId)) {
    return compensate({ kind: "refused", status: 400, error: "destination column not found" });
  }

  const prepared = await source.prepare();
  if (!ok(prepared) || !prepared.body.bundle) return prepareRefusal(prepared);
  const bundle = prepared.body.bundle;
  if (bundle.attachments.length > MAX_TRANSFER_ATTACHMENTS) {
    return compensate({ kind: "refused", status: 409, error: `This card has too many attachments to move (${MAX_TRANSFER_ATTACHMENTS} max). Delete some first.` });
  }
  if (bundle.attachments.reduce((sum, a) => sum + a.size, 0) > MAX_TRANSFER_ATTACHMENT_BYTES) {
    return compensate({ kind: "refused", status: 409, error: "This card's attachments are too large to move (1 GiB max). Delete some first." });
  }
  if (JSON.stringify(bundle).length > MAX_TRANSFER_BUNDLE_CHARS) {
    return compensate({ kind: "refused", status: 409, error: "This card has too much history to move. Delete some comments first." });
  }

  const assigneeId = bundle.card.assigneeId !== null && destinationMembers.has(bundle.card.assigneeId) ? bundle.card.assigneeId : null;

  // A full destination would only refuse at import, after every attachment was copied (and again on each retry): its
  // size bounds are asked first, on the rewritten description. Any other answer is left to import, which checks again.
  const bounds = await destination.checkBounds(bundle).catch(() => null);
  if (bounds?.status === 409) return compensate({ kind: "refused", status: 409, error: bounds.body.error ?? "destination board is full" });

  // Stage every lease before any blob lands, so a copied blob is never unowned.
  const destinationKey = (id: string) => attachmentTransferObjectKey(ids.destinationBoardId, ids.transferId, id);
  for (const a of bundle.attachments) {
    const staged = await destination.stageAttachment({ id: a.id, contentType: a.contentType, size: a.size, objectKey: destinationKey(a.id) });
    if (!ok(staged)) {
      const refusal = importRefusal(staged);
      return compensate(refusal.status === 500 ? failed("could not transfer attachments") : refusal);
    }
  }
  for (const a of bundle.attachments) {
    const copied = await destination.copyAttachment(a.objectKey, destinationKey(a.id));
    // A file gone from R2 fails every retry the same way: refused for good, so the user deletes the attachment instead.
    if (copied === "missing") return compensate({ kind: "refused", status: 409, error: MISSING_ATTACHMENT_FILE });
    if (!copied) return compensate(failed("could not transfer attachments"));
  }

  const imported = await destination.import({ destinationColumnId, assigneeId, bundle });
  if (!ok(imported) || !imported.body.receipt) return compensate(importRefusal(imported));
  return finish(imported.body.receipt);
}

/**
 * Settle one source lock: finalize if a destination committed, release once every
 * destination is fenced as aborted, otherwise `retry` and the lock stays.
 * A lock that names its destination has one; a legacy lock without one passes every
 * candidate board with `lookupFirst`, so committed receipts are read before any board
 * is fenced. Errors thrown by the source propagate to the caller.
 */
export async function settle(
  ids: Omit<TransferIds, "destinationBoardId">,
  source: Pick<SourceParticipant, "finalize" | "release">,
  destinations: DestinationParticipant[],
  lookupFirst = false,
): Promise<SettleOutcome> {
  const finalize = async (): Promise<SettleOutcome> => {
    await source.finalize();
    return { kind: "finalized" };
  };
  if (lookupFirst) {
    for (const destination of destinations) {
      let reply;
      try {
        reply = await destination.receipt();
      } catch {
        return { kind: "retry", why: "unreachable" };
      }
      if (ok(reply)) {
        const receipt = reply.body.receipt;
        if (sameOperation(receipt, ids) && receipt.taskNumber >= 0) return finalize();
      } else if (reply.status !== 404 && reply.status !== 410) {
        return { kind: "retry", why: "refused" };
      }
    }
  }
  for (const destination of destinations) {
    const answer = await fence(destination, ids);
    if (answer.kind === "committed") return finalize();
    if (answer.kind === "retry") return answer;
  }
  return { kind: "released", cleared: ok(await source.release()) };
}

/** The source board over its internal endpoints. `userId` is the actor prepare admits. */
export function boardSource(env: Env, ids: TransferIds, userId: string): SourceParticipant {
  const board = boardClient(env, ids.sourceBoardId).transfer;
  const body = { transferId: ids.transferId, cardId: ids.cardId, destinationBoardId: ids.destinationBoardId };
  return {
    prepare: () => board.prepare(userId, body),
    finalize: () => board.finalize(body),
    release: () => board.release(body),
    development: () => boardClient(env, ids.sourceBoardId).cardDevelopment(ids.cardId),
  };
}

/** The destination board over its internal endpoints, plus the R2 copy into it. `userId` is needed only to stage and import. */
export function boardDestination(env: Env, ids: TransferIds, userId?: string): DestinationParticipant {
  const client = boardClient(env, ids.destinationBoardId);
  const board = client.transfer;
  const operation = { transferId: ids.transferId, sourceBoardId: ids.sourceBoardId, cardId: ids.cardId };
  return {
    development: () => client.cardDevelopment(ids.cardId),
    writePullRequest: (write) => client.writePullRequest(write),
    writeBranch: (write) => client.writeBranch(write),
    columnIds: async () => (await client.transferOptions())?.map((column) => column.id) ?? null,
    receipt: () => board.receipt(operation),
    abort: () => board.abort(operation),
    checkBounds: (bundle) =>
      board.check({
        description: bundle.card.description,
        checklistItems: bundle.checklistItems.length,
        attachments: bundle.attachments.length,
        labels: bundle.labels.map(({ name, color }) => ({ name, color })),
      }),
    stageAttachment: (attachment) => client.stageAttachment(userId, attachment),
    import: ({ destinationColumnId, assigneeId, bundle }) =>
      board.import(userId, { transferId: ids.transferId, sourceBoardId: ids.sourceBoardId, destinationColumnId, assigneeId, bundle }),
    async copyAttachment(sourceKey, destinationKey) {
      try {
        const object = await env.ATTACHMENTS.get(sourceKey);
        if (object === null) return "missing";
        const meta = object.httpMetadata;
        await env.ATTACHMENTS.put(destinationKey, object.body, {
          httpMetadata: meta
            ? {
                contentType: meta.contentType,
                contentLanguage: meta.contentLanguage,
                contentDisposition: meta.contentDisposition,
                contentEncoding: meta.contentEncoding,
                cacheControl: meta.cacheControl,
                cacheExpiry: meta.cacheExpiry,
              }
            : undefined,
          customMetadata: object.customMetadata,
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}
