import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  PresenceServerMessageSchema,
  REALTIME_PROTOCOL_VERSION,
  SESSION_REVOKED_CLOSE,
  type PresenceState,
} from "@foxban/shared";
import { leaveRevokedSession, type User } from "./auth";
import { requestAppUpdateCheck } from "./app-update";
import { BOARD_AUTHORED_RESYNC_CLOSE, planBoardReconnect, STABLE_CONNECTION_MS, watchResume } from "./access-attempt";
import { invalidateWorkspaceContext } from "./workspaces";
import { openSocket, SOCKET_OPEN, type AppSocket } from "./socket-factory";

export const presenceQueryKey = ["presence"] as const;

export type PresenceMap = Record<string, PresenceState>;

/**
 * Reads the current presence map from query cache without issuing fetches.
 */
export function usePresenceState(): PresenceMap {
  const { data } = useQuery({
    queryKey: presenceQueryKey,
    queryFn: (): Promise<PresenceMap> =>
      Promise.reject(new Error("presence arrives over the WebSocket")),
    enabled: false,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  return data ?? {};
}

/**
 * Owns the single app-wide WebSocket connection to /presence/ws.
 * Reconnects with bounded exponential backoff when disconnected.
 * Reconnects whenever user.id or user.timezone changes.
 */
export function usePresenceSocket(user: User | null | undefined): void {
  const queryClient = useQueryClient();
  const socketRef = useRef<AppSocket | null>(null);

  useEffect(() => {
    if (!user) {
      const ws = socketRef.current;
      socketRef.current = null;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
      }
      return;
    }

    let unmounted = false;
    let attempt = 0;
    let consecutiveFailures = 0;
    // When the current run of failures began: a spent budget stops the loop only once it is old enough (ADR 0131).
    let failingSince = 0;
    // True once the failure budget ran out: no timer and no socket until the network is back.
    let stopped = false;
    let retryTimer: number | undefined;
    // True while `retryTimer` waits to reconnect: no socket is connecting or open.
    let retryPending = false;
    let stableTimer: number | undefined;

    const connect = () => {
      if (unmounted) return;
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      let browserZone: string | undefined;
      try {
        browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch {
        // Leave undefined
      }

      const url = new URL(`${scheme}://${location.host}/presence/ws`);
      url.searchParams.set("realtimeVersion", REALTIME_PROTOCOL_VERSION);
      if (browserZone) {
        url.searchParams.set("timezone", browserZone);
      }

      const ws = openSocket(url.toString());
      socketRef.current = ws;

      ws.onopen = () => {
        // Connection health is defined by a validated snapshot, not onopen.
      };

      ws.onmessage = (event: MessageEvent) => {
        let json: unknown;
        try {
          json = JSON.parse(event.data);
        } catch {
          ws.close();
          return;
        }

        const parsed = PresenceServerMessageSchema.safeParse(json);
        if (!parsed.success) {
          // Unknown or invalid frame: close to trigger resynchronization within retry budget
          ws.close();
          return;
        }

        const msg = parsed.data;
        if (msg.type === "presence.snapshot") {
          clearTimeout(stableTimer);
          stableTimer = window.setTimeout(() => {
            attempt = 0;
            consecutiveFailures = 0;
          }, STABLE_CONNECTION_MS);
          const map: PresenceMap = {};
          for (const member of msg.members) {
            map[member.userId] = member;
          }
          queryClient.setQueryData<PresenceMap>(presenceQueryKey, map);
        } else if (msg.type === "presence.updated") {
          queryClient.setQueryData<PresenceMap>(presenceQueryKey, (current) => {
            const next: PresenceMap = { ...(current ?? {}) };
            next[msg.member.userId] = msg.member;
            return next;
          });
        } else if (msg.type === "workspace.invalidated") {
          invalidateWorkspaceContext(queryClient, msg.workspaceIds, msg.boardIds);
        }
      };

      ws.onclose = (event) => {
        clearTimeout(stableTimer);
        if (unmounted) return;
        if (event.code === SESSION_REVOKED_CLOSE) {
          leaveRevokedSession();
          return;
        }
        // The same backoff and failure budget as the board socket (transport branch).
        const plan = planBoardReconnect({
          code: 1006,
          attempt,
          failures: consecutiveFailures,
          failingSince,
          now: Date.now(),
          inTransition: false,
          probe: "unknown",
        });
        attempt = plan.attempt;
        consecutiveFailures = plan.failures;
        failingSince = plan.failingSince;
        if (plan.delayMs === null) {
          console.warn("presence socket: stopped reconnecting after unsynchronized failures");
          stopped = true;
          // Nothing will correct the map now, so nobody is shown online; the next snapshot restores it.
          // Not on every close: a reconnect would flash everyone offline.
          queryClient.setQueryData<PresenceMap>(presenceQueryKey, (current) =>
            current && Object.fromEntries(Object.entries(current).map(([id, member]) => [id, { ...member, online: false }])),
          );
          return;
        }
        retryPending = true;
        retryTimer = window.setTimeout(reconnect, plan.delayMs);
      };

      ws.onerror = () => {
        // onclose will follow and handle reconnection
      };
    };
    const reconnect = () => {
      retryPending = false;
      requestAppUpdateCheck();
      connect();
    };
    // A fresh loop now, with a fresh failure budget.
    const restart = () => {
      stopped = false;
      attempt = 0;
      consecutiveFailures = 0;
      clearTimeout(stableTimer);
      connect();
    };
    // A network loss that outlasts the reconnect window stops the loop; coming
    // back online or visible starts a fresh one. A retry still waiting out its
    // backoff runs now, in the same run of failures (ADR 0131); a socket already
    // connecting or open is left alone, so repeated events open at most one.
    const reconnectNow = () => {
      if (unmounted) return;
      if (stopped) {
        restart();
        return;
      }
      if (!retryPending) return;
      clearTimeout(retryTimer);
      reconnect();
    };
    // After a sleep or a network change the socket can still report OPEN while dead, and this client
    // never sends on it to find out. Drop it without waiting for a close event that may come only much
    // later (RFC 6455 §7.1.5): detached, nothing from it can run again.
    const resyncIfOpen = (reason: string) => {
      const ws = socketRef.current;
      if (unmounted || !ws || ws.readyState !== SOCKET_OPEN) return;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.close(BOARD_AUTHORED_RESYNC_CLOSE, reason);
      restart();
    };
    const stopWatchingResume = watchResume(resyncIfOpen, reconnectNow);
    retryTimer = window.setTimeout(connect, 0);

    return () => {
      unmounted = true;
      clearTimeout(retryTimer);
      clearTimeout(stableTimer);
      stopWatchingResume();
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
  }, [user?.id, user?.timezone, queryClient]);
}
