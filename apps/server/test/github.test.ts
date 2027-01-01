import fs from "node:fs";
import path from "node:path";
import { gitHubRepository, newGitHubTokenUrl } from "@nibloft/shared/github";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { externalLinks, githubConnections, githubItems, githubTokens } from "../src/db/schema.js";
import { gitHubOf } from "../src/github.js";
import { TOKEN } from "./github-fake.js";
import {
  MINUTE,
  HOUR,
  FEATURE,
  OTHER_TOKEN,
  app,
  fake,
  website,
  anna,
  ada,
  vera,
  gus,
  bob,
  space,
  items,
  dir,
  db,
  ok,
  refused,
  row,
  add,
  links,
  shown,
  pull,
  post,
  listed,
  turn,
  settle,
  stored,
  after,
  connect,
  details,
  tab,
  useGitHubSpace,
} from "./github-fixture.js";

/** Connecting GitHub repositories with a space (github.ts), what shows on links, and who may do and see what. */

useGitHubSpace();

describe("connecting", () => {
  it("a link shows what the pull request is, and its new state in the open page after the next round", async () => {
    const one = fake.pull(website, 41, { title: "Fix the login" });
    const page = await row();
    await add(page, pull(41));
    expect(await shown(page)).toEqual([[null, null]]);
    const id = await connect();
    // The link that was there before, too.
    expect(await shown(page)).toEqual([["Fix the login", "PR #41 · open"]]);
    expect((await links(page))[0]!.state).toMatchObject({ provider: "github", kind: "pull", state: "open", tone: "green" });
    const told = await tab();
    vi.setSystemTime(Date.now() + MINUTE);
    fake.merge(one);
    await after(2 * MINUTE);
    expect(told()).toEqual([page]);
    expect(await shown(page)).toEqual([["Fix the login", "PR #41 · merged"]]);
    expect(await details(id)).toEqual({
      ...{ private: true, titles: true, problem: null, nextAt: null, projects: [] },
      token: { owner: "Boris", isOwn: true, expiresAt: "2027-04-01T10:00:00.000Z" },
      askedAt: new Date().toISOString(),
      answeredAt: new Date().toISOString(),
    });
  });

  it("each state has its words, in every spelling of the address", async () => {
    await connect();
    fake.pull(website, 1, { pull: { draft: true } });
    fake.pull(website, 2, { state: "closed" });
    fake.issue(website, 3);
    fake.issue(website, 4, { state: "closed", state_reason: "completed" });
    fake.issue(website, 5, { state: "closed", state_reason: "not_planned" });
    fake.pull(website, 6);
    const page = await row();
    for (const url of [
      "https://github.com/ACME/Website/pull/1/files?w=1#diff",
      "https://www.github.com/acme/website/pull/2",
      "http://github.com/acme/website/issues/3",
      "https://github.com/acme/website/issues/4#issuecomment-1",
      // GitHub leads from the address of one to that of the other.
      "https://github.com/acme/website/pull/5",
      "https://github.com/acme/website/issues/6",
      "https://github.com/acme/website/pull/77",
    ])
      await add(page, url);
    await settle();
    expect(await shown(page)).toEqual([
      ["Pull request 1", "PR #1 · draft"],
      ["Pull request 2", "PR #2 · closed"],
      ["Issue 3", "Issue #3 · open"],
      ["Issue 4", "Issue #4 · closed"],
      ["Issue 5", "Issue #5 · not planned"],
      ["Pull request 6", "PR #6 · open"],
      [null, "PR #77 · not accessible"],
    ]);
  });

  it("a token without the right to read issues says so at such a link, and reads the rest", async () => {
    fake.tokens.get(TOKEN)!.issues = false;
    fake.pull(website, 1);
    fake.issue(website, 2);
    const id = await connect();
    const page = await row();
    for (const url of [pull(1), "https://github.com/acme/website/issues/2"]) await add(page, url);
    await settle();
    expect(await shown(page)).toEqual([
      ["Pull request 1", "PR #1 · open"],
      [null, "Issue #2 · not accessible"],
    ]);
    expect((await details(id)).problem).toBeNull();
  });

  it("links to anything else stay plain", async () => {
    await connect();
    const page = await row();
    const plain = vi.spyOn(app.linkProviders, "recognise");
    for (const url of [
      "https://github.com/acme/other/pull/1",
      "https://github.com/acme/website",
      "https://github.com/acme/website/pull/0",
      "https://github.com.example.com/acme/website/pull/1",
    ])
      await add(page, url);
    expect(plain.mock.results.map(({ value }) => value)).toEqual([null, null, null, null]);
  });

  it("says what is wrong with a name or a token, and stores nothing", async () => {
    const tries: [object, number, string][] = [
      [{ repository: "https://evil.example/acme/website" }, 400, "github_repository"],
      [{ repository: "acme/.." }, 400, "github_repository"],
      [{ repository: "acme/nothing" }, 400, "github_not_found"],
      [{ token: "ghp_not-a-token" }, 400, "github_token_kind"],
      [{ token: OTHER_TOKEN }, 400, "github_token_token"],
    ];
    for (const [more, status, code] of tries) expect(refused(await post(more)), JSON.stringify(more)).toEqual([status, code]);
    // Only the last two were asked about, and only of GitHub's API.
    expect(fake.take()).toEqual(["404 /repos/acme/nothing", "401 /repos/acme/website"]);
    fake.tokens.get(TOKEN)!.scopes = "repo";
    expect(refused(await post())).toEqual([400, "github_token_kind"]);
    Object.assign(fake.tokens.get(TOKEN)!, { scopes: undefined, pulls: false });
    expect(refused(await post())).toEqual([400, "github_token_rights"]);
    fake.before = () => ({ status: 502, raw: "<html>" });
    expect(refused(await post())).toEqual([502, "github_unreachable"]);
    fake.before = undefined;
    expect(await listed()).toEqual([]);
    expect(db.select().from(githubTokens).all()).toEqual([]);
  });

  it("a person can have ten tokens checked in a minute", async () => {
    for (let i = 0; i < 10; i++) expect((await post({ token: OTHER_TOKEN })).statusCode).toBe(400);
    expect((await post()).statusCode).toBe(429);
    vi.setSystemTime(Date.now() + MINUTE);
    await connect();
  });

  it("a repository is connected once", async () => {
    await connect();
    expect(refused(await post({ repository: "https://github.com/acme/website/pull/3" }))).toEqual([409, "github_connected"]);
  });
});

