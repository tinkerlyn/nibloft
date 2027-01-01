import { describe, expect, it, vi } from "vitest";
import { githubItems, githubTokens } from "../src/db/schema.js";
import { gitHubOf } from "../src/github.js";
import { TOKEN } from "./github-fake.js";
import { makeApp } from "./helpers.js";
import {
  SECOND,
  MINUTE,
  HOUR,
  DAY,
  FEATURE,
  OTHER_TOKEN,
  app,
  fake,
  website,
  anna,
  ada,
  vera,
  bob,
  space,
  db,
  logged,
  ok,
  refused,
  row,
  add,
  links,
  shown,
  pull,
  post,
  listed,
  stored,
  turn,
  settle,
  after,
  connect,
  details,
  notices,
  useGitHubSpace,
} from "./github-fixture.js";
import { Client } from "./helpers.js";

/** What happens when GitHub refuses, when the token goes, and that nothing of it stays or shows (github.ts). */

useGitHubSpace();

describe("when it can't go on", () => {
  it("an expired token is told to the owners once, links stay, and the other connections go on", async () => {
    const shop = fake.repository("acme/shop");
    fake.tokens.set(OTHER_TOKEN, { repositories: [shop.id], pulls: true, issues: true });
    const [one, two] = [fake.pull(website, 1), fake.pull(shop, 1, { title: "Shop" })];
    const id = await connect();
    const other = await connect({ repository: "acme/shop", token: OTHER_TOKEN });
    const page = await row();
    await add(page, pull(1));
    await add(page, pull(1, "acme/shop"));
    await settle();
    fake.tokens.get(TOKEN)!.over = true;
    fake.merge(one);
    fake.merge(two);
    await after();
    expect([(await details(id)).problem, (await details(other)).problem]).toEqual(["token", null]);
    expect(await shown(page)).toEqual([
      ["Pull request 1", "PR #1 · open"],
      ["Shop", "PR #1 · merged"],
    ]);
    fake.take();
    for (let i = 0; i < 8; i++) await after();
    // It isn't asked with a wrong token again and again, and the other one is.
    expect(fake.take().filter((line) => line.includes("website"))).toEqual([]);
    expect((await details(other)).answeredAt).toBe(new Date().toISOString());
    expect(await shown(page)).toEqual([
      ["Pull request 1", "PR #1 · open"],
      ["Shop", "PR #1 · merged"],
    ]);
    const said = ["A connected GitHub repository can't be read any more. Links keep their last state. The settings of the space say what is wrong."];
    expect(await notices(anna)).toEqual(said);
    for (const client of [ada, vera, bob]) expect(await notices(client)).toEqual([]);
    // Nor is it told again when it was tried again, a day later.
    const tell = vi.spyOn(app.spaceFeatures, "notify");
    fake.take();
    await after(DAY + MINUTE);
    expect(fake.take().filter((line) => line.includes("website"))).toHaveLength(1);
    expect(tell).not.toHaveBeenCalled();

    // Another token, and all of it is as it was.
    expect(refused(await anna.patch(`${FEATURE}/github/${id}`, { token: OTHER_TOKEN }))).toEqual([400, "github_not_found"]);
    fake.tokens.set(`${TOKEN}2`, { repositories: [website.id], pulls: true, issues: true });
    ok(await anna.patch(`${FEATURE}/github/${id}`, { token: `${TOKEN}2` }));
    await settle();
    expect(await shown(page)).toEqual([
      ["Pull request 1", "PR #1 · merged"],
      ["Shop", "PR #1 · merged"],
    ]);
    expect((await details(id)).problem).toBeNull();
    expect(await notices(anna)).toEqual(said);
  });

  it("a link doesn't say “not accessible” when it is the whole repository that can't be read", async () => {
    fake.pull(website, 1);
    const id = await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    fake.tokens.get(TOKEN)!.repositories = [];
    // One that isn't known yet, so it is asked about by itself before the next round.
    await add(page, pull(1000));
    await settle();
    expect(await shown(page)).toEqual([
      ["Pull request 1", "PR #1 · open"],
      [null, null],
    ]);
    expect((await details(id)).problem).toBe("gone");
  });

  it("a link that is new meanwhile gets what was known last, with its date", async () => {
    fake.pull(website, 1);
    const id = await connect();
    const at = (await details(id)).answeredAt;
    fake.tokens.get(TOKEN)!.over = true;
    await after();
    await after(2 * DAY);
    const page = await row();
    await add(page, pull(1));
    await settle();
    expect((await links(page))[0]!.state).toMatchObject({ label: "PR #1 · open", at });
  });

  it("the hourly limit is waited for, as long as GitHub says, by that connection only", async () => {
    const shop = fake.repository("acme/shop");
    fake.tokens.set(OTHER_TOKEN, { repositories: [shop.id], pulls: true, issues: true });
    const one = fake.pull(website, 1);
    const id = await connect();
    await connect({ repository: "acme/shop", token: OTHER_TOKEN });
    fake.merge(one);
    fake.before = (path) =>
      path.includes("website") ? { status: 403, headers: { "x-ratelimit-remaining": "0" }, body: { message: "API rate limit exceeded" } } : undefined;
    await after();
    expect(await details(id)).toMatchObject({ problem: "wait", nextAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 1800 * SECOND).toISOString() });
    fake.take();
    for (let i = 0; i < 9; i++) await after();
    expect(new Set(fake.take())).toEqual(new Set(["304 /repos/acme/shop/pulls?state=all&sort=updated&direction=desc&page=1"]));
    fake.before = undefined;
    await after(4 * MINUTE);
    expect((await details(id)).problem).toBeNull();
    expect(stored(1)!.mergedAt).not.toBeNull();
    expect(await notices(anna)).toEqual([]);
  });

  it("“retry after” is waited for", async () => {
    const id = await connect();
    fake.before = () => ({ status: 429, headers: { "retry-after": "7200" }, body: { message: "secondary rate limit" } });
    await after();
    expect((await details(id)).nextAt).toBe(new Date(Date.now() + 2 * HOUR).toISOString());
  });

  it("the last requests of an hour are left to the person", async () => {
    for (let n = 1; n <= 120; n++) fake.pull(website, n);
    fake.left = 150;
    const id = await connect();
    expect((await details(id)).problem).toBe("wait");
    expect(fake.left).toBeGreaterThan(140);
    fake.left = 5000;
    await after(31 * MINUTE);
    expect([(await details(id)).problem, db.select().from(githubItems).all().length]).toEqual([null, 120]);
  });

  it("without an answer it tries again, less and less often", async () => {
    const id = await connect();
    fake.before = () => ({ status: 500 });
    fake.take();
    const tries: number[] = [];
    for (let i = 0; i < 40; i++) {
      await after();
      if (fake.take().length) tries.push(i);
    }
    expect(tries).toEqual([0, 1, 3, 8, 18, 38]);
    fake.before = undefined;
    await after(HOUR);
    expect((await details(id)).problem).toBeNull();
    expect(await notices(anna)).toEqual([]);
  });

  it("the end of a token is told beforehand, once", async () => {
    fake.tokens.get(TOKEN)!.ends = "2027-01-20 12:00:00 +0200";
    await connect();
    expect(await notices(anna)).toEqual([]);
    vi.setSystemTime(new Date("2027-01-14T10:00:00Z"));
    const tell = vi.spyOn(app.spaceFeatures, "notify");
    await after();
    await after(DAY);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(await notices(anna)).toEqual(["The token of a connected GitHub repository ends on January 20, 2027. Enter a new one in the settings of the space."]);
  });

  it("whoever entered the token leaves the space: it is deleted, and the other owners are told", async () => {
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    ok(await post({}, ada));
    await settle();
    ok(await anna.delete(`/api/workspaces/${space}/members/${await ada.id()}`));
    fake.take();
    await after();
    expect(fake.take()).toEqual([]);
    expect(db.select().from(githubTokens).all()).toEqual([]);
    expect((await listed())[0]!.details).toMatchObject({ token: null, problem: "no_token" });
    expect(await notices(anna)).toHaveLength(1);
    expect(await notices(ada)).toEqual([]);
  });

  it("the token of somebody who left is deleted while the connection waits, too, and the others are told at once", async () => {
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    ok(await post({}, ada));
    await settle();
    fake.before = () => ({ status: 429, headers: { "retry-after": "3600" } });
    await after();
    ok(await anna.delete(`/api/workspaces/${space}/members/${await ada.id()}`));
    expect(db.select().from(githubTokens).all()).toEqual([]);
    fake.take();
    await after();
    expect(fake.take()).toEqual([]);
    expect(await notices(anna)).toHaveLength(1);
  });

  it("goes at once with whoever leaves, also while the feature is off; and within a minute when a group ends it", async () => {
    const [adaId, veraId] = [await ada.id(), await vera.id()];
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: adaId, role: "owner" }));
    ok(await post({}, ada));
    await settle();
    await turn(false);
    ok(await ada.delete(`/api/workspaces/${space}/members/${adaId}`));
    expect(db.select().from(githubTokens).all()).toEqual([]);

    // In the space as its owner, and through a group: that is enough to stay when the first ends.
    await turn(true);
    const group = ok(await anna.post("/api/admin/groups", { name: "Web team" })).group.id as string;
    ok(await anna.put(`/api/admin/groups/${group}/members`, { userId: veraId }));
    ok(await anna.put(`/api/workspaces/${space}/groups`, { groupId: group, role: "viewer" }));
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: veraId, role: "owner" }));
    ok(await vera.patch(`${FEATURE}/github/${(await listed())[0]!.id}`, { token: TOKEN }));
    ok(await anna.delete(`/api/workspaces/${space}/members/${veraId}`));
    gitHubOf(app).tidy();
    expect(db.select().from(githubTokens).all()).toHaveLength(1);
    await turn(false);
    ok(await anna.delete(`/api/admin/groups/${group}`));
    gitHubOf(app).tidy();
    expect(db.select().from(githubTokens).all()).toEqual([]);
  });

  it("is kept on a server that can't read it, and works again once the right secret is back", async () => {
    const one = fake.pull(website, 1);
    const id = await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    const before = db.select().from(githubTokens).all();
    fake.merge(one);
    fake.take();
    const other = await makeApp(undefined, { GITHUB_API_URL: fake.url, APP_SECRET: "another-secret-0123456789" }, {}, db);
    for (let i = 0; i < 2; i++) {
      vi.setSystemTime(Date.now() + 3 * MINUTE);
      await gitHubOf(other).ask(id, new AbortController().signal);
      gitHubOf(other).tidy();
    }
    expect(fake.take()).toEqual([]);
    expect(db.select().from(githubTokens).all()).toEqual(before);
    expect(await details(id)).toMatchObject({ problem: "secret", token: { owner: "Boris" } });
    expect(await shown(page)).toEqual([["Pull request 1", "PR #1 · open"]]);
    expect(await notices(anna)).toHaveLength(1);
    await other.close();

    await after();
    expect((await details(id)).problem).toBeNull();
    expect(await shown(page)).toEqual([["Pull request 1", "PR #1 · merged"]]);
  });

  it("is told once when GitHub doesn't answer in between, and the reason stays", async () => {
    const id = await connect();
    const tell = vi.spyOn(app.spaceFeatures, "notify");
    for (const status of [404, 502, 404, 502, 404]) {
      fake.before = () => ({ status });
      await after(HOUR + MINUTE);
      expect((await details(id)).problem).toBe("gone");
    }
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it.each(["a group", "an account"])("is not used any more in a round that is under way when %s ends the membership", async (what) => {
    const adaId = await ada.id();
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: adaId, role: "owner" }));
    ok(await post({}, ada));
    await settle();
    const group = ok(await anna.post("/api/admin/groups", { name: "Web team" })).group.id as string;
    ok(await anna.put(`/api/admin/groups/${group}/members`, { userId: adaId }));
    ok(await anna.put(`/api/workspaces/${space}/groups`, { groupId: group, role: "viewer" }));
    ok(await anna.delete(`/api/workspaces/${space}/members/${adaId}`));
    for (let number = 1; number <= 120; number++) fake.pull(website, number);
    fake.take();
    fake.before = async () => {
      fake.before = undefined;
      ok(await (what === "a group" ? anna.delete(`/api/admin/groups/${group}`) : anna.patch(`/api/admin/users/${adaId}`, { disabled: true })));
    };
    await after();
    // The one that was under way, and nothing of its answer.
    expect(fake.take()).toHaveLength(1);
    expect(db.select().from(githubItems).all()).toEqual([]);
  });

  it("is not used any more for the rest of a look at a link when the membership ends meanwhile", async () => {
    const adaId = await ada.id();
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: adaId, role: "owner" }));
    ok(await post({}, ada));
    await settle();
    const page = await row();
    fake.take();
    fake.before = async () => {
      fake.before = undefined;
      ok(await anna.patch(`/api/admin/users/${adaId}`, { disabled: true }));
    };
    await add(page, pull(999));
    await settle();
    expect(fake.take()).toHaveLength(1);
    expect(await shown(page)).toEqual([[null, null]]);
  });

  it("whoever entered the token is told when another owner's takes its place, and nobody else is", async () => {
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    const [{ id }] = ok(await post({}, ada)).connections;
    await settle();
    ok(await ada.patch(`${FEATURE}/github/${id}`, { token: TOKEN }));
    expect(await notices(ada)).toEqual([]);
    ok(await anna.patch(`${FEATURE}/github/${id}`, { token: TOKEN }));
    expect(await notices(ada)).toEqual([expect.stringContaining("Yours was deleted here.")]);
    expect(await notices(anna)).toEqual([]);
  });

  it("is not used for somebody whose account is disabled", async () => {
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    ok(await post({}, ada));
    await settle();
    ok(await anna.patch(`/api/admin/users/${await ada.id()}`, { disabled: true }));
    fake.take();
    await after();
    expect(fake.take()).toEqual([]);
    expect(db.select().from(githubTokens).all()).toEqual([]);
  });

  it("goes with the person's account", async () => {
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    ok(await post({}, ada));
    await settle();
    ok(await ada.request("DELETE", "/api/auth/me", { password: "Ada-password" }));
    expect(db.select().from(githubTokens).all()).toEqual([]);
    expect((await listed())[0]!.details!.problem).toBe("no_token");
  });

  it("switched off, nobody is asked, and on again it goes on", async () => {
    const one = fake.pull(website, 1);
    await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    await turn(false);
    fake.merge(one);
    fake.take();
    await after();
    await after();
    expect(fake.take()).toEqual([]);
    expect(await shown(page)).toEqual([[null, null]]);
    await turn(true);
    await after();
    expect(await shown(page)).toEqual([["Pull request 1", "PR #1 · merged"]]);
  });
});

