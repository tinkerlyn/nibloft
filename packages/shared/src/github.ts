import { z } from "zod";
import type { MessageKey } from "./i18n/index.js";
import type { SelectOption } from "./databases.js";
import type { WebLinkTone } from "./web-links.js";

/**
 * GitHub repositories that are connected with a space (feature "Product management"). On the server: apps/server/src/github.ts. The
 * token that somebody enters goes one way only: no answer, no log line and no error holds it.
 */

/** The name of its link provider, stored with each web link. */
export const GITHUB = "github";

/** Connections of one space. */
export const GITHUB_CONNECTIONS_MAX = 30;

/**
 * Why a repository isn't read at the moment. The first five need somebody: GitHub refuses the token (expired or revoked), the token
 * may not read pull requests, the repository isn't there for the token, there is none any more, because whoever entered it is gone or took
 * it back, or the server can't read it, as it has another secret than then.
 * The others pass by themselves: GitHub doesn't answer, or asked to wait.
 */
export const GITHUB_PROBLEMS = ["token", "rights", "gone", "no_token", "secret", "unreachable", "wait"] as const;
export type GitHubProblem = (typeof GITHUB_PROBLEMS)[number];
export const needsSomebody = (problem: GitHubProblem | null) => problem !== null && problem !== "unreachable" && problem !== "wait";

/** What happens to the items of a project when something happens to a pull request that names them. Each is an option of their status, or nothing. */
export interface GitHubRule {
  opened: string | null;
  merged: string | null;
}
/** A project whose keys are recognised in the pull requests of a repository. */
export interface GitHubProject extends GitHubRule {
  id: string;
  title: string;
  /** What its items have before their number. Null: it has none, so nothing can name them. */
  key: string | null;
}
/** Of one repository. */
export const GITHUB_PROJECTS_MAX = 50;

/** A project that can be connected with a repository: for the owners of the space, those they can read. */
export interface GitHubProjectChoice extends Pick<GitHubProject, "id" | "title" | "key"> {
  /** What its items can be set to. Without a column for their status there is none. */
  statuses: Pick<SelectOption, "id" | "name" | "color" | "group">[];
}

const option = z.string().min(1).max(64).nullable();
export const gitHubRuleInput = z.strictObject({ opened: option, merged: option }) satisfies z.ZodType<GitHubRule>;

/** What members of the space are told. */
export interface GitHubConnection {
  id: string;
  /** "acme/website", as GitHub writes it now. */
  repository: string;
  /** For the owners of the space only. */
  details?: {
    private: boolean;
    /** False: links show number and state only. */
    titles: boolean;
    /** Whose token it is. Null: there is none any more. */
    token: {
      owner: string;
      /** Of who asks: only they can show titles that are hidden. */ isOwn: boolean;
      /** Null: GitHub didn't say. */ expiresAt: string | null;
    } | null;
    /** When GitHub was last asked, and when it last answered. Null: not yet. */
    askedAt: string | null;
    answeredAt: string | null;
    problem: GitHubProblem | null;
    /** With a problem: when it is tried again. Null: with the next round. */
    nextAt: string | null;
    /** Those that the owner who asks can read. */
    projects: GitHubProject[];
  };
}

/** A token that somebody entered, in their own account. Never the token itself. */
export interface GitHubOwnToken {
  connectionId: string;
  repository: string;
  space: string;
}

/** Days before the end of a token in which that is pointed out. */
export const GITHUB_TOKEN_WARNING_DAYS = 14;

/**
 * The repository that somebody means with its name or an address on github.com: `owner/name`. Null for anything else. What is
 * asked is always GitHub's own API: no host comes from here.
 */
export function gitHubRepository(text: string): string | null {
  const [, host, path = ""] = /^((?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)?([^?#\s]+)(?:[?#]\S*)?$/i.exec(text.trim()) ?? [];
  const [owner = "", name = "", ...more] = path.replace(/\/+$/, "").split("/");
  // An address can lead further into it, such as to one of its pull requests.
  if (!host && more.length) return null;
  const bare = name.replace(/\.git$/i, "");
  return /^[a-z0-9][a-z0-9_-]{0,99}$/i.test(owner) && /^[a-z0-9._-]{1,100}$/i.test(bare) && !/^\.+$/.test(bare) ? `${owner}/${bare}` : null;
}

const token = z.string().trim().min(1).max(500);
export const connectGitHubInput = z.strictObject({
  /** Its name or its address on github.com. */
  repository: z.string().min(1).max(500),
  token,
  /** False: show number and state only. */
  titles: z.boolean(),
});
/** Another token, or whether titles show. */
export const changeGitHubInput = z
  .strictObject({ token: token.optional(), titles: z.boolean().optional() })
  .refine((input) => input.token !== undefined || input.titles !== undefined);

/** GitHub's own page for a new token, filled in with what Nibloft needs and no more. */
export function newGitHubTokenUrl(repository: string | null): string {
  const url = new URL("https://github.com/settings/personal-access-tokens/new");
  url.searchParams.set("name", "Nibloft");
  if (repository) url.searchParams.set("target_name", repository.split("/")[0]!);
  url.searchParams.set("pull_requests", "read");
  return url.href;
}

// --- Pull requests of an item ------------------------------------------------------------------------

export const PULL_STATES = ["open", "draft", "merged", "closed"] as const;
/** One that is linked with an item. */
export interface PullOfItem {
  number: number;
  state: (typeof PULL_STATES)[number];
}
/** Those of the items of a database that have some, by the item's id. */
export interface PullsOfItems {
  pulls: Record<string, PullOfItem[]>;
}
/** One that can be linked with an item. */
export interface PullChoice extends PullOfItem {
  repository: string;
  url: string;
  /** Null where a repository shows number and state only. */
  title: string | null;
}

export const PULL_TONES = { open: "green", draft: "gray", merged: "purple", closed: "red" } as const satisfies Record<PullOfItem["state"], WebLinkTone>;

/**
 * What an item's pull requests come to in a few words: "#41 · open" for one, "1 of 2 merged" or "2 PRs · merged" for several. Those that were closed
 * without a merge count only while there is no other.
 */
export function pullsInShort(
  all: readonly PullOfItem[],
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): { text: string; tone: WebLinkTone } | null {
  const left = all.filter(({ state }) => state !== "closed");
  const pulls = left.length ? left : all;
  const [first] = pulls;
  if (!first) return null;
  if (pulls.length === 1) return { text: `#${first.number} · ${t(`github.state.${first.state}`)}`, tone: PULL_TONES[first.state] };
  const merged = pulls.filter(({ state }) => state === "merged").length;
  if (merged && merged < pulls.length) return { text: t("github.pulls.merged", { merged, count: pulls.length }), tone: "green" };
  const state = merged || !left.length ? first.state : pulls.some((one) => one.state === "open") ? "open" : "draft";
  return { text: `${t("github.pulls.count", { count: pulls.length })} · ${t(`github.state.${state}`)}`, tone: PULL_TONES[state] };
}
