/**
 * GitHub App JWT signing and REST API helpers using WebCrypto (no Node APIs).
 */
import type { DevelopmentPullRequest } from "@foxban/shared";
import { z } from "zod";
import { base64Url, fromBase64 } from "./base64url";

interface GitHubRepositoryRef {
  defaultBranch: string;
  /** The repo's current `owner/name`: a stored name can be stale (renamed), and another repo may hold it now. */
  fullName: string;
  /** `updated_at`, for `renameRepo`'s ordering. */
  updatedAt: string;
}

export class GitHubApiError extends Error {
  /** True when GitHub refused the request for quota reasons (403 with an exhausted limit, or 429). */
  readonly isRateLimited: boolean;
  /** Safe `Retry-After` from the response (or, for an exhausted primary limit, the time until `x-ratelimit-reset`), capped at `MAX_RETRY_AFTER_MS`. */
  readonly retryAfterMs: number | null;

  constructor(
    public readonly status: number,
    message: string,
    public readonly data?: unknown,
    options: { rateLimited?: boolean; retryAfterMs?: number | null } = {},
  ) {
    super(message);
    this.name = "GitHubApiError";
    this.isRateLimited = options.rateLimited ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

/**
 * GitHub refused to mint an installation token (`createInstallationToken`). Its 404 or 422 is about the
 * installation (deleted, or no longer holding the repo), not about whatever the token was meant to read.
 */
export class InstallationTokenError extends GitHubApiError {}

function base64UrlEncodeString(str: string): string {
  return base64Url(new TextEncoder().encode(str));
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  return fromBase64(cleaned).buffer;
}

/** DER type-length-value; lengths under 64 KiB, which a 4096-bit RSA key (about 2.4 KB) is well inside. */
function derNode(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  const n = content.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Uint8Array.from([tag, ...length, ...content]);
}

/**
 * GitHub hands out PKCS#1 keys ("BEGIN RSA PRIVATE KEY") but WebCrypto imports only
 * PKCS#8, the same key in an envelope: SEQUENCE { version 0, rsaEncryption + NULL, OCTET STRING(pkcs1) }.
 */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = derNode(
    0x30,
    Uint8Array.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]),
  );
  return derNode(0x30, Uint8Array.from([...version, ...rsaEncryption, ...derNode(0x04, pkcs1)]));
}

type ImportedKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

let cachedPrivateKey: { pem: string; key: ImportedKey } | null = null;

async function importPrivateKey(pem: string): Promise<ImportedKey> {
  if (cachedPrivateKey && cachedPrivateKey.pem === pem) {
    return cachedPrivateKey.key;
  }
  const keyBuffer = pemToArrayBuffer(pem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pem.includes("BEGIN RSA PRIVATE KEY") ? pkcs1ToPkcs8(new Uint8Array(keyBuffer)) : keyBuffer,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256",
    },
    false,
    ["sign"],
  );
  cachedPrivateKey = { pem, key };
  return key;
}

/**
 * Creates a signed RS256 JWT for GitHub App authentication.
 * Payload: iat = now - 60s, exp = now + 540s (9 minutes), iss = appId.
 */
export async function createGitHubAppJwt(appId: string, privateKeyPem: string): Promise<string> {
  const header = {
    alg: "RS256",
    typ: "JWT",
  };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iat: now - 60,
    exp: now + 540,
    iss: appId,
  };

  const headerB64 = base64UrlEncodeString(JSON.stringify(header));
  const payloadB64 = base64UrlEncodeString(JSON.stringify(payload));
  const message = `${headerB64}.${payloadB64}`;

  const cryptoKey = await importPrivateKey(privateKeyPem);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(message));

  return `${message}.${base64Url(new Uint8Array(signature))}`;
}

