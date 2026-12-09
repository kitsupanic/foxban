import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { connectRepos, enqueueBackfill } from "../src/github-repos";
import { handleGitHubWebhook } from "../src/github-webhook";
import { firstWorkspaceId } from "./first-workspace";
import {
  ORIGIN,
  OWNER,
  adminSession,
  deliver,
  github,
  installApp,
  installation,
  repo,
  request,
  signature,
  useFakeGitHub,
} from "./github-test-kit";

/**
 * Webhooks and connected repos (ADR 0018), driven through the real Worker, with the
 * fake GitHub and signed deliveries from github-test-kit.ts.
 */
useFakeGitHub();

type RepoView = { id: number; fullName: string; private: boolean };
/**
 * What opening the Admin page shows. Opening it re-reads the install from GitHub, so
 * by default GitHub's listing is down for the read: the page then shows what the webhooks built.
 */
async function adminView(admin: string, { listingDown = true } = {}) {
  github.listingDown = listingDown;
  const response = await SELF.fetch(`${ORIGIN}/github-app`, { headers: { cookie: admin } });
  expect(response.status).toBe(200);
  return response.json<{
    app: {
      repos: RepoView[];
      reposRefreshed: boolean;
      owner: string | null;
      ignoredAccounts: string[];
      settingsUrl: string | null;
    };
  }>();
}
/** The connected repos the Admin page lists, sorted. */
async function connectedRepos(admin: string, options?: { listingDown?: boolean }): Promise<string[]> {
  return (await adminView(admin, options)).app.repos.map((repo) => repo.fullName).sort();
}
/**
 * Makes the fake GitHub check a scoped token's repos as GitHub does: it is refused (422) unless the installation,
 * per `github.installations`, can reach every repo it names.
 */
function honorTokenScopes(): void {
  const kitFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const mint = init?.method === "POST" ? /\/app\/installations\/(\d+)\/access_tokens$/.exec(url) : null;
    const ids =
      mint && typeof init?.body === "string"
        ? (JSON.parse(init.body) as { repository_ids?: number[] }).repository_ids
        : undefined;
    if (mint && ids) {
      const reachable = github.installations.find((i) => i.id === Number(mint[1]))?.repos.map((r) => r.id) ?? [];
      if (!ids.every((id) => reachable.includes(id)))
        return Response.json({ message: "Unprocessable Entity" }, { status: 422 });
    }
    return kitFetch(input, init);
  }) as typeof fetch;
}

describe("the webhook endpoint's signature check", () => {
  beforeEach(installApp);

  it("rejects an unsigned request", async () => {
    const response = await request("POST", "/webhooks/github", { body: "{}", headers: { "x-github-event": "ping" } });
    expect(response.status).toBe(401);
  });

  it("rejects a request signed with another secret, or with a malformed signature", async () => {
    expect((await deliver("ping", { zen: "x" }, "someone else's secret")).status).toBe(401);
    for (const header of ["", "sha256=", "sha256=zz", "sha1=abc", await signature("{}")]) {
      const response = await request("POST", "/webhooks/github", {
        body: JSON.stringify({ zen: "x" }),
        headers: { "x-github-event": "ping", "x-hub-signature-256": header },
      });
      expect(response.status).toBe(401);
    }
  });

  it("checks the signature before parsing: unparsable but correctly signed is a 400, unsigned is a 401", async () => {
    // GitHub's documented example: this secret and this body sign to this value.
    const documented = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    const signed = await request("POST", "/webhooks/github", {
      body: "Hello, World!",
      headers: { "x-github-event": "ping", "x-hub-signature-256": documented },
    });
    expect(signed.status).toBe(400);
    const unsigned = await request("POST", "/webhooks/github", {
      body: "Hello, World!",
      headers: { "x-github-event": "ping" },
    });
    expect(unsigned.status).toBe(401);
  });

  it("refuses a body over the 5 MB cap before reading it, however it is announced", async () => {
    const big = "a".repeat(5 * 1024 * 1024 + 1);
    const headers = { "x-github-event": "ping", "x-hub-signature-256": await signature(big) };
    // Declared: the Content-Length alone is enough.
    expect(
      (
        await request("POST", "/webhooks/github", {
          body: big,
          headers: { ...headers, "content-length": String(big.length) },
        })
      ).status,
    ).toBe(413);
    // Streamed with no length: the read stops at the cap.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const streamed = await SELF.fetch(`${ORIGIN}/webhooks/github`, {
      method: "POST",
      headers,
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(413);
  });

  it("answers a signed ping", async () => {
    expect((await deliver("ping", { zen: "Keep it logically awesome." })).status).toBe(200);
  });
});

