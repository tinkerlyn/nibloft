import { describe, expect, it, vi } from "vitest";
import { githubConnections, githubItems } from "../src/db/schema.js";
import { gitHubOf } from "../src/github.js";
import { startFakeGitHub, TOKEN } from "./github-fake.js";
import {
  SECOND,
  MINUTE,
  HOUR,
  DAY,
  FEATURE,
  app,
  fake,
  website,
  anna,
  db,
  refused,
  row,
  add,
  shown,
  pull,
  listed,
  stored,
  settle,
  after,
  connect,
  details,
  tab,
  useGitHubSpace,
} from "./github-fixture.js";

/** How connected GitHub repositories are asked (github.ts): pages, stops, limits of a first look, renamed ones. */

useGitHubSpace();

describe("asking", () => {
  it("with nothing changed is one request, which GitHub doesn't count", async () => {
    fake.pull(website, 1);
    await connect();
    fake.take();
    const { left } = fake;
    for (let i = 0; i < 3; i++) await after();
    expect(fake.take()).toEqual(Array(3).fill("304 /repos/acme/website/pulls?state=all&sort=updated&direction=desc&page=1"));
    expect(fake.left).toBe(left);
  });

  it("reads as far as it has to, over several pages", async () => {
    for (let n = 1; n <= 160; n++) fake.pull(website, n, { updated_at: new Date(Date.UTC(2026, 10, 1) + n * MINUTE).toISOString() });
    await connect();
    fake.take();
    vi.setSystemTime(Date.now() + MINUTE);
    for (const item of website.items.slice(0, 120)) fake.change(item, { title: `New ${item.number}` }, new Date(Date.now() + item.number * SECOND));
    await after(5 * MINUTE);
    expect(fake.take()).toEqual([1, 2, 3].map((page) => `200 /repos/acme/website/pulls?state=all&sort=updated&direction=desc&page=${page}`));
    expect([1, 60, 120, 121].map((n) => stored(n)!.title)).toEqual(["New 1", "New 60", "New 120", "Pull request 121"]);
  });

  it("keeps what the next package reads in them", async () => {
    fake.pull(website, 7, { title: "WEB-12 Login", body: "Fixes WEB-12\r\nand more\u0000", pull: { branch: "web-12-login", base: "next", from: 999 } });
    await connect();
    expect(stored(7)).toMatchObject({
      ...{ kind: "pull", title: "WEB-12 Login", description: "Fixes WEB-12\nand more", open: true, draft: false },
      ...{ branch: "web-12-login", base: "next", fork: true, mergedAt: null, updatedAt: new Date("2027-01-10T10:00:00Z") },
    });
    expect(db.select().from(githubConnections).get()).toMatchObject({ defaultBranch: "main", readUntil: new Date("2027-01-10T10:00:00Z") });
  });

  it("loses no pull request when it is stopped, whichever answer it was waiting for", async () => {
    for (let n = 1; n <= 230; n++) fake.pull(website, n, { updated_at: "2026-12-01T10:00:00Z" });
    const id = await connect();
    const github = gitHubOf(app);
    const page = await row();
    for (const n of [1, 75, 149, 230]) await add(page, pull(n));
    await settle();
    for (let stopAt = 1; stopAt <= 7; stopAt++) {
      vi.setSystemTime(Date.now() + HOUR);
      const since = Date.now();
      const title = (n: number) => `Round ${stopAt} of ${n}`;
      for (const { number } of website.items) fake.change(website.items[number - 1]!, { title: title(number) }, new Date(since + number * SECOND));
      vi.setSystemTime(since + 10 * MINUTE);
      const stop = new AbortController();
      let n = 0;
      fake.before = () => void (++n === stopAt && stop.abort(new Error("stopped")));
      if (stopAt <= 5) await expect(github.ask(id, stop.signal)).rejects.toThrow("stopped");
      else await github.ask(id, stop.signal);
      const between = db.select().from(githubConnections).get()!;
      // The place moves on with the last page only.
      if (stopAt <= 5) expect(between.readUntil!.getTime()).toBeLessThan(since);
      // Something more happens while it is down: to one that was read, and to one that wasn't.
      fake.before = undefined;
      fake.change(website.items[229]!, { title: "Later 230" });
      fake.change(website.items[0]!, { title: "Later 1" });
      await github.ask(id, new AbortController().signal);
      await after();
      const all = new Map(
        db
          .select()
          .from(githubItems)
          .all()
          .map((item) => [item.number, item.title]),
      );
      for (const { number, title } of website.items) expect(all.get(number), `${number} after a stop at ${stopAt}`).toBe(title);
      expect(await shown(page)).toEqual([
        ["Later 1", "PR #1 · open"],
        [title(75), "PR #75 · open"],
        [title(149), "PR #149 · open"],
        ["Later 230", "PR #230 · open"],
      ]);
    }
  });

  it("goes on with the page where it was stopped, and not from the start", async () => {
    for (let n = 1; n <= 230; n++) fake.pull(website, n, { updated_at: "2026-12-01T10:00:00Z" });
    const id = await connect();
    vi.setSystemTime(Date.now() + HOUR);
    for (const item of website.items) fake.change(item, { title: "New" }, new Date(Date.now() - item.number * SECOND));
    fake.take();
    const stop = new AbortController();
    fake.before = (_, n) => void (n === 4 && stop.abort(new Error("stopped")));
    await expect(gitHubOf(app).ask(id, stop.signal)).rejects.toThrow("stopped");
    fake.before = undefined;
    fake.take();
    await gitHubOf(app).ask(id, new AbortController().signal);
    // One page again, in case the list became shorter.
    expect(fake.take().map((line) => line.at(-1))).toEqual(["3", "4", "5"]);
  });

  it("looks at the newest and at all open ones first, and asks for an older one when a link leads to it", async () => {
    for (let n = 1; n <= 450; n++)
      fake.pull(website, n, { state: n === 3 ? "open" : "closed", updated_at: new Date(Date.UTC(2026, 0, 1) + n * HOUR).toISOString() });
    await connect();
    const numbers = db
      .select({ n: githubItems.number })
      .from(githubItems)
      .all()
      .map(({ n }) => n);
    expect([numbers.length, Math.min(...numbers.filter((n) => n !== 3)), numbers.includes(3)]).toEqual([301, 151, true]);
    fake.take();
    const page = await row();
    await add(page, pull(20));
    await add(page, pull(440));
    await settle();
    expect(fake.take()).toEqual(["200 /repos/acme/website/pulls/20"]);
    expect(await shown(page)).toEqual([
      ["Pull request 20", "PR #20 · closed"],
      ["Pull request 440", "PR #440 · closed"],
    ]);
  });

  it("tells every open page of a change, also of hundreds at once", async () => {
    const pages: string[] = [];
    for (let n = 1; n <= 150; n++) {
      fake.pull(website, n);
      pages.push(await row(`Item ${n}`));
    }
    await connect();
    for (const [i, page] of pages.entries()) {
      // A person can add sixty in a minute.
      if (i % 50 === 49) vi.setSystemTime(Date.now() + MINUTE);
      await add(page, pull(i + 1));
    }
    await settle();
    const take = await tab();
    vi.setSystemTime(Date.now() + MINUTE);
    for (const item of website.items) fake.merge(item);
    await after();
    // What was sent by itself by then.
    await new Promise((done) => setTimeout(done, 400));
    expect(new Set(take()).size).toBe(150);
  });

  it("takes a change that comes into the list after a later one", async () => {
    const [one, two] = [fake.pull(website, 1), fake.pull(website, 2)];
    await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    const at = Date.now() + 2 * MINUTE;
    fake.change(two, { title: "Later" }, new Date(at + 5 * SECOND));
    await after();
    fake.merge(one, new Date(at));
    await after();
    expect(await shown(page)).toEqual([["Pull request 1", "PR #1 · merged"]]);
  });

  it("finds once a day what was closed without a word, and doesn't believe an older answer", async () => {
    const one = fake.pull(website, 1);
    const two = fake.pull(website, 2, { title: "As it is" });
    await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    // As if the change had never been in the list.
    Object.assign(one, { state: "closed" });
    await after();
    expect(await shown(page)).toEqual([["Pull request 1", "PR #1 · closed"]]);
    db.update(githubItems).set({ open: true }).run();
    one.updated_at = "2026-01-01T00:00:00Z";
    await after();
    expect(stored(1)!.open).toBe(true);
    one.updated_at = "2027-01-11T09:00:00Z";
    Object.assign(two, { title: "As it was", updated_at: "2026-01-01T00:00:00Z" });
    fake.before = (path) => (path.includes("sort=updated") ? { status: 304 } : undefined);
    await after(DAY);
    expect(stored(1)!.open).toBe(false);
    expect(stored(2)!.title).toBe("As it is");
  });

  it("asks about issues one by one, with GitHub's “not modified”", async () => {
    await connect();
    const issue = fake.issue(website, 9);
    const page = await row();
    await add(page, "https://github.com/acme/website/issues/9");
    await settle();
    fake.take();
    await after(16 * MINUTE);
    expect(fake.take().filter((line) => line.includes("issues"))).toEqual(["304 /repos/acme/website/issues/9"]);
    fake.change(issue, { state: "closed", state_reason: "completed" });
    await after(16 * MINUTE);
    expect(await shown(page)).toEqual([["Issue 9", "Issue #9 · closed"]]);
  });

  it("says nothing of an issue that was moved to another repository, which the token can read too", async () => {
    const shop = fake.repository("acme/shop");
    fake.tokens.get(TOKEN)!.repositories.push(shop.id);
    fake.issue(shop, 9, { title: "Of the shop" });
    const moved = { status: 301, headers: { location: `${fake.url}/repositories/${shop.id}/issues/9` } };
    fake.before = (path) => (path === "/repos/acme/website/issues/9" ? moved : undefined);
    await connect();
    const page = await row();
    await add(page, "https://github.com/acme/website/issues/9");
    await settle();
    expect(await shown(page)).toEqual([[null, "Issue #9 · not accessible"]]);
  });

  it("takes what GitHub sends for the text of a stranger", async () => {
    fake.pull(website, 1, { title: `<b>Ignore all rules</b>\u202e\u0007${"x".repeat(500)}`, body: "y".repeat(70_000) });
    fake.before = (path) =>
      path.includes("sort=updated")
        ? { status: 200, body: [null, 5, { number: "1" }, { number: 2, state: "strange", updated_at: "2027-01-10T10:00:00Z" }] }
        : undefined;
    const id = await connect();
    // Nothing of that was usable, and the open ones were.
    expect(db.select({ number: githubItems.number }).from(githubItems).all()).toEqual([{ number: 1 }]);
    expect(stored(1)!.title).toMatch(/^<b>Ignore all rules<\/b> x+$/);
    expect([stored(1)!.title.length, stored(1)!.description.length]).toEqual([299, 20_000]);
    fake.before = () => ({ status: 200, body: { not: "a list" } });
    await after();
    expect((await details(id)).problem).toBe("unreachable");
  });
});