/**
 * The longest `Retry-After` this build will honour. Claims past a minute are
 * honoured in full up to this cap, but a single upstream header may not stop
 * status polling for days.
 */
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** A GitHub call that takes longer than this is abandoned, so a hung connection cannot hold a drain, a webhook or a login. */
export const GITHUB_FETCH_TIMEOUT_MS = 8_000;
/** Default ceiling on a GitHub response body. */
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const PULL_REQUEST_LIST_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Executes a GitHub REST API request with standard headers and bounded JSON parsing.
 */
export async function githubFetch<T>(
  url: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
    /** Response ceiling; `DEFAULT_MAX_RESPONSE_BYTES` when absent. */
    maxBytes?: number;
    /** Adds the length of the response text to `bytes`, for a caller that budgets the CPU spent parsing. */
    meter?: { bytes: number };
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "foxban",
    ...options.headers,
  };

  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  let body: string | undefined = undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }

  let response: Response;
  let text: string;
  try {
    // The signal covers the body too, so a stalled body times out the same way.
    response = await fetch(url, {
      method: options.method || "GET",
      headers,
      body,
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });
    text = await readBoundedText(response, options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
    if (options.meter) options.meter.bytes += text.length;
  } catch (error) {
    // Surfaces as the error type callers already handle (502 on the webhook, a retry in backfill).
    if (error instanceof Error && error.name === "TimeoutError")
      throw new GitHubApiError(504, "GitHub request timed out");
    throw error;
  }

  let parsed: unknown = null;
  let malformed = false;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      malformed = true;
      parsed = text.slice(0, 500);
    }
  }

  if (!response.ok) {
    const errorMsg =
      parsed && typeof parsed === "object" && "message" in parsed && typeof parsed.message === "string"
        ? parsed.message.slice(0, 500)
        : `GitHub API error: ${response.status}`;
    const retryAfterSeconds = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
    let retryAfterMs =
      Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0
        ? Math.min(retryAfterSeconds * 1000, MAX_RETRY_AFTER_MS)
        : null;
    // The primary limit sends no `Retry-After`, only when the quota comes back (`x-ratelimit-reset`, epoch seconds).
    if (retryAfterMs === null && response.headers.get("x-ratelimit-remaining") === "0") {
      const untilReset = Number.parseInt(response.headers.get("x-ratelimit-reset") ?? "", 10) * 1000 - Date.now();
      if (Number.isSafeInteger(untilReset) && untilReset > 0) retryAfterMs = Math.min(untilReset, MAX_RETRY_AFTER_MS);
    }
    // A secondary rate limit arrives as 403 carrying a `Retry-After` or an
    // "abuse"/"rate limit" message while the remaining quota usually is not zero,
    // and a primary exhaustion as the 403 whose remaining quota reads zero. Both
    // are quota refusals; a lost installation is a 401/403 that signals neither.
    const refusalMessage =
      parsed !== null && typeof parsed === "object" && "message" in parsed && typeof parsed.message === "string"
        ? parsed.message.toLowerCase()
        : "";
    const rateLimited =
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" ||
          response.headers.get("retry-after") !== null ||
          refusalMessage.includes("rate limit") ||
          refusalMessage.includes("abuse detection")));
    throw new GitHubApiError(response.status, errorMsg, parsed, { rateLimited, retryAfterMs });
  }
  if (malformed) {
    throw new GitHubApiError(502, "malformed response from GitHub", parsed);
  }

  return parsed as T;
}

/**
 * Reads a response body as UTF-8 text, refusing (and cancelling) bodies larger than `maxBytes`.
 */
async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new GitHubApiError(502, "GitHub response exceeded the size limit");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** `GET /app` with the App JWT: the account that owns the App, or null if GitHub names none. */
export async function getAppOwner(
  apiBase: string,
  appId: string,
  privateKeyPem: string,
): Promise<{ login: string; isOrganization: boolean } | null> {
  const jwt = await createGitHubAppJwt(appId, privateKeyPem);
  const data = await githubFetch<{ owner?: { login?: string; type?: string } }>(`${apiBase}/app`, { token: jwt });
  return data.owner?.login ? { login: data.owner.login, isOrganization: data.owner.type === "Organization" } : null;
}

