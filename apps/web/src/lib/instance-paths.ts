/**
 * The first path segments the instance (the Worker) serves on the web app's origin; every other path is
 * the web app's own. The dev server proxies these (vite.config.ts) and the demo answers them (ADR 0021).
 * They are wrangler.jsonc's `run_worker_first` except `webhooks`, which only GitHub calls, never the browser.
 */
export const INSTANCE_PATHS = [
  "me",
  "boards",
  "workspaces",
  "users",
  "invites",
  "auth",
  "presence",
  "mcp",
  "github-app",
  "access-changes",
] as const;

/** The instance paths that also open a WebSocket. */
export const SOCKET_PATHS: readonly (typeof INSTANCE_PATHS)[number][] = ["boards", "presence"];

/**
 * Matches `/<segment>` alone or followed by `/` or a query string, so `/mcp` is the instance's and `/mcp-server`
 * the app's. Vite matches proxy keys against the URL with its query, so `?` must end a segment too.
 */
export const instancePathPattern = (segment: string) => `^/${segment}(?:[/?]|$)`;

const INSTANCE_PATH = new RegExp(`^/(${INSTANCE_PATHS.join("|")})(?:/|$)`);

/** Whether `pathname` is one the instance serves. */
export const isInstancePath = (pathname: string) => INSTANCE_PATH.test(pathname);
