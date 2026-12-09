import { useEffect, useRef, useState } from "react";
import {
  Link,
  Outlet,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { BoardListPage } from "./components/BoardListPage";
import { HomePage } from "./components/HomePage";
import { ProfilePage } from "./components/ProfilePage";
import { AccountGitHubPage } from "./components/AccountGitHubPage";
import { AccountInvitesPage } from "./components/AccountInvitesPage";
import { AllWorkspacesPage } from "./components/AllWorkspacesPage";
import { McpServerPage } from "./components/McpServerPage";
import { BoardView } from "./components/BoardView";
import { LoginPage, type GitHubLoginProblem } from "./components/LoginPage";
import { SignupPage } from "./components/SignupPage";
import { AuthShell } from "./components/AuthShell";
import { JoinWorkspacePage, WorkspaceMembersPage, WorkspaceSettingsPage } from "./components/WorkspacePages";
import { meQuery } from "./lib/auth";
import { AccessRequestError, isAccessChangePending } from "./lib/access-attempt";
import { clearBoardAccessCaches } from "./lib/board-cache";
import { usePresenceSocket } from "./lib/presence";
import { queryClient } from "./lib/query-client";
import { loadBoardMetaByKey, rekeyTaskKey } from "./lib/boards";
import { workspaceQuery } from "./lib/workspaces";
import { buttonVariants, Button } from "./components/ui/button";
import { demoShell } from "./lib/demo-shell";

function workspaceContinuation(): { workspaceId: string; token: string } | null {
  if (typeof location === "undefined") return null;
  const raw = new URLSearchParams(location.hash.slice(1)).get("workspaceInvite");
  if (!raw) return null;
  const split = raw.indexOf(".");
  if (split < 1 || split === raw.length - 1) return null;
  return { workspaceId: raw.slice(0, split), token: raw.slice(split + 1) };
}

/** In the demo build the board is the only page: every other route lands on it (ADR 0021). */
function demoRedirect(location: { pathname: string; search: Record<string, unknown> }): void {
  if (!demoShell) return;
  const boardPath = `/board/${demoShell.boardKey}`;
  // A trailing slash is the same board; the search (`?card=`) survives the redirect, and the board route keeps what it knows.
  if (location.pathname.replace(/\/+$/, "").toUpperCase() !== boardPath.toUpperCase())
    throw redirect({
      to: "/board/$boardKey",
      params: { boardKey: demoShell.boardKey },
      search: location.search,
      replace: true,
    });
}

const rootRoute = createRootRoute({
  beforeLoad: async ({ location }) => {
    demoRedirect(location);
    if (
      location.pathname === "/login" ||
      location.pathname === "/signup" ||
      location.pathname.startsWith("/join-workspace/")
    )
      return;
    const user = await queryClient.query(meQuery);
    if (!user) throw redirect({ to: "/login" });
  },
  component: Root,
  errorComponent: RootError,
});
function Root() {
  const { data: user } = useQuery(meQuery);
  usePresenceSocket(user);
  return (
    <>
      {demoShell && <demoShell.Banner />}
      <Outlet />
    </>
  );
}
/**
 * Routes below have no error screen of their own, so every route error lands here. Only a failed sign-in check or a
 * dropped network says "could not reach": a refused workspace read does not. A failed query caches no data, so the
 * retry reads again.
 */
function RootError({ error }: { error: unknown }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  return (
    <AuthShell
      title="foxban"
      submitLabel={pending ? "Trying again…" : "Try again"}
      pending={pending}
      error={
        error instanceof AccessRequestError
          ? "This page is not available."
          : error instanceof TypeError || (error instanceof Error && error.message.startsWith("GET /me failed"))
            ? "Could not reach foxban."
            : "Something went wrong."
      }
      footer={null}
      onSubmit={(event) => {
        event.preventDefault();
        setPending(true);
        void router.invalidate().finally(() => setPending(false));
      }}
    >
      {null}
    </AuthShell>
  );
}

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: HomePage });