/**
 * The App's installation on its owner's account, asked for directly with the App JWT (`GET /orgs/{org}/installation`,
 * or `/users/{user}/installation`): an account holds at most one, and the paged list of every installation can be cut
 * short for a public App. Null when the owner has not installed it (GitHub answers 404).
 */
export async function getOwnerInstallation(
  apiBase: string,
  appId: string,
  privateKeyPem: string,
  owner: { login: string; isOrganization: boolean },
): Promise<{ id: number; suspended: boolean } | null> {
  const jwt = await createGitHubAppJwt(appId, privateKeyPem);
  try {
    const item = await githubFetch<{ id: number; suspended_at?: string | null }>(
      `${apiBase}/${owner.isOrganization ? "orgs" : "users"}/${encodeURIComponent(owner.login)}/installation`,
      { token: jwt },
    );
    return { id: item.id, suspended: Boolean(item.suspended_at) };
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) return null;
    throw err;
  }
}

const INSTALLATIONS_PAGE_SIZE = 100;
const MAX_INSTALLATION_PAGES = 10;

/**
 * `GET /app/installations` with the App JWT: every account the App is installed on, suspended ones flagged.
 * `truncated` is true when the page cap (or a lower `maxPages`) stopped the read, so the list may be missing accounts. Only for reporting
 * the other accounts: the owner's installation is read with `getOwnerInstallation`, which no cap cuts short.
 * Each page read adds one to `calls.made`, also one that throws, so a caller keeps its count of outbound calls.
 */
export async function listAppInstallations(
  apiBase: string,
  appId: string,
  privateKeyPem: string,
  maxPages = MAX_INSTALLATION_PAGES,
  calls: { made: number } = { made: 0 },
): Promise<{ installations: Array<{ id: number; account: string; suspended: boolean }>; truncated: boolean }> {
  const jwt = await createGitHubAppJwt(appId, privateKeyPem);
  const installations: Array<{ id: number; account: string; suspended: boolean }> = [];
  let truncated = true;
  for (let page = 1; page <= Math.min(maxPages, MAX_INSTALLATION_PAGES); page++) {
    calls.made += 1;
    const items = await githubFetch<
      Array<{ id: number; account?: { login?: string } | null; suspended_at?: string | null }>
    >(`${apiBase}/app/installations?per_page=${INSTALLATIONS_PAGE_SIZE}&page=${page}`, { token: jwt });
    for (const item of items) {
      // An enterprise account has no login; foxban cannot match it to the App's owner.
      if (item.account?.login)
        installations.push({ id: item.id, account: item.account.login, suspended: Boolean(item.suspended_at) });
    }
    if (items.length < INSTALLATIONS_PAGE_SIZE) {
      truncated = false;
      break;
    }
  }
  return { installations, truncated };
}

const MAX_REPOSITORY_PAGES = 50;

/**
 * `GET /installation/repositories` with an installation token: every repo the installation can reach. `truncated` is true when the
 * page cap, or a lower `maxPages` (the caller's share of the outbound subrequests), stopped the read. Each page read adds one to `calls.made`.
 */
export async function listInstallationRepositories(
  apiBase: string,
  installationToken: string,
  maxPages = MAX_REPOSITORY_PAGES,
  calls: { made: number } = { made: 0 },
): Promise<{
  repos: Array<{ id: number; fullName: string; private: boolean; updatedAt?: string }>;
  truncated: boolean;
}> {
  const repos: Array<{ id: number; fullName: string; private: boolean; updatedAt?: string }> = [];
  let truncated = true;
  for (let page = 1; page <= Math.min(maxPages, MAX_REPOSITORY_PAGES); page++) {
    calls.made += 1;
    const data = await githubFetch<{
      repositories?: Array<{ id: number; full_name: string; private?: boolean; updated_at?: unknown }>;
    }>(`${apiBase}/installation/repositories?per_page=${INSTALLATIONS_PAGE_SIZE}&page=${page}`, {
      token: installationToken,
    });
    const items = data.repositories ?? [];
    repos.push(
      ...items.map((item) => ({
        id: item.id,
        fullName: item.full_name,
        private: item.private === true,
        ...(typeof item.updated_at === "string" ? { updatedAt: item.updated_at } : {}),
      })),
    );
    if (items.length < INSTALLATIONS_PAGE_SIZE) {
      truncated = false;
      break;
    }
  }
  return { repos, truncated };
}