it("takes a repository by its name or its address on github.com, and nothing else", () => {
  for (const text of [
    "acme/website",
    " https://github.com/acme/website/ ",
    "github.com/acme/website.git",
    "git@github.com:acme/website.git",
    "https://www.github.com/acme/website/pull/4?a=b#c",
  ])
    expect(gitHubRepository(text), text).toBe("acme/website");
  for (const text of [
    "",
    "acme",
    "acme/",
    "acme/..",
    "acme/website/pull/4",
    "http://127.0.0.1/acme/website",
    "https://github.com@evil.example/a/b",
    "https://api.github.com/a/b",
    "a b/c",
    "-a/b",
  ])
    expect(gitHubRepository(text), text).toBeNull();
  const url = new URL(newGitHubTokenUrl("acme/website"));
  expect([url.host, Object.fromEntries(url.searchParams)]).toEqual(["github.com", { name: "Nibloft", target_name: "acme", pull_requests: "read" }]);
});

describe("disconnecting", () => {
  /** All there is on the disk of the database, with its log of writes. */
  const onDisk = () =>
    fs
      .readdirSync(dir)
      .map((file) => fs.readFileSync(path.join(dir, file), "latin1"))
      .join("");

  it("leaves no secret and only plain links, and another token leaves nothing of the one before", async () => {
    fake.pull(website, 1, { title: "Very private" });
    const id = await connect();
    const page = await row();
    await add(page, pull(1));
    const link = await add(page, "https://github.com/acme/website/pull/1000");
    ok(await anna.patch(`/api/pages/${page}/web-links/${link.id}`, { title: "My name" }));
    await settle();
    const first = db.select().from(githubTokens).get()!.token;
    expect(onDisk()).toContain(first.slice(0, 40));
    fake.tokens.set(`${TOKEN}2`, { repositories: [website.id], pulls: true, issues: true });
    ok(await anna.patch(`${FEATURE}/github/${id}`, { token: `${TOKEN}2` }));
    await settle();
    const second = db.select().from(githubTokens).get()!.token;
    expect(onDisk()).not.toContain(first.slice(7, 40));
    expect(onDisk()).toContain(second.slice(7, 40));
    expect(ok(await anna.delete(`${FEATURE}/github/${id}`))).toEqual({ connections: [] });
    const left = onDisk();
    for (const secret of [first.slice(7, 40), second.slice(7, 40), TOKEN]) expect(left).not.toContain(secret);
    for (const table of [githubConnections, githubTokens, githubItems]) expect(db.select().from(table).all()).toEqual([]);
    expect(await shown(page)).toEqual([
      [null, null],
      ["My name", null],
    ]);
    expect(
      db
        .select()
        .from(externalLinks)
        .all()
        .map(({ provider, reference, data }) => [provider, reference, data]),
    ).toEqual([
      [null, null, null],
      [null, null, null],
    ]);
    await after(HOUR);
    expect(await shown(page)).toEqual([
      [null, null],
      ["My name", null],
    ]);
  });

  it("waits for nobody who reads the database at the moment, and tidies up after them", async () => {
    const id = await connect();
    const { token } = db.select().from(githubTokens).get()!;
    const reader = new Database(path.join(dir, "nibloft.db"), { readonly: true });
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM github_tokens").get();
      const began = performance.now();
      ok(await anna.delete(`${FEATURE}/github/${id}`));
      gitHubOf(app).tidy();
      expect(performance.now() - began).toBeLessThan(2000);
      expect(db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
      // Gone from the table. Its encrypted bytes are still in the log of writes, but never the token itself.
      expect(db.select().from(githubTokens).all()).toEqual([]);
      expect(onDisk()).toContain(token.slice(7, 40));
      expect(onDisk()).not.toContain(TOKEN);
    } finally {
      reader.close();
    }
    gitHubOf(app).tidy();
    expect(onDisk()).not.toContain(token.slice(7, 40));
  });

  it("while it is asked: what comes then counts for nothing", async () => {
    fake.pull(website, 1);
    const id = await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    fake.change(website.items[0]!, { title: "Late" });
    vi.setSystemTime(Date.now() + 3 * MINUTE);
    fake.before = async () => void ok(await anna.delete(`${FEATURE}/github/${id}`));
    await gitHubOf(app).ask(id, new AbortController().signal);
    fake.before = undefined;
    expect(await shown(page)).toEqual([[null, null]]);
    expect(db.select().from(githubItems).all()).toEqual([]);
  });

  it("so does what comes after another token was entered, or the feature was switched off", async () => {
    fake.pull(website, 1);
    const id = await connect();
    const round = async (title: string, meanwhile: () => Promise<unknown>) => {
      fake.change(website.items[0]!, { title }, new Date(Date.now() + MINUTE));
      vi.setSystemTime(Date.now() + 3 * MINUTE);
      fake.before = async () => {
        fake.before = undefined;
        await meanwhile();
      };
      await gitHubOf(app).ask(id, new AbortController().signal);
    };
    fake.tokens.set(OTHER_TOKEN, fake.tokens.get(TOKEN)!);
    await round("Late", async () => ok(await anna.patch(`${FEATURE}/github/${id}`, { token: OTHER_TOKEN })));
    expect(stored(1)!.title).toBe("Pull request 1");
    await settle();
    expect(stored(1)!.title).toBe("Late");
    await round("Later", () => turn(false));
    expect(stored(1)!.title).toBe("Late");
  });

  it("leaves the other repositories of the space, and the same one in another space", async () => {
    const shop = fake.repository("acme/shop");
    fake.tokens.get(TOKEN)!.repositories.push(shop.id);
    fake.pull(website, 1);
    fake.pull(shop, 1);
    const other = ok(await anna.post("/api/workspaces", { name: "Other" })).workspace.id as string;
    await turn(true, other);
    const there = await row("There", ok(await anna.post("/api/databases", { workspaceId: other, title: "Items" })).database.id);
    const id = await connect();
    await connect({ repository: "acme/shop" });
    ok(await post({}, anna, other));
    await settle();
    const page = await row();
    for (const url of [pull(1), pull(1, "acme/shop")]) await add(page, url);
    await add(there, pull(1));
    await settle();
    ok(await anna.delete(`${FEATURE}/github/${id}`));
    expect(await shown(page)).toEqual([
      [null, null],
      ["Pull request 1", "PR #1 · open"],
    ]);
    expect(await shown(there)).toEqual([["Pull request 1", "PR #1 · open"]]);
  });
});