it("the token is in no answer, no log line, no list and no event", async () => {
  const answers: string[] = [];
  const request = Client.prototype.request;
  vi.spyOn(Client.prototype, "request").mockImplementation(async function (this: Client, ...args) {
    const res = await request.apply(this, args);
    answers.push(res.body, JSON.stringify(res.headers));
    return res;
  });
  fake.pull(website, 1);
  const id = await connect();
  const sealed = db.select().from(githubTokens).get()!.token;
  const page = await row();
  await add(page, pull(1));
  await settle();
  for (const answer of [
    { status: 500 },
    { status: 403, body: { message: `no, ${TOKEN}` } },
    { status: 200, raw: "{" },
    { status: 301, headers: { location: "http://127.0.0.1:1/" } },
  ]) {
    fake.before = () => answer;
    await after(2 * HOUR);
    await post();
    await anna.patch(`${FEATURE}/github/${id}`, { token: TOKEN, more: 1 });
    await anna.patch(`${FEATURE}/github/${id}`, { token: TOKEN });
    vi.setSystemTime(Date.now() + MINUTE);
  }
  fake.before = undefined;
  for (const url of [
    "/api/admin/event-deliveries",
    "/api/admin/audit",
    "/api/admin/audit-events",
    "/api/notices?list=open",
    `/api/workspaces/${space}/features`,
  ])
    await anna.get(url);
  for (const client of [anna, ada, vera]) await client.get(`${FEATURE}/spaces/${space}/github`);
  await after(2 * HOUR);
  ok(await anna.delete(`${FEATURE}/github/${id}`));
  expect(logged.length).toBeGreaterThan(50);
  const all = [...answers, ...logged].join("\n");
  const tables = db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%'").pluck().all() as string[];
  const rows = tables.map((table) => JSON.stringify(db.$client.prepare(`SELECT * FROM "${table}"`).all())).join("\n");
  for (const secret of [TOKEN, sealed]) {
    expect(all).not.toContain(secret);
    expect(rows).not.toContain(secret);
  }
  vi.restoreAllMocks();
});