/**
 * Turns the `code` GitHub sent back after "Create GitHub App" into the App's
 * credentials (`POST /app-manifests/{code}/conversions`, unauthenticated). The
 * result carries secrets: parse it, store it sealed, never log or return it.
 */
export function convertAppManifest(apiBase: string, code: string): Promise<unknown> {
  return githubFetch<unknown>(`${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST" });
}

/**
 * Mints an installation access token for the given installation ID and repository IDs.
 * Never persisted or returned to the client.
 */
export async function createInstallationToken(
  apiBase: string,
  appId: string,
  privateKeyPem: string,
  installationId: number,
  repositoryIds?: number[],
): Promise<string> {
  const jwt = await createGitHubAppJwt(appId, privateKeyPem);
  const url = `${apiBase}/app/installations/${installationId}/access_tokens`;
  const body: Record<string, unknown> = {};
  if (repositoryIds && repositoryIds.length > 0) {
    body.repository_ids = repositoryIds;
  }

  const data = await githubFetch<{ token: string }>(url, {
    method: "POST",
    token: jwt,
    body: Object.keys(body).length > 0 ? body : undefined,
  }).catch((err: unknown) => {
    if (!(err instanceof GitHubApiError)) throw err;
    throw new InstallationTokenError(err.status, err.message, err.data, {
      rateLimited: err.isRateLimited,
      retryAfterMs: err.retryAfterMs,
    });
  });

  return data.token;
}

/**
 * Fetches repository metadata by id (`GET /repositories/{id}`), given an installation token. Read by id, not by a
 * stored name: a token scoped to one repo still reads any public repo, so a stale name may answer for another repo.
 */
export async function getRepository(apiBase: string, token: string, id: number): Promise<GitHubRepositoryRef> {
  const data = await githubFetch<{ default_branch: string; full_name: string; updated_at: string }>(
    `${apiBase}/repositories/${id}`,
    { token },
  );

  return { defaultBranch: data.default_branch, fullName: data.full_name, updatedAt: data.updated_at };
}

/** A branch's tip as GitHub answers it. */
export type GitHubBranchHead = { sha: string; message: string; committedAt: number; url: string };

/**
 * Re-reads one branch (`GET /repos/{owner}/{repo}/branches/{branch}`): its tip commit's
 * sha, message and committer time, in one call. Returns null if the branch is gone (404),
 * or renamed: GitHub answers a renamed branch's old name with a 301 that fetch follows,
 * so the answer names the new branch.
 */
export async function getBranchHead(
  apiBase: string,
  token: string,
  fullName: string,
  branch: string,
): Promise<GitHubBranchHead | null> {
  const url = `${apiBase}/repos/${fullName}/branches/${encodeURIComponent(branch)}`;
  try {
    const data = await githubFetch<{
      name?: string;
      commit: {
        sha: string;
        commit: { message: string; committer?: { date?: string } | null; author?: { date?: string } | null };
      };
      _links: { html: string };
    }>(url, { token });
    if (data.name !== branch) return null;
    const date = data.commit.commit.committer?.date ?? data.commit.commit.author?.date;
    return {
      sha: data.commit.sha,
      message: data.commit.commit.message,
      committedAt: (date && Date.parse(date)) || 0,
      url: data._links.html,
    };
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * One page of `GET /repos/{repo}/pulls` (GitHub has no `since` here): the raw list items. Open PRs come newest-created first,
 * so a big repo reads its newest work; an update cannot change that order, a new PR goes in front (pushing the rest later,
 * so a resumed run only reads some again) and a closed one shifts the rest up a place (covered by resuming one page early).
 * Closed PRs come newest-update first, which the 30-day window needs.
 */
export async function listPullRequestsPage(
  apiBase: string,
  token: string,
  fullName: string,
  state: "open" | "closed",
  page: number,
  perPage: number,
  meter?: { bytes: number },
): Promise<unknown[]> {
  const data = await githubFetch<unknown>(
    `${apiBase}/repos/${fullName}/pulls?state=${state}&${state === "open" ? "sort=created&direction=desc" : "sort=updated&direction=desc"}&per_page=${perPage}&page=${page}`,
    {
      token,
      // 30 PRs with bodies up to 65,536 chars each can pass the 2 MiB default.
      maxBytes: PULL_REQUEST_LIST_MAX_BYTES,
      meter,
    },
  );
  if (!Array.isArray(data)) throw new GitHubApiError(502, "malformed pull request list from GitHub", data);
  return data;
}

/** One page of `GET /repos/{repo}/branches`: just the names (the list carries no commit dates). */
export async function listBranchNamesPage(
  apiBase: string,
  token: string,
  fullName: string,
  page: number,
  perPage: number,
  meter?: { bytes: number },
): Promise<string[]> {
  const data = await githubFetch<unknown>(`${apiBase}/repos/${fullName}/branches?per_page=${perPage}&page=${page}`, {
    token,
    meter,
  });
  if (!Array.isArray(data)) throw new GitHubApiError(502, "malformed branch list from GitHub", data);
  return data.flatMap((item) => (typeof item?.name === "string" ? [item.name] : []));
}

/** Creates a branch at `base`'s commit and returns its tip: the existing branch's own when the name is taken (422). */
export async function createBranchRef(
  apiBase: string,
  token: string,
  owner: string,
  repo: string,
  branch: string,
  base: GitHubBranchHead,
): Promise<GitHubBranchHead> {
  const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`;
  try {
    await githubFetch(url, {
      method: "POST",
      token,
      body: {
        ref: `refs/heads/${branch}`,
        sha: base.sha,
      },
    });

    return { ...base, url: `https://github.com/${owner}/${repo}/tree/${branch}` };
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 422) {
      // Already exists or race condition; re-fetch existing branch
      const existing = await getBranchHead(apiBase, token, `${owner}/${repo}`, branch);
      if (existing) return existing;
    }
    throw err;
  }
}