describe("“show number and state only”", () => {
  it("shows no title to anybody, from the start or from when it is chosen", async () => {
    const one = fake.pull(website, 1, { title: "Very private" });
    fake.issue(website, 2, { title: "Very private too" });
    const page = await row();
    await add(page, pull(1));
    await add(page, "https://github.com/acme/website/issues/2");
    const id = await connect({ titles: false });
    const without = [
      [null, "PR #1 · open"],
      [null, "Issue #2 · open"],
    ];
    for (const client of [anna, ada, vera]) expect(await shown(page, client)).toEqual(without);
    ok(await anna.patch(`${FEATURE}/github/${id}`, { titles: true }));
    await settle();
    expect(await shown(page)).toEqual([
      ["Very private", "PR #1 · open"],
      ["Very private too", "Issue #2 · open"],
    ]);
    // At once, before anything is asked.
    ok(await anna.patch(`${FEATURE}/github/${id}`, { titles: false }));
    expect((await shown(page)).map(([title]) => title)).toEqual([null, null]);
    await settle();
    expect(await shown(page)).toEqual(without);
    fake.change(one, { title: "Very private still" });
    await after();
    expect(await shown(page)).toEqual(without);
    expect(JSON.stringify(db.select().from(externalLinks).all())).not.toContain("private");
    expect((await anna.get(`/api/databases/${items}/rows/${page}`)).body).not.toContain("private");
  });

  it("holds on an ordinary page too, whose readers otherwise see them as on an item", async () => {
    fake.pull(website, 1, { title: "Very private" });
    const page = ok(await anna.post("/api/pages", { workspaceId: space, title: "Specification" })).page.id as string;
    await add(page, pull(1));
    const id = await connect();
    expect(await shown(page, vera)).toEqual([["Very private", "PR #1 · open"]]);
    ok(await anna.patch(`${FEATURE}/github/${id}`, { titles: false }));
    await settle();
    expect(await shown(page, vera)).toEqual([[null, "PR #1 · open"]]);
  });
});