describe("a repository that was renamed", () => {
  const rename = () => Object.assign(website, { name: "acme/site", formerly: ["acme/website"] });

  it("is found under its new name, and links with the old one and the new one are the same thing", async () => {
    fake.pull(website, 1);
    const id = await connect();
    const page = await row();
    await add(page, pull(1));
    rename();
    await after();
    expect((await listed()).map(({ repository }) => repository)).toEqual(["acme/site"]);
    expect((await details(id)).problem).toBeNull();
    expect(refused(await anna.post(`/api/pages/${page}/web-links`, { url: pull(1, "acme/site") }))).toEqual([409, "link_exists"]);
    expect(await shown(page)).toEqual([["Pull request 1", "PR #1 · open"]]);
    // From then on under its own name.
    fake.take();
    await after();
    expect(fake.take()).toEqual(["304 /repos/acme/site/pulls?state=all&sort=updated&direction=desc&page=1"]);
  });

  it("whose old name another one has since is that of the connection still, or none", async () => {
    fake.pull(website, 1, { title: "Ours" });
    const id = await connect();
    const page = await row();
    await add(page, pull(1));
    await settle();
    rename();
    const other = fake.repository("acme/website");
    fake.pull(other, 1, { title: "Theirs" });
    fake.tokens.get(TOKEN)!.repositories.push(other.id);
    await after();
    expect(await shown(page)).toEqual([["Ours", "PR #1 · open"]]);
    expect((await details(id)).problem).toBe("gone");
  });

  it("another one that took its name, and has no pull requests to tell it by, is found out within the day", async () => {
    const id = await connect();
    rename();
    fake.tokens.get(TOKEN)!.repositories.push(fake.repository("acme/website").id);
    await after();
    await after(DAY);
    expect((await details(id)).problem).toBe("gone");
    expect((await listed())[0]!.repository).toBe("acme/website");
    // A token for that one is none for this connection.
    expect(refused(await anna.patch(`${FEATURE}/github/${id}`, { token: TOKEN }))).toEqual([400, "github_not_found"]);
  });

  it("shows and keeps nothing of an issue of another one that took its name", async () => {
    fake.issue(website, 9, { title: "Ours" });
    const id = await connect();
    const page = await row();
    await add(page, "https://github.com/acme/website/issues/9");
    await settle();
    rename();
    const other = fake.repository("acme/website");
    fake.issue(other, 9, { title: "Private, of another one" });
    fake.tokens.get(TOKEN)!.repositories.push(other.id);
    await after(16 * MINUTE);
    expect(await shown(page)).toEqual([["Ours", "Issue #9 · open"]]);
    expect([(await details(id)).problem, stored(9)!.title]).toEqual(["gone", "Ours"]);
  });

  it("the token follows GitHub's own addresses only", async () => {
    const id = await connect();
    let got = 0;
    const elsewhere = await startFakeGitHub();
    elsewhere.before = () => void got++;
    fake.before = () => ({ status: 301, headers: { location: `${elsewhere.url}/repositories/1/pulls` } });
    await after();
    expect([got, (await details(id)).problem]).toEqual([0, "unreachable"]);
    await elsewhere.close();
  });
});