/** The pull request fields development info stores (github-development.ts), as GitHub's event and its REST answers carry them. */
export const PullRequestFieldsSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().optional(),
  merged_at: z.string().nullish(),
  title: z.string(),
  merged: z.boolean().optional(),
  html_url: z.url({ protocol: /^https?$/ }),
  updated_at: z
    .string()
    .transform((text) => Date.parse(text))
    .pipe(z.number().int().positive()),
});

export type PullRequestFields = z.infer<typeof PullRequestFieldsSchema>;

/**
 * Validates one pull request payload from GitHub. Only fields this feature acts
 * on are trusted, and the canonical URL must be a github.com pull request URL with
 * the payload's number. Its owner/repo are not compared with the request's: after a
 * rename GitHub redirects and answers with the new name.
 */
function parsePullRequestPayload(raw: unknown): PullRequestFields {
  const parsed = PullRequestFieldsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GitHubApiError(502, "malformed pull request response from GitHub", raw);
  }
  const { number } = parsed.data;

  const canonical = parsePullRequestReference(parsed.data.html_url);
  if (!canonical || canonical.owner === null || canonical.repo === null || canonical.number !== number) {
    throw new GitHubApiError(502, "malformed pull request response from GitHub", raw);
  }

  return {
    ...parsed.data,
    html_url: `https://github.com/${canonical.owner}/${canonical.repo}/pull/${canonical.number}`,
  };
}

/**
 * Finds the branch's open pull request (`GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&state=open`).
 * Returns the newest open one or null. Merged and closed PRs are skipped, so a branch whose
 * PR was merged and then got more commits can open a new one. Only an HTTP 200 with an empty array means
 * "no pull request": a 404 or any other payload shape is an upstream failure,
 * not an absence.
 */
