import type { GitHubProblem } from "@nibloft/shared/github";
import { GITHUB_API } from "./config.js";
import { shownTitle } from "./link-providers.js";
import { outboundRequest, type OutboundResponse } from "./net.js";

/**
 * Questions to GitHub's API with somebody's token, for github.ts. Only GET, only the one API of the server's configuration, also
 * after a redirection, and never with the token in an error. What comes back is the text of strangers: it is cut and cleaned here.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** More than GitHub's own limit of an hour: what it asks for beyond that isn't waited for at once. */
const LONGEST_WAIT = 24 * 60 * MINUTE;
const ANSWER_WITHIN = 20 * SECOND;
/** Pull requests in one answer. Each can have a description of 65,536 characters. */
export const PAGE_SIZE = 50;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_TITLE = 300;
/** Of GitHub's 65,536 characters. Enough for the words and keys in one, and not so much that a flooded repository fills the disk. */
const MAX_DESCRIPTION = 20_000;
const MAX_BRANCH = 255;

/** GitHub didn't answer the question. Its text is fixed: it holds nothing of the request or the answer. */
export class GitHubRefusal extends Error {
  constructor(
    readonly problem: GitHubProblem,
    /** With "wait": for how long. */
    readonly wait = 0,
  ) {
    super(`GitHub: ${problem}`);
  }
}

