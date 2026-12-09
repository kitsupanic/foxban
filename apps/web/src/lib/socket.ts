import { useCallback, useEffect, useRef, useState } from "react";
import { isCancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  REALTIME_PROTOCOL_VERSION,
  SESSION_REVOKED_CLOSE,
  ServerMessageSchema,
  type Card,
  type ClientMessage,
  type Comment,
  type ServerMessage,
} from "@foxban/shared";
import { api } from "./api";
import { requestAppUpdateCheck } from "./app-update";
import { leaveRevokedSession } from "./auth";
import { boardQueryKey } from "./board-cache";
import { invalidateCardActivity, recordActivities } from "./activity";
import { invalidateDevelopmentQueries } from "./card-development";
import {
  commentCursorParam,
  mergeOlderPage,
  pageCursor,
  readCommentPages,
  type CardCommentsLoaded,
  type CardCommentsPage,
  type CommentCursor,
} from "./comment-pages";
import {
  BOARD_AUTHORED_RESYNC_CLOSE,
  planBoardReconnect,
  STABLE_CONNECTION_MS,
  type AccessProbe,
  watchResume,
} from "./access-attempt";
import type { BoardState } from "./apply-mutation";
import { BoardReconciler, isMutationPresentInBoardState, isWrittenSinceSent } from "./reconciliation";
import { withoutControlText } from "./outgoing-text";
import { openSocket, SOCKET_OPEN, type AppSocket } from "./socket-factory";

/** An optimistic mutation is rolled back if neither its echo nor an error arrives in time. */
const PENDING_TIMEOUT_MS = 5_000;

/** Returns false when the mutation was dropped (no open socket, or no snapshot yet). */
export type SendMutation = (msg: ClientMessage) => boolean;

/**
 * Board state, or undefined until the first snapshot lands. There is no REST
 * load: the query cache is written exclusively by `useBoardSocket`, so the
 * query itself is permanently disabled and never fetches. The socket lives and
 * dies with this observer (both in BoardView), and each mount starts a fresh
 * reconciler from a new snapshot, so a left board is collected after the
 * default `gcTime` like any other query.
 */
export function useBoardState(boardId: string): BoardState | undefined {
  const { data } = useQuery({
    queryKey: boardQueryKey(boardId),
    queryFn: (): Promise<BoardState> => Promise.reject(new Error("board state arrives over the WebSocket snapshot")),
    enabled: false,
    staleTime: Infinity,
  });
  return data;
}

/**
 * Board events for a domain module that tracks more than the cache (the attachment
 * lifecycle). Each is called where the socket itself acts on the same fact.
 */
export type BoardEventObserver = {
  /** A snapshot is about to replace the base; it supersedes all earlier evidence. */
  /** The socket's snapshot (one per connect()), which settles what was in flight. */
  snapshot?(msg: Extract<ServerMessage, { type: "snapshot" }>): void;
  /** An accepted broadcast, before the reconciler applies it. `own`: an echo of a mutation this client sent. */
  message?(msg: ServerMessage, own: boolean): void;
  /** An optimistic mutation went out; the cache before and after it. */
  sent?(msg: ClientMessage, before: BoardState, after: BoardState): void;
  /** An own pending mutation left the pending set: acked, rejected, timed out or rolled back. A transport close is not one. */
  resolved?(mutationId: string): void;
  /** The socket stopped reconnecting (the reconnect budget ran out, or the session ended); nothing settles until a manual retry. */
  halted?(): void;
};

type CommentMessage = Extract<ClientMessage, { type: "comment.create" | "comment.update" | "comment.delete" }>;
const isCommentMessage = (msg: ClientMessage | ServerMessage): msg is CommentMessage =>
  msg.type === "comment.create" || msg.type === "comment.update" || msg.type === "comment.delete";

export type MutationSettledStatus = "accepted" | "rejected" | "timeout" | "uncertain" | "verified-retry";
export type MutationSettledCallback = (outcome: {
  mutationId: string;
  status: MutationSettledStatus;
  error?: string;
}) => void;