describe("a webhook before the instance has a GitHub App", () => {
  it("is not found, signed or not", async () => {
    expect((await deliver("ping", { zen: "x" })).status).toBe(404);
  });
});

describe("repository events", () => {
  beforeEach(installApp);

  const REPO_EVENTS: Array<[string, Record<string, unknown>]> = [
    ["pull_request", { action: "opened", number: 5 }],
    ["push", { ref: "refs/heads/main" }],
    ["create", { ref: "feature", ref_type: "branch" }],
    ["delete", { ref: "feature", ref_type: "branch" }],
  ];

  it("drops events from repos that aren't connected, with a 2xx so GitHub doesn't count a failure", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    for (const [event, payload] of REPO_EVENTS) {
      const response = await deliver(event, { ...payload, repository: repo(999, "Stranger/elsewhere") });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: "dropped" });
    }
  });

  // Pull request and branch events become development info; github-development.test.ts and github-branches.test.ts cover them.
  it("drops branch events that name no task key, without asking GitHub", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    // Connecting minted a token to check the repos are reachable; only what the branch events ask counts here.
    github.calls.length = 0;
    for (const [event, payload] of REPO_EVENTS.filter(([event]) => event !== "pull_request")) {
      const response = await deliver(event, { ...payload, repository: repo(101, `${OWNER}/api`) });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: "dropped" });
    }
    expect(github.calls.filter((call) => call.includes("/repos/") || call.includes("access_tokens"))).toEqual([]);
  });

  it("stores the new name when a connected repo was renamed", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    // A pull_request payload this bare is a 400 later in the handler; the name is stored before that, but push says it cleanly.
    for (const [event, payload] of REPO_EVENTS.filter(([event]) => event !== "pull_request")) {
      const response = await deliver(event, { ...payload, repository: repo(101, `${OWNER}/api-${event}`) });
      expect(response.status).toBe(200);
      expect(await connectedRepos(await adminSession())).toEqual([`${OWNER}/api-${event}`]);
    }
  });

  // `updated_at` moves forward on a rename, so a late or redelivered event cannot write the old name back.
  it("keeps a renamed repo's new name when an older event still carries the old one", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    const push = async (fullName: string, updatedAt: string) =>
      (await deliver("push", { ref: "refs/heads/main", repository: { ...repo(101, fullName), updated_at: updatedAt } }))
        .status;
    expect(await push(`${OWNER}/api-new`, "2026-02-01T00:00:00Z")).toBe(200);
    expect(await connectedRepos(await adminSession())).toEqual([`${OWNER}/api-new`]);
    expect(await push(`${OWNER}/api`, "2026-01-01T00:00:00Z")).toBe(200);
    expect(await connectedRepos(await adminSession())).toEqual([`${OWNER}/api-new`]);
    expect(await push(`${OWNER}/api-newer`, "2026-03-01T00:00:00Z")).toBe(200);
    expect(await connectedRepos(await adminSession())).toEqual([`${OWNER}/api-newer`]);
  });

  // An installation event lists no `updated_at`: an unchanged name keeps its date, so the old name still cannot come back.
  it("keeps a renamed repo's date when an installation event lists the same name without one", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    const push = async (fullName: string, updatedAt: string) =>
      (await deliver("push", { ref: "refs/heads/main", repository: { ...repo(101, fullName), updated_at: updatedAt } }))
        .status;
    expect(await push(`${OWNER}/api-new`, "2026-02-01T00:00:00Z")).toBe(200);
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api-new`)],
    });
    expect(await push(`${OWNER}/api`, "2026-01-01T00:00:00Z")).toBe(200);
    expect(await connectedRepos(await adminSession())).toEqual([`${OWNER}/api-new`]);
  });

  it("dates a name the Admin page re-read, so an event older than that read cannot undo it", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    const renamed = { id: 101, full_name: `${OWNER}/api-new`, updated_at: "2026-02-01T00:00:00Z" };
    github.installations = [{ id: 7, account: OWNER, repos: [renamed] }];
    expect(await connectedRepos(admin, { listingDown: false })).toEqual([`${OWNER}/api-new`]);
    const late = await deliver("push", {
      ref: "refs/heads/main",
      repository: { ...repo(101, `${OWNER}/api`), updated_at: "2026-01-01T00:00:00Z" },
    });
    expect(late.status).toBe(200);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api-new`]);
  });

  // A repo transferred to another account keeps its row until a re-read: that account's events must not reach the cards.
  it("drops events for a connected repo that come from another installation, changing nothing", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    github.calls.length = 0;
    for (const [event, payload] of REPO_EVENTS) {
      const response = await deliver(event, {
        ...payload,
        installation: { id: 8 },
        repository: repo(101, `Stranger/api-${event}`),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ result: "dropped" });
    }
    expect(github.calls).toEqual([]);
    expect(await connectedRepos(await adminSession())).toEqual([`${OWNER}/api`]);
  });

  it("answers 2xx to events it has no use for", async () => {
    const response = await deliver("star", { action: "created", repository: repo(101, `${OWNER}/api`) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: "ignored" });
  });

  // GitHub hangs up after 10 s, and the runtime may then cancel what the handler has not finished: the repair of a
  // failed event must be part of the work held open, not run after it settled.
  it("queues a failed event's repo for repair within the work it holds open", async () => {
    const admin = await adminSession();
    const key = `W${crypto.randomUUID().replaceAll("-", "").slice(0, 5).toUpperCase()}`;
    const created = await SELF.fetch(`${ORIGIN}/boards`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: admin },
      body: JSON.stringify({ name: `Board ${key}`, key, workspaceId: await firstWorkspaceId(admin) }),
    });
    expect(created.status).toBe(200);
    await connectRepos(env, installation().id, [{ id: 101, fullName: `${OWNER}/api`, private: false }]);
    await env.DB.exec("DELETE FROM github_backfill_queue");
    // The branch names the board, so the event mints a token; GitHub refuses it (the installation is suspended) and the event fails.
    github.installations = [
      { id: installation().id, account: OWNER, repos: [{ id: 101, full_name: `${OWNER}/api` }], suspended: true },
    ];
    const body = JSON.stringify({
      ref: `refs/heads/${key}-1-work`,
      repository: repo(101, `${OWNER}/api`),
      installation: { id: installation().id },
    });
    const headers = {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-hub-signature-256": await signature(body),
    };

    let holdOpen!: (work: Promise<unknown>) => void;
    const heldOpen = new Promise<unknown>((resolve) => (holdOpen = resolve));
    const answer = handleGitHubWebhook(
      env,
      new Request(`${ORIGIN}/webhooks/github`, { method: "POST", body, headers }),
      { waitUntil: holdOpen },
    );
    // Wait only for what the handler held open, as the runtime does once GitHub has hung up.
    await heldOpen;
    expect((await env.DB.prepare("SELECT repo_id AS repoId FROM github_backfill_queue").all()).results).toEqual([
      { repoId: 101 },
    ]);
    expect((await answer).status).toBe(502);
  });
});