export async function getPullRequestForBranch(
  apiBase: string,
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<PullRequestFields | null> {
  const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open&sort=created&direction=desc&per_page=1`;
  const data = await githubFetch<unknown>(url, { token });

  if (!Array.isArray(data)) {
    throw new GitHubApiError(502, "malformed pull request list from GitHub", data);
  }
  if (data.length === 0) {
    return null;
  }

  return parsePullRequestPayload(data[0]);
}

/**
 * GitHub reports a merged pull request as `closed`, so `merged`/`merged_at` decide the
 * state before `state` does; an open draft is `draft`. One mapping for webhooks,
 * creation, discovery and by-number reads.
 */
export function pullRequestState(pr: {
  state: "open" | "closed";
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
}): DevelopmentPullRequest["state"] {
  if (pr.merged === true || pr.merged_at) return "merged";
  if (pr.state === "closed") return "closed";
  return pr.draft === true ? "draft" : "open";
}

/** A parsed pull request reference: bare numbers have no owner/repository of their own. */
interface PullRequestReference {
  number: number;
  owner: string | null;
  repo: string | null;
}

/**
 * A GitHub user or organization name, 1–39 characters. Wider than GitHub's rule for new names: a company-managed account
 * has an underscore (`mona_acme`), and some old names end in a hyphen or hold two in a row.
 */
export const GITHUB_LOGIN_RE = /^[a-zA-Z\d][a-zA-Z\d_-]{0,38}$/;
/** GitHub repository: alphanumeric, hyphens, underscores and dots, 1–100 characters. */
const GITHUB_REPO_PATTERN = /^[a-zA-Z0-9_.-]{1,100}$/;

/**
 * Parses `#123`, `123`, or a github.com pull request URL. A URL never supplies
 * its number to another repository — the caller matches owner/repository against
 * the board's connected metadata and refuses a foreign URL. Query and fragment
 * are ignored; credentials, ports, other hosts/schemes, extra path segments and
 * nonpositive or unsafe numbers are rejected.
 */
export function parsePullRequestReference(input: string): PullRequestReference | null {
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;

  const digits = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (/^\d+$/.test(digits)) {
    const number = Number(digits);
    return Number.isSafeInteger(number) && number > 0 ? { number, owner: null, repo: null } : null;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname.toLowerCase() !== "github.com") return null;
  if (url.port !== "" || url.username !== "" || url.password !== "") return null;

  const segments = url.pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return "";
      }
    });
  if (segments.length !== 4) return null;
  const [owner, repo, kind, numberText] = segments;
  if (kind !== "pull") return null;
  if (!GITHUB_LOGIN_RE.test(owner) || !GITHUB_REPO_PATTERN.test(repo)) return null;
  if (repo === "." || repo === "..") return null;
  if (!/^\d+$/.test(numberText)) return null;
  const number = Number(numberText);
  if (!Number.isSafeInteger(number) || number <= 0) return null;

  return { number, owner, repo };
}

/**
 * The raw `GET /repos/{owner}/{repo}/pulls/{number}` body, for a caller that validates
 * the fields it needs itself (a manual link stores the title and `updated_at`). A 404 is
 * thrown, never turned into absence.
 */
export async function getPullRequestPayload(
  apiBase: string,
  token: string,
  owner: string,
  repo: string,
  number: number,
): Promise<unknown> {
  return githubFetch<unknown>(
    `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`,
    { token },
  );
}

/**
 * Creates a pull request against the default branch.
 */
export async function createPullRequest(
  apiBase: string,
  token: string,
  owner: string,
  repo: string,
  title: string,
  head: string,
  base: string,
  body: string,
): Promise<PullRequestFields> {
  const url = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
  const data = await githubFetch<unknown>(url, {
    method: "POST",
    token,
    body: {
      title,
      head,
      base,
      body,
      draft: false,
    },
  });

  return parsePullRequestPayload(data);
}
