import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Answers like GitHub's API, as its documentation describes it, for as much of it as Nibloft asks. Repositories and people are made up.
 * Nothing here was recorded from GitHub, and no test asks GitHub itself.
 */

export interface FakeItem {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason?: string | null;
  updated_at: string;
  created_at: string;
  closed_at: string | null;
  /** Pull requests only. */
  pull?: { draft: boolean; merged_at: string | null; branch: string; base: string; from?: number | null };
}
export interface FakeRepository {
  id: number;
  name: string;
  private: boolean;
  items: FakeItem[];
  /** Names it had: they lead to the one it has now. */
  formerly: string[];
}
export interface FakeToken {
  repositories: number[];
  pulls: boolean;
  issues: boolean;
  /** As GitHub writes it. Left out: nothing is said. */
  ends?: string;
  /** Expired or revoked. */
  over?: boolean;
  /** Of a classic token. */
  scopes?: string;
}

export const TOKEN = `github_pat_${"madeup0000".repeat(4)}`;

export async function startFakeGitHub(port = 0) {
  const repositories: FakeRepository[] = [];
  const tokens = new Map<string, FakeToken>();
  const asked: { path: string; status: number; token: string; etag?: string }[] = [];
  const fake = {
    url: "",
    repositories,
    tokens,
    asked,
    /** Every method that wasn't GET. Has to stay empty. */
    writes: [] as string[],
    /** Requests that are left in the hour. Those answered "not modified" aren't counted. */
    left: 5000,
    resetAt: () => Math.floor(Date.now() / 1000) + 1800,
    /** Before an answer: another one (status, headers, body), or wait for something. */
    before: undefined as ((path: string, n: number) => Promise<Answer | void> | Answer | void) | undefined,
    /** Takes what was asked so far, without the query's usual parts. */
    take: () => asked.splice(0).map(({ path, status }) => `${status} ${path.replace(/&?per_page=50/, "")}`),
    repository(name: string, more: Partial<FakeRepository> = {}) {
      const made: FakeRepository = { id: 100 + repositories.length, name, private: true, items: [], formerly: [], ...more };
      repositories.push(made);
      return made;
    },
    pull(to: FakeRepository, number: number, more: Partial<Omit<FakeItem, "pull">> & { pull?: Partial<FakeItem["pull"]> } = {}) {
      const { pull, ...rest } = more;
      const at = rest.updated_at ?? new Date(Date.now()).toISOString().replace(/\.\d+Z$/, "Z");
      const made: FakeItem = {
        ...{ number, title: `Pull request ${number}`, body: `About ${number}`, state: "open", updated_at: at, created_at: at, closed_at: null, ...rest },
        pull: { draft: false, merged_at: null, branch: `branch-${number}`, base: "main", ...pull },
      };
      to.items.push(made);
      return made;
    },
    issue(to: FakeRepository, number: number, more: Partial<FakeItem> = {}) {
      const at = more.updated_at ?? new Date(Date.now()).toISOString().replace(/\.\d+Z$/, "Z");
      const made: FakeItem = { number, title: `Issue ${number}`, body: null, state: "open", updated_at: at, created_at: at, closed_at: null, ...more };
      to.items.push(made);
      return made;
    },
    /** Something happened to it: now, or at this moment. */
    change(item: FakeItem, more: Partial<FakeItem>, at = new Date(Date.now())) {
      Object.assign(item, more, { updated_at: at.toISOString().replace(/\.\d+Z$/, "Z") });
      return item;
    },
    merge(item: FakeItem, at = new Date(Date.now())) {
      const when = at.toISOString().replace(/\.\d+Z$/, "Z");
      item.pull!.merged_at = when;
      return fake.change(item, { state: "closed", closed_at: when }, at);
    },
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };

  const shown = (repository: FakeRepository) => ({
    id: repository.id,
    full_name: repository.name,
    private: repository.private,
    default_branch: "main",
    // The person's own rights, whatever the token's are.
    permissions: { admin: true, push: true, pull: true },
  });
  const pullOf = (repository: FakeRepository, item: FakeItem, whole = false) => {
    const { draft, merged_at, branch, base, from = repository.id } = item.pull!;
    const { pull: _, state_reason: __, ...rest } = item;
    const head = from === repository.id ? shown(repository) : from === null ? null : { id: from, full_name: "someone/fork" };
    return {
      ...rest,
      draft,
      merged_at,
      head: { ref: branch, repo: head },
      base: { ref: base, repo: shown(repository) },
      ...(whole && { merged: !!merged_at }),
    };
  };
  const issueOf = (item: FakeItem) => {
    const { pull, ...rest } = item;
    return { ...rest, ...(pull && { pull_request: { merged_at: pull.merged_at } }) };
  };

  const answer = (path: string, secret: string): Answer => {
    const url = new URL(path, fake.url);
    const token = tokens.get(secret);
    if (!token || token.over) return { status: 401, body: { message: "Bad credentials" } };
    const headers: Record<string, string> = {
      ...(token.ends && { "github-authentication-token-expiration": token.ends }),
      ...(token.scopes !== undefined && { "x-oauth-scopes": token.scopes }),
    };
    const missing = { status: 404, headers, body: { message: "Not Found" } };
    const [, byId, owner, name, rest = ""] = /^\/(?:repositories\/(\d+)|repos\/([^/]+)\/([^/]+))((?:\/.*)?)$/.exec(url.pathname) ?? [];
    const wanted = `${owner}/${name}`.toLowerCase();
    const found = byId
      ? repositories.find(({ id }) => id === Number(byId))
      : (repositories.find((one) => one.name.toLowerCase() === wanted) ?? repositories.find(({ formerly }) => formerly.includes(wanted)));
    if (!found || (found.private && !token.repositories.includes(found.id))) return missing;
    if (!byId && found.name.toLowerCase() !== wanted)
      return {
        status: 301,
        headers: { ...headers, location: `${fake.url}/repositories/${found.id}${rest}${url.search}` },
        body: { message: "Moved Permanently" },
      };
    const ok = (body: unknown) => ({ status: 200, headers, body });
    const refused = { status: 403, headers, body: { message: "Resource not accessible by personal access token" } };
    if (!rest) return ok(shown(found));
    const [, what, number] = /^\/(pulls|issues)(?:\/(\d+))?$/.exec(rest) ?? [];
    if (!what) return missing;
    if (what === "pulls" ? !token.pulls : !token.issues) return refused;
    if (number) {
      const item = found.items.find((one) => one.number === Number(number));
      if (!item || (what === "pulls" && !item.pull)) return missing;
      return ok(what === "pulls" ? pullOf(found, item, true) : issueOf(item));
    }
    const query = (key: string, usual: string) => url.searchParams.get(key) ?? usual;
    const [state, sort, direction] = [query("state", "open"), query("sort", "created"), query("direction", "desc")];
    const by = sort === "updated" ? "updated_at" : "created_at";
    const all = found.items
      .filter((item) => item.pull && (state === "all" || item.state === state))
      .sort((a, b) => (a[by] < b[by] ? -1 : a[by] > b[by] ? 1 : a.number - b.number));
    if (direction === "desc") all.reverse();
    const [size, page] = [Number(query("per_page", "30")), Number(query("page", "1"))];
    return ok(all.slice((page - 1) * size, page * size).map((item) => pullOf(found, item)));
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const path = req.url!;
      const secret = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
      if (req.method !== "GET") fake.writes.push(`${req.method} ${path}`);
      if (!req.headers["user-agent"]) return void res.writeHead(403).end();
      const entry = { path, status: 0, token: secret, etag: req.headers["if-none-match"] };
      asked.push(entry);
      let given = (await fake.before?.(path, asked.length)) || answer(path, secret);
      const body = JSON.stringify(given.body ?? "");
      const etag = `W/"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
      if (given.status === 200) {
        if (req.headers["if-none-match"] === etag) given = { ...given, status: 304 };
        else if (fake.left <= 0) given = { status: 403, body: { message: "API rate limit exceeded for user ID 1." } };
        else fake.left--;
      }
      entry.status = given.status;
      res.writeHead(given.status, {
        "content-type": "application/json; charset=utf-8",
        "x-ratelimit-remaining": String(Math.max(0, fake.left)),
        "x-ratelimit-reset": String(fake.resetAt()),
        ...(given.status === 200 || given.status === 304 ? { etag } : {}),
        ...given.headers,
      });
      res.end(given.status === 304 ? undefined : (given.raw ?? JSON.stringify(given.body ?? {})));
    })();
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}

interface Answer {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Sent as it is. */
  raw?: string;
}
export type FakeGitHub = Awaited<ReturnType<typeof startFakeGitHub>>;