describe("installing the App", () => {
  beforeEach(installApp);

  it("connects the repos the owner installs it on, and the Admin page lists them", async () => {
    const admin = await adminSession();
    expect(await connectedRepos(admin)).toEqual([]);

    const response = await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`, true), repo(102, `${OWNER}/web`)],
    });
    expect(response.status).toBe(200);
    expect((await adminView(admin)).app.repos).toEqual([
      { id: 101, fullName: `${OWNER}/api`, private: true },
      { id: 102, fullName: `${OWNER}/web`, private: false },
    ]);
  });

  // The App is public (GitHub only lets the owner authorize a private one), so anyone can install it.
  it("ignores an installation on an account other than the App's owner", async () => {
    const admin = await adminSession();
    const response = await deliver("installation", {
      action: "created",
      installation: installation(8, "Stranger"),
      repositories: [repo(201, "Stranger/secrets")],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: "ignored" });
    expect(await connectedRepos(admin)).toEqual([]);
  });

  it("matches the owner's login without regard to case", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7, OWNER.toLowerCase()),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`]);
  });

  it("disconnects an installation's repos when it is uninstalled or suspended, and reconnects them on unsuspend", async () => {
    const admin = await adminSession();
    const repositories = [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)];
    const other = [repo(301, `${OWNER}/other`)];
    await deliver("installation", { action: "created", installation: installation(7), repositories });
    await deliver("installation", { action: "created", installation: installation(9), repositories: other });

    // Removing needs no proof of ownership, so GitHub being down doesn't stop it.
    github.owner = null;
    github.installations = [{ id: 7, account: OWNER, repos: repositories, suspended: true }];
    expect((await deliver("installation", { action: "suspend", installation: installation(7) })).status).toBe(200);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/other`]);

    github.owner = OWNER;
    github.installations = [];
    await deliver("installation", { action: "unsuspend", installation: installation(7), repositories });
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`, `${OWNER}/other`, `${OWNER}/web`]);

    github.owner = null;
    await deliver("installation", { action: "deleted", installation: installation(7), repositories });
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/other`]);
  });

  it("ignores a late suspend for an installation GitHub still serves, and fails the delivery when GitHub cannot say", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });

    // Delivered after the unsuspend: the token still mints, so the installation is live.
    const late = await deliver("installation", { action: "suspend", installation: installation(7) });
    expect(late.status).toBe(200);
    expect(await late.json()).toEqual({ result: "ignored" });
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`]);

    // A token refusal that is not "suspended" (GitHub down) keeps the repos and fails the delivery.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).includes("/access_tokens")
        ? Response.json({ message: "Service Unavailable" }, { status: 503 })
        : realFetch(input, init)) as typeof fetch;
    try {
      expect((await deliver("installation", { action: "suspend", installation: installation(7) })).status).toBe(502);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`]);
  });

  it("adds and removes repos as they are added to and removed from the installation", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    await deliver("installation", {
      action: "created",
      installation: installation(9),
      repositories: [repo(301, `${OWNER}/other`)],
    });

    const added = await deliver("installation_repositories", {
      action: "added",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [repo(102, `${OWNER}/web`, true)],
      repositories_removed: [],
    });
    expect(added.status).toBe(200);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`, `${OWNER}/other`, `${OWNER}/web`]);

    // GitHub's truth after the removal: installation 7 no longer reaches api. Removing needs no proof of ownership.
    github.installations = [
      { id: 7, account: OWNER, repos: [{ id: 102, full_name: `${OWNER}/web` }] },
      { id: 9, account: OWNER, repos: [{ id: 301, full_name: `${OWNER}/other` }] },
    ];
    honorTokenScopes();
    github.owner = null;
    const removed = (repos: ReturnType<typeof repo>[]) =>
      deliver("installation_repositories", {
        action: "removed",
        installation: installation(7),
        repository_selection: "selected",
        repositories_added: [],
        repositories_removed: repos,
      });
    // Removing is keyed by the installation too: installation 7 cannot drop installation 9's repo.
    await removed([repo(301, `${OWNER}/other`)]);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`, `${OWNER}/other`, `${OWNER}/web`]);
    await removed([repo(101, `${OWNER}/api`)]);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/other`, `${OWNER}/web`]);
  });

  // Deliveries can arrive out of order: an "added" that GitHub no longer backs must not connect the repo.
  it("does not connect a repo whose 'added' arrived after its 'removed'", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    // GitHub's truth: web was added, then removed again. The installation can no longer reach it.
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: 101, full_name: `${OWNER}/api` }] }];
    honorTokenScopes();

    const added = await deliver("installation_repositories", {
      action: "added",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [repo(102, `${OWNER}/web`)],
      repositories_removed: [],
    });
    expect(added.status).toBe(200);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`]);
  });

  // The mirror case: the admin deselected web and reselected it, and the "removed" arrived after the "added".
  it("removed after added: repo stays connected when still reachable", async () => {
    const admin = await adminSession();
    const repos = [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)];
    await deliver("installation", { action: "created", installation: installation(7), repositories: repos });
    github.installations = [
      {
        id: 7,
        account: OWNER,
        repos: [
          { id: 101, full_name: `${OWNER}/api` },
          { id: 102, full_name: `${OWNER}/web` },
        ],
      },
    ];
    honorTokenScopes();
    await deliver("installation_repositories", {
      action: "added",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [repos[1]!],
      repositories_removed: [],
    });

    const late = await deliver("installation_repositories", {
      action: "removed",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [repos[1]!],
    });
    expect(late.status).toBe(200);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`, `${OWNER}/web`]);
  });

  // GitHub refuses a scoped token when any one repo is gone, so all are dropped and the re-read reconnects the reachable ones.
  it("on a late 'removed' naming several repos, drops only the ones GitHub no longer lets the installation reach", async () => {
    const admin = await adminSession();
    const repos = [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)];
    await deliver("installation", { action: "created", installation: installation(7), repositories: repos });
    // web was reselected since; api is really gone.
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: 102, full_name: `${OWNER}/web` }] }];
    honorTokenScopes();

    const late = await deliver("installation_repositories", {
      action: "removed",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: repos,
    });
    expect(late.status).toBe(200);
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/web`]);
  });

  // A stale "removed" (web was reselected since) whose re-read cannot read GitHub would leave web disconnected for good:
  // the delivery fails and nothing is dropped, so the Admin page's re-read still sees both.
  it("on a 'removed' naming several repos, fails without dropping any when the re-read cannot read GitHub", async () => {
    const admin = await adminSession();
    const repos = [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)];
    await deliver("installation", { action: "created", installation: installation(7), repositories: repos });
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: 102, full_name: `${OWNER}/web` }] }];
    honorTokenScopes();
    github.listingDown = true;

    const late = await deliver("installation_repositories", {
      action: "removed",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: repos,
    });
    expect(late.status).toBe(502);
    expect(await connectedRepos(admin, { listingDown: true })).toEqual([`${OWNER}/api`, `${OWNER}/web`]);
  });

  // A re-read past the page cap drops nothing, so on a big installation the removal would never land:
  // it is applied as delivered instead.
  it("on a 'removed' naming several repos, disconnects them as delivered when the re-read ran past the page cap", async () => {
    const admin = await adminSession();
    const repos = [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)];
    // Connected directly: a delivery would start a backfill drain whose GitHub calls land in the count below.
    await connectRepos(
      env,
      7,
      [...repos, repo(103, `${OWNER}/keep`)].map((r) => ({ id: r.id, fullName: r.full_name, private: false })),
    );
    // api and web are gone; the re-read runs out of its 50 GitHub calls on full pages of 100 repos.
    const many = Array.from({ length: 5000 }, (_, i) => ({ id: 10_000 + i, full_name: `${OWNER}/repo-${i}` }));
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: 103, full_name: `${OWNER}/keep` }, ...many] }];
    honorTokenScopes();
    github.calls = [];

    const late = await deliver("installation_repositories", {
      action: "removed",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: repos,
    });
    expect(late.status).toBe(200);
    // The scoped mint the re-read follows counts too: past 50 `fetch` throws and the delivery would fail instead.
    expect(github.calls.length).toBeLessThanOrEqual(50);
    const left = await connectedRepos(admin, { listingDown: true });
    expect(left).toContain(`${OWNER}/keep`);
    expect(left).not.toContain(`${OWNER}/api`);
    expect(left).not.toContain(`${OWNER}/web`);
  });

  // GitHub does not redeliver a failed delivery, so a removal it cannot check is applied rather than lost.
  it("applies a 'removed' as delivered when GitHub cannot answer the reachability check", async () => {
    const admin = await adminSession();
    const repos = [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)];
    await deliver("installation", { action: "created", installation: installation(7), repositories: repos });
    const kitFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const mint = init?.method === "POST" && url.endsWith("/app/installations/7/access_tokens");
      return mint ? Response.json({ message: "Server Error" }, { status: 500 }) : kitFetch(input, init);
    }) as typeof fetch;

    const late = await deliver("installation_repositories", {
      action: "removed",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [repos[1]!],
    });
    expect(late.status).toBe(200);
    expect(await connectedRepos(admin, { listingDown: true })).toEqual([`${OWNER}/api`]);
  });

  it("asks GitHub nothing for a 'removed' naming no repo this installation connected", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    const kitFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      return kitFetch(input, init);
    }) as typeof fetch;

    const stranger = await deliver("installation_repositories", {
      action: "removed",
      installation: installation(8),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [repo(101, `${OWNER}/api`)],
    });
    expect(stranger.status).toBe(200);
    expect(calls).toBe(0);
  });

  // The same check for `installation` events: a late "created" for an installation since deleted must not move repos onto it.
  it("does not move repos back to an installation that is gone when its old 'created' arrives late", async () => {
    await deliver("installation", {
      action: "created",
      installation: installation(9),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    // GitHub's truth: installation 7 was deleted and the repo now belongs to installation 9.
    github.installations = [{ id: 9, account: OWNER, repos: [{ id: 101, full_name: `${OWNER}/api` }] }];
    const kitFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const dead = init?.method === "POST" && url.endsWith("/app/installations/7/access_tokens");
      return dead ? Response.json({ message: "Not Found" }, { status: 404 }) : kitFetch(input, init);
    }) as typeof fetch;

    const late = await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    expect(late.status).toBe(200);
    const installationOf = () =>
      env.DB.prepare("SELECT installation_id AS id FROM github_repos WHERE repo_id = 101").first<{ id: number }>();
    expect(await installationOf()).toEqual({ id: 9 });
  });

  it("ignores repos added to an installation on someone else's account", async () => {
    const admin = await adminSession();
    await deliver("installation_repositories", {
      action: "added",
      installation: installation(8, "Stranger"),
      repository_selection: "all",
      repositories_added: [repo(201, "Stranger/secrets")],
      repositories_removed: [],
    });
    expect(await connectedRepos(admin)).toEqual([]);
  });

  // The drain can pass the free plan's CPU time, and a run killed for it still spends one of a repo's five attempts:
  // only a delivery that queued backfill starts one; the two-minute cron drains the rest.
  it("starts the backfill drain only for a delivery that queued backfill", async () => {
    /** Delivers straight to the handler and counts what it holds open: its own work, then the drain if it started one. */
    const drainsStarted = async (event: string, payload: unknown) => {
      const body = JSON.stringify(payload);
      const headers = {
        "content-type": "application/json",
        "x-github-event": event,
        "x-hub-signature-256": await signature(body),
      };
      const held: Promise<unknown>[] = [];
      const response = await handleGitHubWebhook(
        env,
        new Request(`${ORIGIN}/webhooks/github`, { method: "POST", body, headers }),
        { waitUntil: (work) => void held.push(work) },
      );
      expect(response.status).toBe(200);
      await Promise.all(held);
      return { result: (await response.json<{ result: string }>()).result, drains: held.length - 1 };
    };
    const stranger = {
      action: "created",
      installation: installation(8, "Stranger"),
      repositories: [repo(201, "Stranger/secrets")],
    };
    expect(await drainsStarted("installation", stranger)).toEqual({ result: "ignored", drains: 0 });

    const owned = {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)],
    };
    expect(await drainsStarted("installation", owned)).toEqual({ result: "applied", drains: 1 });

    const removed = {
      action: "removed",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [repo(102, `${OWNER}/web`)],
    };
    expect(await drainsStarted("installation_repositories", removed)).toEqual({ result: "applied", drains: 0 });

    expect(await drainsStarted("installation", { action: "deleted", installation: installation(7) })).toEqual({
      result: "applied",
      drains: 0,
    });
  });

  // A re-read can page through a big installation's repos, past the free plan's 50 outbound calls with the drain's on top:
  // what it queued waits for the cron's own invocation.
  it("leaves the backfill a re-read queued to the cron, asking GitHub nothing more in the delivery", async () => {
    // 102 is reachable but not yet connected; 101 is gone, so a token scoped to both is refused and the delivery re-reads.
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: 102, full_name: `${OWNER}/web` }] }];
    honorTokenScopes();
    const body = JSON.stringify({
      action: "added",
      installation: installation(7),
      repository_selection: "selected",
      repositories_added: [repo(101, `${OWNER}/api`), repo(102, `${OWNER}/web`)],
      repositories_removed: [],
    });
    const headers = {
      "content-type": "application/json",
      "x-github-event": "installation_repositories",
      "x-hub-signature-256": await signature(body),
    };
    const held: Promise<unknown>[] = [];
    const response = await handleGitHubWebhook(
      env,
      new Request(`${ORIGIN}/webhooks/github`, { method: "POST", body, headers }),
      { waitUntil: (work) => void held.push(work) },
    );
    expect(response.status).toBe(200);
    const callsBeforeDrain = github.calls.length;
    await Promise.all(held);
    // The drain started (the re-read queued 102) but made no GitHub call, and left 102 queued with no attempt counted.
    expect(held.length).toBe(2);
    expect(github.calls.length).toBe(callsBeforeDrain);
    expect(
      await env.DB.prepare("SELECT repo_id AS id, attempts FROM github_backfill_queue WHERE repo_id = 102").first(),
    ).toEqual({ id: 102, attempts: 0 });
  });

  it("connects nothing, and fails the delivery, when GitHub cannot say who owns the App", async () => {
    const admin = await adminSession();
    github.owner = null;
    const response = await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    expect(response.status).toBe(502);
    expect(await connectedRepos(admin)).toEqual([]);
  });
});

describe("opening the Admin page", () => {
  beforeEach(installApp);

  // GitHub does not retry a failed delivery, so a missed event must not stay missed.
  it("re-reads the install's repos from GitHub, healing events the instance never received", async () => {
    const admin = await adminSession();
    // The webhooks connected api and old; then deliveries were lost: old was removed and web was added.
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`), repo(103, `${OWNER}/old`)],
    });
    github.installations = [
      {
        id: 7,
        account: OWNER,
        repos: [
          { id: 101, full_name: `${OWNER}/api` },
          { id: 102, full_name: `${OWNER}/web`, private: true },
        ],
      },
    ];

    const view = await adminView(admin, { listingDown: false });
    expect(view.app.reposRefreshed).toBe(true);
    expect(view.app.repos).toEqual([
      { id: 101, fullName: `${OWNER}/api`, private: false },
      { id: 102, fullName: `${OWNER}/web`, private: true },
    ]);
    // It stays healed once GitHub is out of reach again.
    expect(await connectedRepos(admin)).toEqual([`${OWNER}/api`, `${OWNER}/web`]);
  });

  it("connects only the owner's active installations, and every repo however many pages GitHub needs", async () => {
    const admin = await adminSession();
    const many = Array.from({ length: 230 }, (_, i) => ({
      id: 1000 + i,
      full_name: `${OWNER}/repo-${String(i).padStart(3, "0")}`,
    }));
    github.installations = [
      { id: 7, account: OWNER.toLowerCase(), repos: many },
      { id: 8, account: "Stranger", repos: [{ id: 201, full_name: "Stranger/secrets" }] },
      { id: 9, account: OWNER, repos: [{ id: 301, full_name: `${OWNER}/paused` }], suspended: true },
    ];
    const view = await adminView(admin, { listingDown: false });
    expect(view.app.reposRefreshed).toBe(true);
    expect(view.app.repos).toHaveLength(230);
    expect(view.app.repos.map((r) => r.fullName)).not.toContain("Stranger/secrets");
    expect(view.app.repos.map((r) => r.fullName)).not.toContain(`${OWNER}/paused`);
    // The page says whose installs count and which ones it skipped (suspended ones are not listed).
    expect(view.app.owner).toBe(OWNER);
    expect(view.app.ignoredAccounts).toEqual(["Stranger"]);
    expect(view.app.settingsUrl).toMatch(/\/settings\/apps\/foxban-test\/advanced$/);
  });

  // A public App can pass the list's cap of 1,000 installations; the owner's is asked for directly, so the cap never
  // hides it, and a cut-short list of strangers no longer stops the owner's deselected repos from being dropped.
  it("finds the owner's installation past the installation list's cap, and still drops a repo the owner deselected", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`), repo(103, `${OWNER}/old`)],
    });

    // 100 installations per page for 10 pages: the cap is hit with a full last page, and the owner's comes after it.
    const strangers = Array.from({ length: 1000 }, (_, i) => ({ id: 1000 + i, account: `Stranger${i}`, repos: [] }));
    github.installations = [
      ...strangers,
      {
        id: 7,
        account: OWNER,
        repos: [
          { id: 101, full_name: `${OWNER}/api` },
          { id: 102, full_name: `${OWNER}/web` },
        ],
      },
    ];
    const view = await adminView(admin, { listingDown: false });
    expect(view.app.reposRefreshed).toBe(true);
    expect(github.calls).toContain(`GET /users/${OWNER}/installation`);
    expect(view.app.repos.map((r) => r.fullName).sort()).toEqual([`${OWNER}/api`, `${OWNER}/web`]);
    // The strangers the capped list reached are still named.
    expect(view.app.ignoredAccounts).toHaveLength(1000);
  });

  it("asks an organization owner's installation at the organization's path", async () => {
    const admin = await adminSession();
    github.organization = true;
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: 101, full_name: `${OWNER}/api` }] }];
    const view = await adminView(admin, { listingDown: false });
    expect(github.calls).toContain(`GET /orgs/${OWNER}/installation`);
    expect(view.app.repos.map((r) => r.fullName)).toEqual([`${OWNER}/api`]);
    expect(view.app.settingsUrl).toMatch(new RegExp(`/organizations/${OWNER}/settings/apps/foxban-test/advanced$`));
  });

  it("drops every repo when the owner has not installed the App, and names the strangers who did", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    github.installations = [{ id: 8, account: "Stranger", repos: [{ id: 201, full_name: "Stranger/secrets" }] }];
    const view = await adminView(admin, { listingDown: false });
    expect(view.app.reposRefreshed).toBe(true);
    expect(view.app.repos).toEqual([]);
    expect(view.app.ignoredAccounts).toEqual(["Stranger"]);
  });

  // Past 50 outbound subrequests `fetch` throws, so a re-read that paged through them all failed every time and never healed.
  it("drops nothing, and stays within 50 GitHub calls, when one installation holds more repos than one re-read can list", async () => {
    const admin = await adminSession();
    // Connected directly: a delivery would start a backfill drain whose GitHub calls land in the count below.
    await connectRepos(env, 7, [{ id: 101, fullName: `${OWNER}/old`, private: false }]);
    const many = Array.from({ length: 5000 }, (_, i) => ({ id: 10_000 + i, full_name: `${OWNER}/repo-${i}` }));
    github.installations = [{ id: 7, account: OWNER, repos: many }];
    github.calls = [];
    const view = await adminView(admin, { listingDown: false });
    expect(github.calls.length).toBeLessThanOrEqual(50);
    expect(view.app.reposRefreshed).toBe(true);
    // GET /app, the owner's installation, one page of installations and the token leave 46 repo pages; the last is full, so GitHub may have had more.
    expect(view.app.repos).toHaveLength(4601);
    expect(view.app.repos.map((r) => r.fullName)).toContain(`${OWNER}/old`);
  });

  it("shows the last known repos, marked as not refreshed, when GitHub cannot be reached", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    const view = await adminView(admin, { listingDown: true });
    expect(view.app.reposRefreshed).toBe(false);
    expect(view.app.owner).toBeNull();
    expect(view.app.repos.map((r) => r.fullName)).toEqual([`${OWNER}/api`]);
  });

  it("keeps a repo a webhook connects while the page is reading GitHub", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(7),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    github.installations = [{ id: 7, account: OWNER, repos: [{ id: 101, full_name: `${OWNER}/api` }] }];
    // GitHub answers the page's repo list without web, then web's "added" webhook commits what it writes
    // (connectRepos and enqueueBackfill) before the page drops what it did not see.
    const fakeFetch = globalThis.fetch;
    let raced = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fakeFetch(input, init);
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (!raced && url.pathname === "/installation/repositories") {
        raced = true;
        await connectRepos(env, 7, [{ id: 102, fullName: `${OWNER}/web`, private: false }]);
        await enqueueBackfill(env, [102]);
      }
      return response;
    }) as typeof fetch;

    const view = await adminView(admin, { listingDown: false });

    expect(raced).toBe(true);
    expect(view.app.repos.map((r) => r.fullName)).toEqual([`${OWNER}/api`, `${OWNER}/web`]);
    expect(
      await env.DB.prepare("SELECT repo_id FROM github_backfill_queue WHERE repo_id = 102").first(),
    ).not.toBeNull();
  });

  it("drops every repo when GitHub says the owner has no active installation", async () => {
    const admin = await adminSession();
    await deliver("installation", {
      action: "created",
      installation: installation(),
      repositories: [repo(101, `${OWNER}/api`)],
    });
    expect(await connectedRepos(admin, { listingDown: false })).toEqual([]);
  });
});