/**
 * Owns the single WebSocket for `boardId`. Inbound snapshots initialize or reset
 * the authoritative base state and populate the query cache. Accepted mutation
 * broadcasts (both peer mutations and own accepted echoes) apply in server order
 * to the authoritative base state; own echoes retire their rollback timer and
 * pending entry. Remaining pending optimistic mutations are then rebased in send
 * order on top of the updated authoritative base state to keep the cache convergent.
 */
export function useBoardSocket(
  boardId: string,
  handlers: {
    /**
     * What the route's authoritative metadata read reports: a pending access
     * change is retried as a transition, never charged to the transport budget.
     */
    accessChangePending?: boolean;
    /** `dataUpdatedAt` of that read, so a stale success cannot claim the board is ready. */
    accessCheckedAt?: number;
    /** Read through a ref, so a new observer never restarts the connection. */
    events?: BoardEventObserver;
  } = {},
): {
  connected: boolean;
  accessState: "ready" | "transitioning";
  /** A snapshot has landed since this hook mounted: until then the cached board may be a stale copy from an earlier visit. */
  synced: boolean;
  handshakeFailed: boolean;
  /** The server ended this session (close `SESSION_REVOKED_CLOSE`): terminal, nothing reconnects. */
  signedOut: boolean;
  retry: () => void;
  sendMutation: SendMutation;
  subscribeMutation: (mutationId: string, callback: MutationSettledCallback) => () => void;
  retireTrackedMutation: (mutationId: string) => void;
  cardCommentsQuery: (cardId: string) => {
    queryKey: readonly unknown[];
    queryFn: (context: { signal: AbortSignal }) => Promise<CardCommentsLoaded>;
    gcTime: number;
  };
  /** Loads the next older page of one card's comments into the board state; a no-op when all of them are loaded. */
  loadOlderCardComments: (cardId: string) => Promise<void>;
} {
  const queryClient = useQueryClient();
  const accessProbeRef = useRef({ pending: false, checkedAt: 0 });
  accessProbeRef.current = {
    pending: handlers.accessChangePending ?? false,
    checkedAt: handlers.accessCheckedAt ?? 0,
  };
  const eventsRef = useRef(handlers.events);
  eventsRef.current = handlers.events;
  const [connected, setConnected] = useState(false);
  const [handshakeFailed, setHandshakeFailed] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  // Ready until a 4010 close or a pending probe says otherwise: a board revisited from the cache is
  // not "changing access" just because its first snapshot has not landed (`synced` says that).
  const [accessState, setAccessState] = useState<"ready" | "transitioning">("ready");
  const [synced, setSynced] = useState(false);
  // Bumped by `retry()` to tear the connect loop down and start it over.
  const [attemptEpoch, setAttemptEpoch] = useState(0);
  const socketRef = useRef<AppSocket | null>(null);
  // Set by the connect loop: drops an OPEN socket and reconnects at once, free.
  const resyncRef = useRef<((reason: string) => void) | null>(null);
  // Built once by the lazy initializer; like the ref it replaces, it keeps the first boardId's reconciler.
  const [reconcilerRef] = useState(() => ({ current: new BoardReconciler(boardId) }));
  // False from connect() until this socket's snapshot lands: before it, the base is the previous socket's.
  const snapshotSeenRef = useRef(false);
  const pendingTimersRef = useRef(new Map<string, number>());
  // Instant-mutation timeouts in a row with no server frame between them.
  const silentTimeoutsRef = useRef(0);
  const mutationSubscribersRef = useRef(new Map<string, Set<MutationSettledCallback>>());
  // `sentOver`: a `card.update`'s card as last confirmed when it was sent (or a `checklist.update`'s base text), so a snapshot can tell lost from written over.
  const pendingSentMutationsRef = useRef(
    new Map<string, { msg: ClientMessage; sentOver?: { updatedAt?: Card["updatedAt"]; text?: string } }>(),
  );
  // Bumped by every comment frame for a card and by every snapshot: a comment read that saw either land mid-flight is retried.
  const commentReadsRef = useRef({ snapshots: 0, byCard: new Map<string, number>() });
  // Per card, how far its thread is loaded: the cursor after the last page read (null: all of it).
  const commentCursorsRef = useRef(new Map<string, CommentCursor | null>());
  // False once this hook unmounts (the board was left, or access was denied and the caches cleared):
  // a read that settles after it must not put the board back into the cache.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchCommentPage = useCallback(
    async (cardId: string, before: CommentCursor | null, signal?: AbortSignal): Promise<CardCommentsPage> => {
      const response = await api.boards[":id"].cards[":cardId"].comments.$get(
        { param: { id: boardId, cardId }, query: before === null ? {} : { before: commentCursorParam(before) } },
        { init: { signal } },
      );
      if (!response.ok) throw new Error("Could not load the card's comments.");
      const page = (await response.json()) as { comments: Comment[]; nextBefore?: string | null };
      return { comments: page.comments, nextBefore: page.nextBefore ?? null };
    },
    [boardId],
  );

  /**
   * One card's comments: the snapshot has only counts, so the open card
   * reads them and installs them into the reconciler's base. The query's data is
   * just "loaded"; the comments themselves live in the board state like any entity.
   */
  const cardCommentsQuery = useCallback(
    (cardId: string) => ({
      queryKey: ["card-comments", boardId, cardId] as const,
      queryFn: async ({ signal }: { signal: AbortSignal }): Promise<CardCommentsLoaded> => {
        const generation = () => commentReadGeneration(commentReadsRef.current, cardId);
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = generation();
          const loadedTo = commentCursorsRef.current.get(cardId);
          // Down to where the thread was loaded, so every comment shown (and any write to it) is reread.
          const { comments, cursor } = await readCommentPages(
            (page) => fetchCommentPage(cardId, page, signal),
            loadedTo,
          );
          // A frame or snapshot that landed mid-read may or may not be in it, and an older page loaded
          // mid-read would be dropped by installing this one: read again.
          if (generation() !== before || commentCursorsRef.current.get(cardId) !== loadedTo) continue;
          const cacheState = reconcilerRef.current.installCardComments(cardId, comments, cursor);
          if (!cacheState) throw new Error("The board is not loaded yet.");
          commentCursorsRef.current.set(cardId, cursor);
          queryClient.setQueryData<BoardState>(boardQueryKey(boardId), cacheState);
          return { hasMore: cursor !== null };
        }
        throw new Error("The card's comments kept changing while loading.");
      },
      // A remount starts a reconciler with no comments and no cursors: never serve it this mount's leftover entry.
      gcTime: 0,
    }),
    [boardId, queryClient, fetchCommentPage],
  );

  const loadOlderCardComments = useCallback(
    async (cardId: string): Promise<void> => {
      const generation = () => commentReadGeneration(commentReadsRef.current, cardId);
      for (let attempt = 0; attempt < 3; attempt++) {
        const cursor = commentCursorsRef.current.get(cardId);
        if (!cursor) return;
        const before = generation();
        const page = await fetchCommentPage(cardId, cursor);
        if (!mountedRef.current) return;
        // A frame, snapshot or reread that landed mid-read may have moved past this page: read again.
        if (generation() !== before || commentCursorsRef.current.get(cardId) !== cursor) continue;
        // The base only: an own comment the server has not echoed yet is a pending mutation, rebased on top.
        const known =
          reconcilerRef.current.getBaseState()?.comments.filter((comment) => comment.cardId === cardId) ?? [];
        // What is already loaded is as new as this page or newer, so it wins; what the page's range no longer holds goes.
        const next = pageCursor(page);
        const cacheState = reconcilerRef.current.installCardComments(cardId, mergeOlderPage(known, page, cursor), next);
        if (!cacheState) throw new Error("The board is not loaded yet.");
        commentCursorsRef.current.set(cardId, next);
        queryClient.setQueryData<BoardState>(boardQueryKey(boardId), cacheState);
        // Only while the card is open: a closed one's entry is gone, and a new one would claim its comments are loaded.
        queryClient.setQueryData<CardCommentsLoaded>(
          ["card-comments", boardId, cardId],
          (known) => known && { hasMore: next !== null },
        );
        return;
      }
      throw new Error("The card's comments kept changing while loading.");
    },
    [boardId, queryClient, fetchCommentPage],
  );

  const subscribeMutation = useCallback((mutationId: string, callback: MutationSettledCallback) => {
    let subs = mutationSubscribersRef.current.get(mutationId);
    if (!subs) {
      subs = new Set();
      mutationSubscribersRef.current.set(mutationId, subs);
    }
    subs.add(callback);
    return () => {
      subs.delete(callback);
      if (subs.size === 0) mutationSubscribersRef.current.delete(mutationId);
    };
  }, []);

  const retireTrackedMutation = useCallback((mutationId: string) => {
    pendingSentMutationsRef.current.delete(mutationId);
    mutationSubscribersRef.current.delete(mutationId);
  }, []);
  const notifyMutation = useCallback((mutationId: string, status: MutationSettledStatus, error?: string) => {
    if (status !== "uncertain" && status !== "timeout" && status !== "verified-retry") {
      pendingSentMutationsRef.current.delete(mutationId);
    }
    const subs = mutationSubscribersRef.current.get(mutationId);
    // Nobody can retry an unsubscribed instant mutation, and a late echo still applies as a peer frame.
    if (!subs && status === "timeout") pendingSentMutationsRef.current.delete(mutationId);
    if (!subs) return;
    if (status !== "uncertain" && status !== "timeout" && status !== "verified-retry") {
      mutationSubscribersRef.current.delete(mutationId);
    }
    for (const sub of Array.from(subs)) {
      sub({ mutationId, status, error });
    }
  }, []);

  const rollback = useCallback(
    (mutationId: string, reason: "timeout" | "rejected" = "timeout", error?: string) => {
      eventsRef.current?.resolved?.(mutationId);
      const timer = pendingTimersRef.current.get(mutationId);
      if (timer !== undefined) {
        clearTimeout(timer);
        pendingTimersRef.current.delete(mutationId);
      }
      const outcome = reconcilerRef.current.rollback(mutationId);
      if (outcome.removed && outcome.cacheState) {
        queryClient.setQueryData<BoardState>(boardQueryKey(boardId), outcome.cacheState);
      }
      notifyMutation(mutationId, reason, error);

      // On live-socket timeout of an authored operation requiring authoritative settlement verification,
      // initiate resync by closing the transport so the subsequent reconnect snapshot resolves it.
      // Subscribed mutations, attachment uploads included, close it on the first timeout (ADR 0020).
      // An unsubscribed instant mutation's timeout only rolls back, but a second one in a row with no
      // server frame between them means the socket is silently dead (sleep, network handover): close too.
      if (reason === "timeout") {
        const ws = socketRef.current;
        const subscribed = mutationSubscribersRef.current.has(mutationId);
        if (!subscribed) silentTimeoutsRef.current += 1;
        if (ws && ws.readyState === SOCKET_OPEN && (subscribed || silentTimeoutsRef.current >= 2)) {
          silentTimeoutsRef.current = 0;
          resyncRef.current?.(subscribed ? "authored operation timeout resync" : "silent socket resync");
        }
      }
    },
    [boardId, queryClient, notifyMutation],
  );
  const retry = useCallback(() => {
    setHandshakeFailed(false);
    setAttemptEpoch((epoch) => epoch + 1);
  }, []);
  useEffect(() => {
    let unmounted = false;
    let attempt = 0;
    let consecutiveFailures = 0;
    // When the current run of failures began: a spent budget stops the loop only once it is old enough.
    let failingSince = 0;
    // True once the failure budget ran out: only a manual or network-return retry restarts.
    let stopped = false;
    // Set by the server's 4010 and cleared by a snapshot or a fresh metadata read.
    let inTransition = false;
    let transitionStartedAt = 0;
    let retryTimer: number | undefined;
    // What `retryTimer` will run, while it is waiting: null when a socket is connecting or open, or the loop stopped.
    let pendingRetry: (() => void) | null = null;
    let stableTimer: number | undefined;
    setHandshakeFailed(false);
    const scheduleRetry = (run: () => void, delayMs: number) => {
      pendingRetry = run;
      retryTimer = window.setTimeout(() => {
        pendingRetry = null;
        run();
      }, delayMs);
    };
    /**
     * A reconnect snapshot replaces the authoritative base; discard its old
     * pending mutations instead of rebasing them onto the new snapshot.
     */
    const discardPending = () => {
      for (const timer of pendingTimersRef.current.values()) clearTimeout(timer);
      pendingTimersRef.current.clear();
      const clearedEntries = reconcilerRef.current.clearPending();
      for (const entry of clearedEntries) {
        notifyMutation(entry.msg.mutationId, "uncertain");
      }
    };

    /**
     * The snapshot carries no comments, so a comment write left uncertain is
     * settled by a fresh read of its card. An unreadable card leaves it unverified, and
     * the user decides whether to retry.
     */
    const verifyComment = async (mutationId: string, msg: CommentMessage) => {
      let present = false;
      try {
        // A transient failure must not settle it: "not verified" invites a resend the server then refuses as a duplicate.
        await queryClient.fetchQuery({ ...cardCommentsQuery(msg.cardId), staleTime: 0, retry: 2 });
        const base = reconcilerRef.current.getBaseState();
        present = base !== null && isMutationPresentInBoardState(base, msg);
      } catch (error) {
        // Cancelled by a later snapshot (which verifies it again) or an access loss: stay uncertain.
        if (isCancelledError(error)) return;
        present = false;
      }
      // Settled meanwhile: retired, or answered by a later snapshot's read.
      if (unmounted || !pendingSentMutationsRef.current.has(mutationId)) return;
      notifyMutation(mutationId, present ? "accepted" : "verified-retry");
    };

    const handleMessage = (ws: AppSocket, raw: string) => {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        console.warn("board socket: unparseable frame");
        ws.close();
        return;
      }
      const parsed = ServerMessageSchema.safeParse(json);
      if (!parsed.success) {
        if (isTaggedMessage(json)) {
          const issuePaths = parsed.error.issues.map((i) => i.path.join(".")).filter(Boolean);
          console.warn("board socket: unsupported message, resyncing", {
            type: json.type,
            issues: issuePaths,
          });
          ws.close();
          return;
        }
        console.warn("board socket: unknown message");
        return;
      }
      const msg = parsed.data;
      if (msg.type === "github.invalidated") {
        // A development-info hint, not data: mark the caches stale and let the
        // next authoritative read install the truth.
        invalidateDevelopmentQueries(queryClient, boardId);
      }
      if (msg.type === "activity.recorded") recordActivities(queryClient, boardId, msg.activities);
      // A card moved here from another board may bring pull requests the card fronts show, and history from
      // its time there: a cached read of it (it was here before) is stale.
      if (msg.type === "card.imported") {
        invalidateDevelopmentQueries(queryClient, boardId);
        void queryClient.invalidateQueries({ queryKey: ["card-activity", boardId, msg.card.id] });
      }
      if (isCommentMessage(msg)) {
        const { byCard } = commentReadsRef.current;
        byCard.set(msg.cardId, (byCard.get(msg.cardId) ?? 0) + 1);
      }
      if (msg.type === "snapshot") {
        // The board sends one snapshot per socket, right after connect() (an import sends
        // `card.imported`): it settles, since the close before it discarded what was in flight.
        snapshotSeenRef.current = true;
        setSynced(true);
        setAccessState("ready");
        inTransition = false;
        // A reconnect snapshot is the missed-event backstop: whatever changed
        // while this socket was down arrives here as a fresh read, not a replay.
        invalidateDevelopmentQueries(queryClient, boardId);
        invalidateCardActivity(queryClient, boardId);
        commentReadsRef.current.snapshots += 1;
        void queryClient.invalidateQueries({ queryKey: ["card-comments", boardId] });
        void queryClient.invalidateQueries({ queryKey: ["board-meta-by-key"] });
        clearTimeout(stableTimer);
        stableTimer = window.setTimeout(() => {
          attempt = 0;
          consecutiveFailures = 0;
        }, STABLE_CONNECTION_MS);
        eventsRef.current?.snapshot?.(msg);
        const reconciler = reconcilerRef.current;
        const snapshotState = reconciler.applySnapshot(msg);
        queryClient.setQueryData<BoardState>(boardQueryKey(boardId), snapshotState);
        const base = reconciler.getBaseState()!;
        // Check the tracked mutations no longer in flight (left by a disconnect or a timeout), each once
        for (const [mutationId, { msg: sentMsg, sentOver }] of Array.from(pendingSentMutationsRef.current.entries())) {
          if (isCommentMessage(sentMsg) && mutationSubscribersRef.current.has(mutationId)) {
            void verifyComment(mutationId, sentMsg);
            continue;
          }
          const present = isMutationPresentInBoardState(base, sentMsg);
          if (present) {
            notifyMutation(mutationId, "accepted");
          } else if (isWrittenSinceSent(base, sentMsg, sentOver)) {
            // Maybe accepted and then overwritten: not offered as a plain "retry", which would replace the newer text.
            notifyMutation(
              mutationId,
              "rejected",
              sentMsg.type === "checklist.update"
                ? "The checklist item changed after this edit was sent, so it could not be verified. Retrying replaces the item's current text."
                : "The card changed after this save was sent, so it could not be verified. Retrying replaces the card's current text.",
            );
          } else {
            notifyMutation(mutationId, "verified-retry");
          }
          // Instant mutations have no subscriber to retry them; nothing else would ever delete the entry.
          if (!mutationSubscribersRef.current.has(mutationId)) pendingSentMutationsRef.current.delete(mutationId);
        }
        return;
      }
      if (msg.type === "error") {
        console.warn("board socket: server rejected mutation:", msg.message);
        if (msg.mutationId) rollback(msg.mutationId, "rejected", msg.message);
        return;
      }
      eventsRef.current?.message?.(
        msg,
        "mutationId" in msg &&
          typeof msg.mutationId === "string" &&
          pendingSentMutationsRef.current.has(msg.mutationId),
      );
      const outcome = reconcilerRef.current.applyServerMessage(msg);
      // Settle any acknowledged mutations (including late echoes)
      const ackedIds = new Set(outcome.ackedMutationIds);
      if (
        msg.type !== "activity.recorded" &&
        msg.type !== "attachment.delete" &&
        msg.type !== "cards.archived" &&
        msg.type !== "archive.purged" &&
        msg.type !== "card.numbered" &&
        "mutationId" in msg &&
        typeof msg.mutationId === "string" &&
        pendingSentMutationsRef.current.has(msg.mutationId)
      ) {
        ackedIds.add(msg.mutationId);
      }
      // Written before the outcomes below, which look their row up in it (a late echo's is in no optimistic state).
      // These two never change board state; skipping the write spares every card a re-render.
      const changesBoard = msg.type !== "activity.recorded" && msg.type !== "github.invalidated";
      if (changesBoard && outcome.cacheState) {
        queryClient.setQueryData<BoardState>(boardQueryKey(boardId), outcome.cacheState);
      }
      // A reply to a comment on a page not loaded yet has no thread to show in; a reread brings the parent with it.
      // A read already running starts over by itself (its generation moved above), and cancelling it would leave a waiting `verifyComment` unanswered.
      if (
        msg.type === "comment.create" &&
        msg.parentCommentId !== null &&
        !reconcilerRef.current.getBaseState()?.comments.some((comment) => comment.id === msg.parentCommentId)
      ) {
        void queryClient.invalidateQueries(
          { queryKey: ["card-comments", boardId, msg.cardId] },
          { cancelRefetch: false },
        );
      }
      for (const id of ackedIds) {
        const timer = pendingTimersRef.current.get(id);
        if (timer !== undefined) {
          clearTimeout(timer);
          pendingTimersRef.current.delete(id);
        }
        eventsRef.current?.resolved?.(id);
        notifyMutation(id, "accepted");
      }
    };

    const handleClose = (code: number) => {
      setConnected(false);
      clearTimeout(stableTimer);
      discardPending();
      if (unmounted) return;
      if (code === SESSION_REVOKED_CLOSE) {
        // Terminal before the redirect: the browser's leave prompt (an unsent draft) can cancel it, and the board must not say "reconnecting…" forever.
        setSignedOut(true);
        eventsRef.current?.halted?.();
        leaveRevokedSession();
        return;
      }
      const accessProbe = accessProbeRef.current;
      const probe: AccessProbe = accessProbe.pending
        ? "pending"
        : accessProbe.checkedAt > transitionStartedAt
          ? "ready"
          : "unknown";
      const plan = planBoardReconnect({
        code,
        attempt,
        failures: consecutiveFailures,
        failingSince,
        now: Date.now(),
        inTransition,
        probe,
      });
      attempt = plan.attempt;
      consecutiveFailures = plan.failures;
      failingSince = plan.failingSince;
      if (plan.mode === "transition") {
        if (!inTransition) {
          inTransition = true;
          transitionStartedAt = Date.now();
        }
        setAccessState("transitioning");
        setHandshakeFailed(false);
        // The reconnect may wait as long as the access change does: show only confirmed state meanwhile.
        const confirmed = reconcilerRef.current.getCacheState();
        if (confirmed) queryClient.setQueryData<BoardState>(boardQueryKey(boardId), confirmed);
        // The authoritative read decides whether access survived; the socket
        // itself cannot see the status code of a rejected upgrade.
        void queryClient.invalidateQueries({ queryKey: ["board-meta-by-key"] });
        void queryClient.invalidateQueries({ queryKey: ["workspaces"] });
        scheduleRetry(connect, plan.delayMs ?? 0);
        return;
      }
      inTransition = false;
      // A transition no read confirmed goes on as a transport failure once its budget is spent:
      // show the ordinary reconnecting state, not "Updating access…". A confirmed one sets it again.
      setAccessState("ready");
      if (plan.mode === "stopped" || plan.delayMs === null) {
        console.warn("board socket: stopped reconnecting after unsynchronized failures");
        stopped = true;
        // Nothing will resend or resync mutations dropped by this or an earlier close: show only confirmed state. Not on a quick reconnect, whose snapshot replaces the cache anyway.
        const confirmed = reconcilerRef.current.getCacheState();
        if (confirmed) queryClient.setQueryData<BoardState>(boardQueryKey(boardId), confirmed);
        setHandshakeFailed(true);
        eventsRef.current?.halted?.();
        return;
      }
      scheduleRetry(() => {
        requestAppUpdateCheck();
        connect();
      }, plan.delayMs);
    };

    const connect = () => {
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      const url = new URL(`${scheme}://${location.host}/boards/${boardId}/ws`);
      url.searchParams.set("realtimeVersion", REALTIME_PROTOCOL_VERSION);
      const ws = openSocket(url.toString());
      socketRef.current = ws;
      snapshotSeenRef.current = false;
      ws.onopen = () => {
        setConnected(true);
      };
      ws.onmessage = (event: MessageEvent) => {
        silentTimeoutsRef.current = 0;
        if (typeof event.data === "string") handleMessage(ws, event.data);
      };
      ws.onclose = (event) => handleClose(event.code);
    };

    /**
     * A deliberate resync (ADR 0020) usually targets a socket that is already dead (sleep, network
     * change). Its close handshake never completes, so the browser fires onclose only much later, as a
     * 1006 charged to the budget, while edits keep failing on a CLOSING socket. Detach it and run the close
     * path now: an immediate free reconnect. Nothing from the old socket can run again.
     */
    const resync = (reason: string) => {
      const ws = socketRef.current;
      if (unmounted || !ws || ws.readyState !== SOCKET_OPEN) return;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.close(BOARD_AUTHORED_RESYNC_CLOSE, reason);
      handleClose(BOARD_AUTHORED_RESYNC_CLOSE);
    };
    resyncRef.current = resync;
    // teardown cancels cleanly without establishing a spurious unmounted connection.
    retryTimer = window.setTimeout(connect, 0);

    // A network loss that outlasts the reconnect window stops the loop; coming back online or visible retries.
    // A retry still waiting out its backoff runs now, in the same run of failures. A socket
    // already connecting or open is left alone, so repeated events open at most one socket.
    const reconnectNow = () => {
      if (unmounted) return;
      if (stopped) {
        retry();
        return;
      }
      const run = pendingRetry;
      if (!run) return;
      clearTimeout(retryTimer);
      pendingRetry = null;
      run();
    };
    // After a sleep or a network change a socket can still report OPEN while dead, and a viewer who
    // does not edit would never notice: resync it (an immediate free reconnect and a fresh snapshot).
    const stopWatchingResume = watchResume(resync, reconnectNow);

    return () => {
      unmounted = true;
      resyncRef.current = null;
      stopWatchingResume();
      clearTimeout(retryTimer);
      clearTimeout(stableTimer);
      discardPending();
      const ws = socketRef.current;
      socketRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
      }
    };
  }, [attemptEpoch, boardId, queryClient, rollback, retry, cardCommentsQuery, notifyMutation]);

  const sendMutation = useCallback<SendMutation>(
    (sent) => {
      const msg = withoutControlText(sent);
      const ws = socketRef.current;
      if (!ws || ws.readyState !== SOCKET_OPEN) {
        // Disconnected mutations fail fast; nothing is queued.
        console.warn("board socket: not connected, dropping", msg.type);
        return false;
      }
      const baseState = reconcilerRef.current.getBaseState();
      const current = reconcilerRef.current.getCacheState();
      if (!snapshotSeenRef.current || !baseState || !current) {
        console.warn("board socket: no snapshot yet, dropping", msg.type);
        return false;
      }
      const outcome = reconcilerRef.current.enqueueOptimistic(msg);
      if (!outcome) {
        return false;
      }
      eventsRef.current?.sent?.(msg, current, outcome.cacheState);
      // Only a server stamp can be compared with the next snapshot's; a card a frame touched since has none.
      const baseCard = msg.type === "card.update" ? baseState.cards.find((card) => card.id === msg.id) : undefined;
      const baseItem =
        msg.type === "checklist.update" ? baseState.checklistItems.find((item) => item.id === msg.id) : undefined;
      const sentOver =
        baseCard && reconcilerRef.current.isUnchangedSinceSnapshot(baseCard)
          ? baseCard
          : baseItem && { text: baseItem.text };
      pendingSentMutationsRef.current.set(msg.mutationId, { msg, sentOver });
      queryClient.setQueryData<BoardState>(boardQueryKey(boardId), outcome.cacheState);
      const timer = window.setTimeout(() => rollback(msg.mutationId), PENDING_TIMEOUT_MS);
      pendingTimersRef.current.set(msg.mutationId, timer);
      ws.send(JSON.stringify(msg));
      return true;
    },
    [boardId, queryClient, rollback],
  );

  return {
    accessState,
    synced,
    connected,
    handshakeFailed,
    signedOut,
    retry,
    sendMutation,
    subscribeMutation,
    retireTrackedMutation,
    cardCommentsQuery,
    loadOlderCardComments,
  };
}

/** A JSON object carrying a string `type`: shaped like a protocol message we just cannot read. */
function isTaggedMessage(json: unknown): json is { type: string } {
  if (!json || typeof json !== "object" || !("type" in json)) return false;
  const value = json.type;
  return typeof value === "string";
}

/** Changes whenever a snapshot or a comment frame for the card lands: a comment read that saw it move is retried. */
function commentReadGeneration(reads: { snapshots: number; byCard: Map<string, number> }, cardId: string): string {
  return `${reads.snapshots}:${reads.byCard.get(cardId) ?? 0}`;
}