describe("who may do what", () => {
  it("an owner can't show titles that are read with somebody else's token, but with their own", async () => {
    fake.pull(website, 1, { title: "Very private" });
    const page = await row();
    await add(page, pull(1));
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    const [{ id }] = ok(await post({ titles: false }, ada)).connections;
    await settle();
    const titles = async (by: typeof anna, more = {}) => {
      const res = await by.patch(`${FEATURE}/github/${id}`, { titles: true, ...more });
      await settle();
      return [res.statusCode, (await shown(page))[0]![0]];
    };
    expect(await titles(anna)).toEqual([409, null]);
    expect(await titles(ada)).toEqual([200, "Very private"]);
    // Any owner can hide them.
    ok(await anna.patch(`${FEATURE}/github/${id}`, { titles: false }));
    // What was read stays when Ada leaves, and is as little Anna's then.
    ok(await anna.delete(`/api/workspaces/${space}/members/${await ada.id()}`));
    await after();
    expect(await titles(anna)).toEqual([409, null]);
    fake.tokens.set(OTHER_TOKEN, { repositories: [website.id], pulls: true, issues: true });
    expect(await titles(anna, { token: OTHER_TOKEN })).toEqual([200, "Very private"]);
  });

  it("only owners connect, change and disconnect; members hear which repositories there are; others hear nothing", async () => {
    fake.pull(website, 1);
    const id = await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    ok(await anna.put(`/api/pages/${page}/shares`, { userId: await gus.id(), role: "editor" }));
    const nothing = [404, "not_found"];
    for (const client of [ada, vera, gus, bob]) {
      expect(refused(await post({}, client))).toEqual(nothing);
      expect(refused(await client.patch(`${FEATURE}/github/${id}`, { titles: false }))).toEqual(nothing);
      expect(refused(await client.delete(`${FEATURE}/github/${id}`))).toEqual(nothing);
    }
    for (const client of [ada, vera]) expect(await listed(client)).toEqual([{ id, repository: "acme/website" }]);
    for (const client of [gus, bob]) expect(refused(await client.get(`${FEATURE}/spaces/${space}/github`))).toEqual(nothing);
    // The same answer for a connection that doesn't exist, and nothing was asked of GitHub for them.
    expect(refused(await ada.delete(`${FEATURE}/github/nothing`))).toEqual(nothing);
    // Who reads the item reads the state, and can't find out by adding addresses what else is connected.
    expect(await shown(page, gus)).toEqual([["Pull request 1", "PR #1 · open"]]);
    fake.pull(website, 2, { title: "Secret" });
    await after();
    await add(page, pull(2), gus);
    await settle();
    expect((await shown(page, gus))[1]).toEqual([null, null]);
  });

  it("is asked again after GitHub answered", async () => {
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    fake.before = async (path) => {
      if (path.includes("/pulls")) ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "editor" }));
    };
    expect(refused(await post({}, ada))).toEqual([404, "not_found"]);
    expect(db.select().from(githubConnections).all()).toEqual([]);
  });

  it("whoever entered a token can delete it, also when they don't own the space any more and while the feature is off", async () => {
    const OWN = "/api/auth/me/github-tokens";
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    const id = ok(await post({}, ada)).connections[0].id as string;
    await settle();
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "viewer" }));
    const own = { tokens: [{ connectionId: id, repository: "acme/website", space: "Web" }] };
    expect(ok(await ada.get(OWN))).toEqual(own);
    for (const other of [anna, vera, gus, bob]) {
      expect(ok(await other.get(OWN))).toEqual({ tokens: [] });
      expect(refused(await other.delete(`${OWN}/${id}`))).toEqual([404, "not_found"]);
    }
    await turn(false);
    expect(ok(await ada.delete(`${OWN}/${id}`))).toEqual({ tokens: [] });
    expect(db.select().from(githubTokens).all()).toEqual([]);
    expect(refused(await ada.delete(`${OWN}/${id}`))).toEqual([404, "not_found"]);
    await turn(true);
    await after();
    expect((await details(id)).problem).toBe("no_token");
  });

  it("a space that isn't connected learns nothing of a repository that another one is", async () => {
    fake.pull(website, 1);
    await connect();
    const other = ok(await anna.post("/api/workspaces", { name: "Other" })).workspace.id as string;
    await turn(true, other);
    const there = await row("There", ok(await anna.post("/api/databases", { workspaceId: other, title: "Items" })).database.id);
    await add(there, pull(1));
    await settle();
    await after();
    expect(await shown(there)).toEqual([[null, null]]);
    // Not even that somebody else can read it.
    const known = [space, other].map((workspaceId) => !!gitHubOf(app).provider.recognise(new URL(pull(1)), { workspaceId, settings: () => ({}) } as any));
    expect(known).toEqual([true, false]);
  });
});