const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$workspaceId",
  component: WorkspaceBoardsRoute,
});
// `key` isolates workspace-local view state (open dialogs and their drafts,
// banners, edited settings) so switching workspaces cannot carry them across.
function WorkspaceBoardsRoute() {
  const { workspaceId } = workspaceRoute.useParams();
  return <BoardListPage key={workspaceId} workspaceId={workspaceId} />;
}
/** The viewer's current role decides who gets in. Offline or on a failed read the cached answer does, so the page still opens. */
async function workspaceForGuard(workspaceId: string) {
  const query = workspaceQuery(workspaceId);
  try {
    return await queryClient.query({ ...query, staleTime: onlineManager.isOnline() ? 0 : "static" });
  } catch (error) {
    const cached = queryClient.getQueryData(query.queryKey);
    if (cached) return cached;
    throw error;
  }
}
const membersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$workspaceId/members",
  beforeLoad: async ({ params }) => {
    const workspace = await workspaceForGuard(params.workspaceId);
    if (workspace.access !== "member") throw redirect({ to: "/w/$workspaceId", params });
  },
  component: () => {
    const { workspaceId } = membersRoute.useParams();
    return <WorkspaceMembersPage key={workspaceId} workspaceId={workspaceId} />;
  },
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$workspaceId/settings",
  beforeLoad: async ({ params }) => {
    const workspace = await workspaceForGuard(params.workspaceId);
    if (workspace.role !== "admin") throw redirect({ to: "/w/$workspaceId", params });
  },
  component: () => {
    const { workspaceId } = settingsRoute.useParams();
    return <WorkspaceSettingsPage key={workspaceId} workspaceId={workspaceId} />;
  },
});
const joinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/join-workspace/$workspaceId",
  component: () => {
    const { workspaceId } = joinRoute.useParams();
    return <JoinWorkspacePage key={workspaceId} workspaceId={workspaceId} />;
  },
});
const profileRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/profile",
  validateSearch: (search: Record<string, unknown>): { github?: "error" | "taken" | "reauthed" | "reauth-error" } =>
    search.github === "error" ||
    search.github === "taken" ||
    search.github === "reauthed" ||
    search.github === "reauth-error"
      ? { github: search.github }
      : {},
  component: ProfilePage,
});
const mcpServerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/mcp-server",
  validateSearch: (search: Record<string, unknown>): { github?: "reauthed" | "reauth-error" } =>
    search.github === "reauthed" || search.github === "reauth-error" ? { github: search.github } : {},
  component: McpServerPage,
});
const accountInvitesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/account-invites",
  beforeLoad: async () => {
    const user = await queryClient.query(meQuery);
    if (!user?.isAdmin) throw redirect({ to: "/" });
  },
  component: AccountInvitesPage,
});
const allWorkspacesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/all-workspaces",
  beforeLoad: async () => {
    const user = await queryClient.query(meQuery);
    if (!user?.isAdmin) throw redirect({ to: "/" });
  },
  component: AllWorkspacesPage,
});
const accountGitHubRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/account-github",
  validateSearch: (search: Record<string, unknown>): { githubApp?: "created" | "error" } =>
    search.githubApp === "created" || search.githubApp === "error" ? { githubApp: search.githubApp } : {},
  beforeLoad: async () => {
    const user = await queryClient.query(meQuery);
    if (!user?.isAdmin) throw redirect({ to: "/" });
  },
  component: AccountGitHubPage,
});
const authGuard = async () => {
  const user = await queryClient.query(meQuery);
  if (user) {
    const continuation = workspaceContinuation();
    if (continuation)
      throw redirect({
        to: "/join-workspace/$workspaceId",
        params: { workspaceId: continuation.workspaceId },
        hash: `invite=${continuation.token}`,
      });
    throw redirect({ to: "/" });
  }
};
/** `?github=`, where the API's GitHub login callback says why it sent the person back. */
const githubProblemSearch = (search: Record<string, unknown>): { github?: GitHubLoginProblem } =>
  search.github === "error" ||
  search.github === "cancelled" ||
  search.github === "unlinked" ||
  search.github === "exists" ||
  search.github === "unavailable" ||
  search.github === "rate-limited"
    ? { github: search.github }
    : {};
const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (search: Record<string, unknown>): { github?: GitHubLoginProblem } => githubProblemSearch(search),
  beforeLoad: authGuard,
  component: LoginRoute,
});
function LoginRoute() {
  const continuation = workspaceContinuation();
  return <LoginPage workspaceContinuation={continuation} githubProblem={loginRoute.useSearch().github} />;
}
const signupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/signup",
  validateSearch: (search: Record<string, unknown>): { invite?: string; github?: GitHubLoginProblem } => ({
    ...(typeof search.invite === "string" && search.invite ? { invite: search.invite } : {}),
    ...githubProblemSearch(search),
  }),
  beforeLoad: authGuard,
  component: SignupRoute,
});
function SignupRoute() {
  const continuation = workspaceContinuation();
  const search = signupRoute.useSearch();
  return (
    <SignupPage invite={search.invite ?? null} workspaceContinuation={continuation} githubProblem={search.github} />
  );
}

const boardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/board/$boardKey",
  validateSearch: (
    search: Record<string, unknown>,
  ): { card?: string; view?: "full"; attachment?: string; labels?: string; assignees?: string; q?: string } => {
    const out: { card?: string; view?: "full"; attachment?: string; labels?: string; assignees?: string; q?: string } =
      {};
    if (typeof search.card === "string" && search.card) out.card = search.card;
    if (out.card && search.view === "full") out.view = "full";
    if (out.card && typeof search.attachment === "string" && search.attachment) out.attachment = search.attachment;
    for (const key of ["labels", "assignees", "q"] as const)
      if (typeof search[key] === "string" && search[key]) out[key] = search[key];
    return out;
  },
  component: BoardRoute,
});
// The shell is not keyed by the key: a renamed board's route moves to its new key
// with the board still mounted (and its drafts kept); `BoardView` is keyed by id.
function BoardRoute() {
  const { boardKey } = boardRoute.useParams();
  return <BoardRouteShell boardKey={boardKey} />;
}
function BoardRouteShell({ boardKey }: { boardKey: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // The denial state has no board identity left in the response, so the last
  // readable board is remembered to key the removal of its private caches, and
  // to tell a renamed key from lost access.
  const identityRef = useRef<{ boardId: string; boardKey: string } | null>(null);
  const identity = () => (identityRef.current?.boardKey === boardKey.toUpperCase() ? identityRef.current : null);
  const meta = useQuery({
    queryKey: ["board-meta-by-key", boardKey],
    queryFn: () => loadBoardMetaByKey(boardKey, identity()?.boardId ?? null),
    // A pending access change is a wait for the server, not a failed read: it is
    // polled until the operation is released instead of giving up on a budget.
    retry: (_count, error) => isAccessChangePending(error),
    retryDelay: 2_000,
  });
  const accessChangePending = isAccessChangePending(meta.failureReason) || isAccessChangePending(meta.error);
  const renamedTo = meta.data && meta.data.key !== boardKey.toUpperCase() ? meta.data : null;
  useEffect(() => {
    if (meta.data && !renamedTo) identityRef.current = { boardId: meta.data.id, boardKey: meta.data.key };
  }, [meta.data, renamedTo]);
  // The board's key was renamed: follow it, seeding the new key's read so the
  // board stays mounted, instead of treating the old key's 403 as lost access.
  // The open card's task key moves with the board key in the same navigation,
  // which skips the unsaved-draft blocker: the card (and its draft) stays open.
  // The old key's entry is dropped once left, so a later read of that key (a
  // denial, or another board that takes it) is not answered by this board.
  useEffect(() => {
    if (!renamedTo) return;
    const fromKey = boardKey.toUpperCase();
    queryClient.setQueryData(["board-meta-by-key", renamedTo.key], renamedTo);
    void navigate({
      to: "/board/$boardKey",
      params: { boardKey: renamedTo.key },
      search: (prev: Record<string, unknown>) =>
        typeof prev.card === "string" ? { ...prev, card: rekeyTaskKey(prev.card, fromKey, renamedTo.key) } : prev,
      replace: true,
      ignoreBlocker: true,
    }).then(() => queryClient.removeQueries({ queryKey: ["board-meta-by-key", boardKey], exact: true }));
  }, [renamedTo, boardKey, navigate, queryClient]);
  const denied = meta.data === null;
  useEffect(() => {
    if (!denied) return;
    const known = identityRef.current?.boardKey === boardKey.toUpperCase() ? identityRef.current : null;
    identityRef.current = null;
    clearBoardAccessCaches(queryClient, known ?? { boardKey });
  }, [denied, boardKey, queryClient]);
  // A pending read is not a denial: a board that already loaded stays mounted
  // with its drafts and hides its stale content until the server releases it,
  // because replacing the route here is what destroyed an unsent card draft.
  // Only a confirmed denial (or a board that never loaded) replaces the route.
  if (!meta.data) {
    if (accessChangePending)
      return (
        <div className="route-state">
          <p role="status">Board access is changing…</p>
          <p>Waiting for the change to finish before this board can load.</p>
          <Button onClick={() => void meta.refetch()}>Check again</Button>
        </div>
      );
    if (meta.isPending) return <div className="route-state">Loading board…</div>;
    if (denied)
      return (
        <div className="route-state">
          <p>You no longer have access to this board.</p>
          <Link to="/" className={buttonVariants({ variant: "link" })}>
            Back to Home
          </Link>
        </div>
      );
    return (
      <div className="route-state">
        <p role="alert">Could not load board.</p>
        <Button onClick={() => void meta.refetch()}>Retry</Button>
      </div>
    );
  }
  // Until the follow lands, the board keeps the URL's key so the open card's
  // task key still resolves (an unresolved card closes and loses its draft).
  const boardMeta = renamedTo ? { ...renamedTo, key: boardKey.toUpperCase() } : meta.data;
  return (
    <BoardView
      key={meta.data.id}
      boardId={meta.data.id}
      boardMeta={boardMeta}
      accessChangePending={accessChangePending}
      accessCheckedAt={meta.dataUpdatedAt}
    />
  );
}

export const router = createRouter({
  routeTree: rootRoute.addChildren([
    indexRoute,
    workspaceRoute,
    membersRoute,
    settingsRoute,
    joinRoute,
    profileRoute,
    mcpServerRoute,
    accountInvitesRoute,
    accountGitHubRoute,
    allWorkspacesRoute,
    loginRoute,
    signupRoute,
    boardRoute,
  ]),
});
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
