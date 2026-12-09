import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { BoardColor, BoardIcon } from "@foxban/shared";
import type { BoardAccessMode } from "./workspaces";
import { AccessChangePendingError } from "./access-attempt";
import { TOO_MANY_ATTEMPTS } from "./error-text";

export type Board = {
  id: string;
  name: string;
  key: string;
  ownerId: string;
  icon: BoardIcon;
  color: BoardColor;
  workspaceId: string;
  workspaceName: string;
  accessMode: BoardAccessMode;
  accessVersion: number;
  capabilities: {
    canManageBoard: boolean;
  };
  /** The viewer is on this Private board only as an admin of its workspace (not added to it). */
  viaWorkspaceAdmin: boolean;
};

/**
 * The board route's metadata read: `null` means the viewer cannot open this board.
 * A key that no longer resolves may only have been renamed, so the board this
 * route last showed (`previousBoardId`) is read by id before that counts as a
 * denial; the caller follows a returned board whose key differs.
 */
export async function loadBoardMetaByKey(
  boardKey: string,
  previousBoardId: string | null,
  fetchBoard: (path: string) => Promise<Response> = (path) => fetch(path),
): Promise<Board | null> {
  const read = async (path: string): Promise<Board | null> => {
    const response = await fetchBoard(path);
    if (response.status === 403 || response.status === 404) return null;
    if (response.status === 503) throw new AccessChangePendingError();
    if (!response.ok) throw new Error("board_load_failed");
    return response.json() as Promise<Board>;
  };
  const board = await read(`/boards/by-key/${encodeURIComponent(boardKey)}`);
  if (board || previousBoardId === null) return board;
  return read(`/boards/${encodeURIComponent(previousBoardId)}`);
}

/**
 * Moves a task key (`${boardKey}-${number}`) from a board's old key to its new
 * one; a value that is not a task key under `fromKey` is returned unchanged.
 */
export function rekeyTaskKey(value: string, fromKey: string, toKey: string): string {
  return value.startsWith(`${fromKey}-`) ? `${toKey}-${value.slice(fromKey.length + 1)}` : value;
}

async function loadBoards(workspaceId?: string): Promise<Board[]> {
  const suffix = workspaceId === undefined ? "" : `?workspaceId=${encodeURIComponent(workspaceId)}`;
  const response = await fetch(`/boards${suffix}`);
  if (!response.ok) throw new Error(`GET /boards failed with ${response.status}`);
  return (await response.json()) as Board[];
}

/** Boards in exactly one workspace. Never use this key for account-wide consumers. */
export const boardsQuery = (workspaceId: string) =>
  queryOptions({
    queryKey: ["boards", workspaceId] as const,
    queryFn: () => loadBoards(workspaceId),
  });

/** Every board currently authorized to this account (MCP and callback resolution). */
export const allBoardsQuery = queryOptions({
  queryKey: ["boards", "all"] as const,
  queryFn: () => loadBoards(),
});

/**
 * The error a failed board create or update shows: a throttle in words, the first
 * validation issue, else `fallback`. Only create's plain `error` strings are written
 * for people; update's ("forbidden", "board not found") and any 5xx's stay behind the fallback.
 */
export async function boardRequestError(
  response: { status: number; json(): Promise<unknown> },
  fallback: string,
  { showServerError = false } = {},
): Promise<Error> {
  const body: unknown = await response.json().catch(() => null);
  const { issues, error, code } = (body && typeof body === "object" ? body : {}) as {
    issues?: unknown;
    error?: unknown;
    code?: unknown;
  };
  if (response.status === 429) return new Error(TOO_MANY_ATTEMPTS);
  if (response.status >= 500) return new Error(fallback);
  if (response.status === 409) {
    if (code === "access_change_conflict") return new Error("Access is changing. Try again in a moment.");
    // A coded 409 (e.g. `board_limit`) carries its own message for people; only the key clash is uncoded.
    if (typeof code === "string" && typeof error === "string") return new Error(error);
    return new Error("That board key is already in use.");
  }
  const issueMessage = (list: unknown) => {
    const first: unknown = Array.isArray(list) ? list[0] : undefined;
    return first && typeof first === "object" && "message" in first && typeof first.message === "string"
      ? first.message
      : undefined;
  };
  const detail =
    Array.isArray(issues) && issues.length > 0
      ? issueMessage(issues)
      : typeof error === "string"
        ? showServerError
          ? error
          : undefined
        : issueMessage(error && typeof error === "object" ? (error as { issues?: unknown }).issues : undefined);
  return new Error(detail ?? fallback);
}

/** The lists a board create changes. Refreshed on a failure too: a create whose answer was lost may have landed. */
export const refreshBoardLists = (queryClient: QueryClient, workspaceId: string) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: ["boards", workspaceId] }),
    queryClient.invalidateQueries({ queryKey: ["boards", "all"] }),
    queryClient.invalidateQueries({ queryKey: ["workspaces"] }),
  ]);

/** Creates a board in the named workspace; shared by the workspace page and Home. */
export async function createBoardRequest({
  targetWorkspaceId,
  name,
  key,
  icon,
  color,
  accessMode,
}: {
  targetWorkspaceId: string;
  name: string;
  key: string;
  icon: BoardIcon;
  color: BoardColor;
  accessMode: BoardAccessMode;
}): Promise<Board> {
  const response = await fetch("/boards", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, key, icon, color, workspaceId: targetWorkspaceId, accessMode }),
  });
  if (!response.ok) throw await boardRequestError(response, "Could not create the board.", { showServerError: true });
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("id" in result) || typeof result.id !== "string") {
    throw new Error("The server returned an invalid board.");
  }
  return result as Board;
}