export interface GitHubAnswer {
  /** Null: not modified since the ETag. */
  body: unknown;
  etag: string | null;
  /** It was asked at another address than the one given: the repository or the issue isn't there any more. */
  moved: boolean;
  /** When the token ends. Undefined: GitHub doesn't say. */
  expiresAt?: Date;
  /** Requests that are left in this hour, and how long that lasts. */
  left: number;
  freshIn: number;
  /** What a classic token may do. Fine-grained tokens have none: GitHub has no way to ask what they may. */
  scopes: string;
}

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** "2027-03-01 10:00:00 UTC", or with "+0200" at its end. */
function endOfToken(text: string | undefined): Date | undefined {
  const [, day, time, zone] = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (UTC|[+-]\d{4})$/.exec(text ?? "") ?? [];
  if (!zone) return undefined;
  const date = new Date(`${day}T${time}${zone === "UTC" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3)}`}`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const json = (body: Buffer): unknown => {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
};

function refusalOf({ status, headers, body }: OutboundResponse, left: number, freshIn: number): GitHubRefusal {
  if (status === 401) return new GitHubRefusal("token");
  if (status === 403 || status === 429) {
    const after = Number(one(headers["retry-after"]));
    const message = (json(body) as { message?: unknown } | undefined)?.message;
    // The limit by the hour, the one by the minute, and the one after many wrong tokens.
    const limited = status === 429 || after > 0 || left === 0 || (typeof message === "string" && /rate limit|abuse|login attempts/i.test(message));
    if (limited) return new GitHubRefusal("wait", Math.min(LONGEST_WAIT, Math.max(MINUTE, after > 0 ? after * SECOND : left === 0 ? freshIn : 0)));
    return new GitHubRefusal("rights");
  }
  return new GitHubRefusal(status === 404 || status === 410 ? "gone" : "unreachable");
}

/** `path` begins with "/": whoever builds it writes out what is in it with `encodeURIComponent`. */
export async function askGitHub(
  api: string,
  token: string,
  path: string,
  { etag, signal }: { etag?: string | null; signal?: AbortSignal } = {},
): Promise<GitHubAnswer> {
  const asked = new URL(`${api}${path}`);
  let res: OutboundResponse;
  try {
    res = await outboundRequest(asked, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "Nibloft",
        ...(etag && { "if-none-match": etag }),
      },
      timeoutMs: ANSWER_WITHIN,
      maxBytes: MAX_BYTES,
      // The token goes nowhere else, wherever an answer points to.
      maxRedirects: 3,
      allowUrl: (url) => url.href.startsWith(`${api}/`),
      // The server of a test is on this machine.
      allowPrivate: api !== GITHUB_API,
      signal,
    });
  } catch {
    signal?.throwIfAborted();
    throw new GitHubRefusal("unreachable");
  }
  const { headers, status } = res;
  const number = (value: string | undefined) => (value && /^\d{1,12}$/.test(value) ? Number(value) : null);
  const left = number(one(headers["x-ratelimit-remaining"])) ?? Infinity;
  const reset = number(one(headers["x-ratelimit-reset"]));
  const freshIn = reset === null ? MINUTE : Math.min(60 * MINUTE, Math.max(MINUTE, reset * SECOND - Date.now()));
  const body = status === 200 && res.body.length < MAX_BYTES ? json(res.body) : undefined;
  if (status !== 304 && body === undefined) throw refusalOf(res, left, freshIn);
  return {
    body: status === 304 ? null : body,
    etag: one(headers.etag)?.slice(0, 300) ?? null,
    moved: res.url.href !== asked.href,
    expiresAt: endOfToken(one(headers["github-authentication-token-expiration"])),
    left,
    freshIn,
    scopes: one(headers["x-oauth-scopes"])?.trim() ?? "",
  };
}

// --- What is taken from an answer ---

type Raw = Record<string, unknown>;
const object = (value: unknown): Raw => (typeof value === "object" && value !== null ? (value as Raw) : {});
const count = (value: unknown): number | null => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : null);
const line = (value: unknown, max: number): string | null => (typeof value === "string" ? shownTitle(value.slice(0, max)) : null);
const time = (value: unknown): Date | null => {
  const date = typeof value === "string" && value.length < 40 ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
};

export interface GitHubRepository {
  id: number;
  name: string;
  private: boolean;
  defaultBranch: string;
}

export function repositoryOf(body: unknown): GitHubRepository | null {
  const { id, full_name, default_branch, private: closed } = object(body);
  const name = typeof full_name === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(full_name) ? full_name : null;
  const number = count(id);
  // Whatever isn't said to be public counts as private.
  return number && name ? { id: number, name, private: closed !== false, defaultBranch: line(default_branch, MAX_BRANCH) ?? "main" } : null;
}

/** A pull request or an issue, as `github_items` has it. */
export interface GitHubItem {
  number: number;
  kind: "pull" | "issue";
  title: string;
  description: string;
  open: boolean;
  reason: string | null;
  draft: boolean;
  branch: string | null;
  base: string | null;
  fork: boolean;
  createdAt: Date | null;
  updatedAt: Date;
  closedAt: Date | null;
  mergedAt: Date | null;
}

/** The name a link provider has for one: it stays when the repository is renamed. */
export const referenceOf = (repositoryId: number, number: number) => `${repositoryId}#${number}`;
export const repositoryIn = (reference: string) => Number(reference.split("#")[0]);
export const numberIn = (reference: string) => Number(reference.split("#")[1]);

/** As people are told it: a key of the provider's `states` (github.ts). */
export function stateOf({ kind, open, draft, mergedAt, reason }: Pick<GitHubItem, "kind" | "open" | "draft" | "mergedAt" | "reason">) {
  if (kind === "issue") return open ? "open" : reason === "not_planned" || reason === "duplicate" ? "not_planned" : "done";
  return mergedAt ? "merged" : !open ? "closed" : draft ? "draft" : "open";
}

/**
 * Null: it isn't one, or nothing that can be used. `repositoryId` is that of the repository it is in, and `intoDefault` whether it goes into the
 * default branch there, where the answer says so.
 */
export function itemOf(body: unknown, kind: GitHubItem["kind"]): (GitHubItem & { repositoryId: number | null; intoDefault: boolean | null }) | null {
  const raw = object(body);
  const number = count(raw.number);
  const updatedAt = time(raw.updated_at);
  if (!number || !updatedAt || (raw.state !== "open" && raw.state !== "closed")) return null;
  const [head, base] = [object(raw.head), object(raw.base)];
  const repositoryId = count(object(base.repo).id);
  const pull = kind === "pull";
  const into = pull ? line(base.ref, MAX_BRANCH) : null;
  const main = line(object(base.repo).default_branch, MAX_BRANCH);
  return {
    number,
    kind,
    title: line(raw.title, MAX_TITLE) ?? "",
    // Kept for what reads keys in it. Line breaks count there; other control characters don't.
    description: typeof raw.body === "string" ? raw.body.slice(0, MAX_DESCRIPTION).replace(/[^\P{Cc}\n\t]/gu, "") : "",
    open: raw.state === "open",
    reason: typeof raw.state_reason === "string" && /^\w{1,40}$/.test(raw.state_reason) ? raw.state_reason : null,
    draft: pull && raw.draft === true,
    branch: pull ? line(head.ref, MAX_BRANCH) : null,
    base: into,
    fork: pull && count(object(head.repo).id) !== repositoryId,
    createdAt: time(raw.created_at),
    updatedAt,
    closedAt: time(raw.closed_at),
    mergedAt: pull ? time(raw.merged_at) : null,
    repositoryId,
    intoDefault: into && main ? into === main : null,
  };
}

/** GitHub counts pull requests among the issues. */
export const isPullRequest = (body: unknown) => object(body).pull_request !== undefined;
