import { queryOptions, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { AccessRequestError, sendAccessChange } from "./access-attempt";
import { UNREACHABLE } from "./error-text";
import type { BoardAccessMode, WorkspaceAccess, WorkspaceRole, WorkspaceSummary } from "@foxban/shared";

export type { BoardAccessMode, WorkspaceAccess, WorkspaceRole, WorkspaceSummary };
/** What people read for each stored access mode ("restricted" is stored, "Private" is shown). */
export const BOARD_ACCESS: Record<BoardAccessMode, { label: string; who: string }> = {
  workspace: { label: "Workspace", who: "every workspace member can open it" },
  restricted: { label: "Private", who: "only board members and workspace admins can open it" },
};
export const boardAccessChoice = (mode: BoardAccessMode) => `${BOARD_ACCESS[mode].label}: ${BOARD_ACCESS[mode].who}`;
export type WorkspaceMember = {
  userId: string;
  email: string;
  name: string;
  avatarVersion: string | null;
  role: WorkspaceRole;
};

/**
 * One row of `GET /workspaces/:id/membership-candidates?email=`: public identity only,
 * and never someone the workspace already has a membership for.
 */
export type WorkspaceMemberCandidate = {
  id: string;
  email: string;
  name: string;
  githubLogin: string | null;
  avatarVersion: string | null;
  /** When the account's current address was set (its signup when never changed). */
  emailSince: number;
};

const EMAIL_SINCE = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });

/**
 * The add-member pickers' line under a person found by address: an address changes without verification, so the
 * account's GitHub login (if any) and when it took that address tell a newly renamed account from the colleague.
 */
export const candidateProvenance = ({ githubLogin, emailSince }: { githubLogin: string | null; emailSince: number }) =>
  `${githubLogin ? `@${githubLogin} · ` : ""}email since ${EMAIL_SINCE.format(emailSince)}`;

export type WorkspaceInvite = {
  id: string;
  role: "member" | "admin";
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
};

/** Workspace reads and writes share the access request's fetch and error (`payload.error`, a throttle or server failure in words, else the method, url and status). */
export const workspaceRequest = <T>(url: string, method = "GET", body?: unknown) =>
  sendAccessChange(url, method, body) as Promise<T>;

/** A create or delete that never reached the server (fetch threw) says so in place of the browser's own text. */
export const requestFailureText = (error: Error) => (error instanceof TypeError ? UNREACHABLE : error.message);

export const workspacesQuery = queryOptions({
  queryKey: ["workspaces"] as const,
  queryFn: async () => (await workspaceRequest<{ workspaces: WorkspaceSummary[] }>("/workspaces")).workspaces,
});

/**
 * Deletes a workspace. A retry after a lost answer finds the row gone and is refused as forbidden, so a failure
 * other than a refusal to delete a non-empty one (409) reads the list again: a workspace no longer in it is deleted.
 */
export async function deleteWorkspaceRequest(queryClient: QueryClient, workspaceId: string): Promise<void> {
  try {
    await workspaceRequest(`/workspaces/${encodeURIComponent(workspaceId)}`, "DELETE");
  } catch (error) {
    if (error instanceof AccessRequestError && error.status === 409) throw error;
    const list = await queryClient.fetchQuery({ ...workspacesQuery, staleTime: 0 }).catch(() => null);
    if (list && !list.some((item) => item.id === workspaceId)) return;
    throw error;
  }
}

/** Every workspace in the instance: Admin only, the server refuses anyone else with a 403. */
export const allWorkspacesQuery = queryOptions({
  queryKey: ["workspaces", "all"] as const,
  // `createdBy` tells apart workspaces that share a name, such as everyone's "Personal".
  queryFn: async () =>
    (await workspaceRequest<{ workspaces: (WorkspaceSummary & { createdBy: string | null })[] }>("/workspaces/all"))
      .workspaces,
});

export const workspaceQuery = (id: string) =>
  queryOptions({
    queryKey: ["workspace", id] as const,
    queryFn: async () =>
      (await workspaceRequest<{ workspace: WorkspaceSummary }>(`/workspaces/${encodeURIComponent(id)}`)).workspace,
  });

export const workspaceMembersQuery = (id: string) =>
  queryOptions({
    queryKey: ["workspace-members", id] as const,
    queryFn: async () =>
      (await workspaceRequest<{ members: WorkspaceMember[] }>(`/workspaces/${encodeURIComponent(id)}/members`)).members,
  });

export const workspaceInvitesQuery = (id: string) =>
  queryOptions({
    queryKey: ["workspace-invites", id] as const,
    queryFn: async () =>
      (await workspaceRequest<{ invites: WorkspaceInvite[] }>(`/workspaces/${encodeURIComponent(id)}/invites`)).invites,
  });

/** The account with exactly this address, if any and not yet a member; the server lists nobody. */
export const workspaceMembershipCandidatesQuery = (id: string, email: string) =>
  queryOptions({
    queryKey: ["workspace-membership-candidates", id, email] as const,
    queryFn: async () =>
      (
        await workspaceRequest<{ candidates: WorkspaceMemberCandidate[] }>(
          `/workspaces/${encodeURIComponent(id)}/membership-candidates?email=${encodeURIComponent(email)}`,
        )
      ).candidates,
  });

/**
 * Re-reads the context a `workspace.invalidated` hint names. The hint carries
 * board ids while the board route is keyed by board key, and reads started under
 * the previous access are cancelled first so a late response cannot reinstate
 * what the change removed.
 */
export function invalidateWorkspaceContext(queryClient: QueryClient, workspaceIds: string[], boardIds: string[]): void {
  const boardScopedKeys: QueryKey[] = [];
  for (const id of boardIds) {
    boardScopedKeys.push(["board-members", id], ["board-membership-candidates", id]);
  }
  for (const key of boardScopedKeys) void queryClient.cancelQueries({ queryKey: key });
  void queryClient.invalidateQueries({ queryKey: ["workspaces"] });
  for (const id of workspaceIds) {
    void queryClient.invalidateQueries({ queryKey: ["workspace", id] });
    void queryClient.invalidateQueries({ queryKey: ["workspace-members", id] });
    void queryClient.invalidateQueries({ queryKey: ["workspace-invites", id] });
    void queryClient.invalidateQueries({ queryKey: ["boards", id] });
  }
  for (const key of boardScopedKeys) void queryClient.invalidateQueries({ queryKey: key });
  // The routed board key is not derivable from an id, and only the mounted board
  // route is active, so the prefix refresh reaches exactly the visible board.
  void queryClient.invalidateQueries({ queryKey: ["board-meta-by-key"] });
  void queryClient.invalidateQueries({ queryKey: ["boards", "all"] });
}
