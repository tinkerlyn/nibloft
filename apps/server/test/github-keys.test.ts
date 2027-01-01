import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { externalLinks, githubItems, githubProjects, pages } from "../src/db/schema.js";
import { pullsIn } from "../src/github-items.js";
import { rowsOfKeys } from "../src/key-lookup.js";
import {
  ada,
  add,
  after,
  anna,
  app,
  connect,
  db,
  details,
  fake,
  FEATURE,
  gus,
  links,
  MINUTE,
  notices,
  ok,
  pull,
  refused,
  settle,
  shown,
  space,
  tab,
  turn,
  vera,
  website,
} from "./github-fixture.js";
import {
  change,
  connectProject,
  database,
  item,
  keyOf,
  merges,
  opens,
  parts,
  project,
  pullsOf,
  repository,
  site,
  statusOf,
  useGitHubTracker,
} from "./github-tracker-fixture.js";

/** Pull requests that are linked with the items they name (github-items.ts). What they do to the status: github-status.test.ts. */

useGitHubTracker();

const byBranch = (key: string, rest = "login") => ({ pull: { branch: `${key.toLowerCase()}-${rest}` } });

describe("a key in a pull request", () => {
  it("links it with the item within one round, in an open page too, wherever the key is", async () => {
    await connectProject();
    const [one, two, three, four] = [await item(), await item("B"), await item("C"), await item("D")];
    const told = await tab();
    fake.pull(website, 41, { title: "Fix the login", ...byBranch(one.key) });
    fake.pull(website, 42, { title: `[${two.key}] Sign out` });
    fake.pull(website, 43, { body: `Fixes ${three.key.toLowerCase()}` });
    fake.pull(website, 44, { body: `Refs ${four.key}, ${three.key}` });
    await after();
    expect(await shown(one.id)).toEqual([["Fix the login", "PR #41 · open"]]);
    expect(await Promise.all([two, three, four].map(({ id }) => pullsOf(id)))).toEqual([[42], [43, 44], [44]]);
    expect(new Set(told())).toEqual(new Set([one, two, three, four].map(({ id }) => id)));
    // As one that a member had added.
    expect(db.select().from(externalLinks).where(eq(externalLinks.pageId, one.id)).all()).toMatchObject([{ byMember: true, provider: "github" }]);
    expect(await shown(one.id, vera)).toEqual([["Fix the login", "PR #41 · open"]]);
  });

  it("counts only when the repository has to do with its project", async () => {
    const shop = await project("Shop", "APP");
    const [mine, other] = [await item(), await item("Cart", "To do", shop)];
    fake.pull(website, 40, { title: `${mine.key}: before any project was listed` });
    await after();
    expect(await pullsOf(mine.id)).toEqual([]);
    await connectProject();
    await opens(41, { title: `Read UTF-8, ${other.key} and ${mine.key}, not WEB-999 or ISO-8859` });
    expect(await pullsOf(mine.id)).toEqual([40, 41]);
    expect(await pullsOf(other.id)).toEqual([]);
    // Two projects, two repositories: each has its own list.
    fake.tokens.values().next().value!.repositories.push(fake.repository("acme/shop").id);
    const second = await connect({ repository: "acme/shop" });
    await connectProject({ of: shop, to: second });
    fake.pull(fake.repositories[1]!, 7, { title: `${mine.key} ${other.key}` });
    await after();
    expect(await pullsOf(mine.id)).toEqual([40, 41]);
    expect(await pullsOf(other.id)).toEqual([7]);
  });

  it("finds an item by the key it had before it changed its project, and stays with it", async () => {
    await connectProject();
    const shop = await project("Shop", "APP");
    const one = await item();
    ok(await change(one.id, { Project: [shop] }));
    expect(await keyOf(one.id)).toMatch(/^APP-/);
    await opens(41, byBranch(one.key));
    expect(await pullsOf(one.id)).toEqual([41]);
  });

  it("that is added later is found, and links again nothing that somebody took away", async () => {
    await connectProject();
    const [one, two] = [await item(), await item("B")];
    const made = await opens(41, { title: one.key });
    const [link] = await links(one.id);
    ok(await anna.delete(`/api/pages/${one.id}/web-links/${link!.id}`));
    fake.change(made, { title: `${one.key} ${two.key}` });
    await after();
    expect(await pullsOf(one.id)).toEqual([]);
    expect(await pullsOf(two.id)).toEqual([41]);
    // The same again changes nothing.
    await after();
    fake.change(made, { body: "More words" });
    await after();
    expect([await pullsOf(one.id), await pullsOf(two.id)]).toEqual([[], [41]]);
  });

  it("in a comment of a template, or of an item that isn't there any more, links nothing", async () => {
    await connectProject();
    const [one, gone] = [await item(), await item("Gone")];
    ok(await anna.delete(`/api/pages/${gone.id}`));
    await opens(41, { title: gone.key, body: `<!-- Fixes ${one.key} -->` });
    expect(await pullsOf(one.id)).toEqual([]);
    expect(db.select().from(externalLinks).all()).toEqual([]);
  });

  it("takes over the plain link that a guest had added", async () => {
    await connectProject();
    const one = await item();
    ok(await anna.put(`/api/pages/${one.id}/shares`, { userId: await gus.id(), role: "editor" }));
    fake.pull(website, 41, { title: `${one.key} Fix the login` });
    await add(one.id, pull(41), gus);
    expect(await shown(one.id)).toEqual([[null, null]]);
    await after();
    expect(await shown(one.id)).toEqual([[`${one.key} Fix the login`, "PR #41 · open"]]);
  });

  it("links a pull request from a fork as any other", async () => {
    await connectProject();
    const one = await item();
    await opens(41, { pull: { branch: one.key, from: 999 } });
    expect(await pullsOf(one.id)).toEqual([41]);
  });

  it("leaves room for the links of the members, however many pull requests strangers open", async () => {
    await connectProject();
    const one = await item();
    for (let number = 1; number <= 110; number++) fake.pull(website, number, { title: one.key, pull: { from: 999 } });
    await after();
    expect(await pullsOf(one.id)).toHaveLength(30);
    await add(one.id, "https://example.com/plan");
    await opens(200, byBranch(one.key));
    expect((await links(one.id)).map(({ url }) => url)).toEqual(expect.arrayContaining(["https://example.com/plan", pull(200)]));
  });
});

/** Also where nothing else would ask: of two items that a key could mean, one in the trash must not take it from the other. */
it("a key finds no item in the trash, and no template", async () => {
  const one = await item();
  const column = (await database()).properties.find(({ name }) => name === "Project")!.id;
  const found = () => rowsOfKeys(db, parts.items!, column, [one.key]).map(({ id }) => id);
  const set = (values: Partial<typeof pages.$inferInsert>) => db.update(pages).set(values).where(eq(pages.id, one.id)).run();
  expect(found()).toEqual([one.id]);
  set({ template: true });
  expect(found()).toEqual([]);
  set({ template: false, deletedAt: new Date() });
  expect(found()).toEqual([]);
});

describe("the name of the token's person", () => {
  it("is what links are made in: nothing where they may not edit any more, and nothing on a locked item", async () => {
    await connectProject();
    const [one, two] = [await item(), await item("B")];
    ok(await anna.patch(`/api/pages/${one.id}`, { locked: true }));
    await opens(41, { title: `${one.key} ${two.key}` });
    expect([await pullsOf(one.id), await pullsOf(two.id)]).toEqual([[], [41]]);
    expect((await details(repository)).problem).toBeNull();
  });

  it("an item that goes to another space takes a plain link with it", async () => {
    await connectProject();
    const one = await item();
    await opens(41, { title: `${one.key} Secret plan` });
    const other = ok(await anna.post("/api/workspaces", { name: "Else" })).workspace.id;
    ok(await anna.post(`/api/pages/${parts.items}/move`, { workspaceId: other, parentId: null }));
    expect(await shown(one.id)).toEqual([[null, null]]);
  });
});

describe("a project that is listed later", () => {
  it("is linked with what the repository had already, without moving anything or telling anybody", async () => {
    const one = await item();
    ok(await change(one.id, { Assignee: [await ada.id()] }));
    const had = await notices(ada);
    for (let n = 1; n <= 70; n++) fake.pull(website, n, n % 30 ? {} : { title: one.key });
    fake.merge(fake.pull(website, 90, { title: one.key }));
    await after();
    await connectProject({ opened: "In progress", merged: "Done" });
    expect(await pullsOf(one.id)).toEqual([30, 60, 90]);
    expect(await statusOf(one.id)).toBe("To do");
    await after();
    expect(await statusOf(one.id)).toBe("To do");
    expect(await notices(ada)).toEqual(had);
    expect(db.select().from(githubProjects).all()).toMatchObject([{ looked: true }]);
  });

  it("is gone through again when the server stopped in between", async () => {
    const one = await item();
    for (let n = 1; n <= 60; n++) fake.pull(website, n, n === 60 ? { title: one.key } : {});
    await after();
    const real = app.linkProviders.linksChanged.bind(app.linkProviders);
    const broken = vi.spyOn(app.linkProviders, "linksChanged").mockImplementation(() => {
      throw new Error("stopped for the test");
    });
    await connectProject();
    expect(await pullsOf(one.id)).toEqual([]);
    expect(db.select().from(githubProjects).all()).toMatchObject([{ looked: false }]);
    broken.mockImplementation(real);
    await after(30 * MINUTE);
    expect(await pullsOf(one.id)).toEqual([60]);
    expect(db.select().from(githubProjects).all()).toMatchObject([{ looked: true }]);
  });
});

it("loses no link and no status when the server stops between two answers", async () => {
  await connectProject({ opened: "In progress", merged: "Done" });
  const all = [];
  for (let i = 0; i < 6; i++) all.push(await item(`Item ${i}`));
  const before = fake.asked.length;
  for (const [i, { key }] of all.entries()) fake.pull(website, 41 + i, { title: key });
  // Every answer of this round fails once.
  let left = 3;
  fake.before = () => (left-- > 0 ? { status: 502, body: {} } : undefined);
  for (let i = 0; i < 6; i++) await after(30 * MINUTE);
  expect(fake.asked.length).toBeGreaterThan(before);
  for (const [i, { id }] of all.entries()) expect([await pullsOf(id), await statusOf(id)]).toEqual([[41 + i], "In progress"]);
});

it("links stay when the project is taken off the list or the repository disconnected, and no rule is left", async () => {
  await connectProject({ merged: "Done" });
  const one = await item();
  const made = await opens(41, { title: one.key });
  ok(await anna.delete(`${FEATURE}/github/${repository}/projects/${site}`));
  await merges(made);
  expect(await shown(one.id)).toEqual([[one.key, "PR #41 · merged"]]);
  expect(await statusOf(one.id)).toBe("To do");
  await connectProject();
  ok(await anna.delete(`${FEATURE}/github/${repository}`));
  await settle();
  expect(db.select().from(githubProjects).all()).toEqual([]);
  expect(db.select().from(githubItems).all()).toEqual([]);
  expect(await shown(one.id)).toEqual([[null, null]]);
});

describe("the projects of a repository", () => {
  const projectsIn = async (by = anna) => by.get(`${FEATURE}/spaces/${space}/github/projects`);

  it("are chosen from those of the trackers, with what their items can be set to", async () => {
    const { projects } = ok(await projectsIn());
    expect(projects).toMatchObject([{ id: site, title: "Website", key: "WEB" }]);
    // Nothing that gives an item up by itself.
    expect(projects[0].statuses.map(({ name }: { name: string }) => name)).toEqual(["Backlog", "To do", "In progress", "In review", "Done"]);
    expect(await connectProject({ merged: "Done" })).toMatchObject([
      { id: site, title: "Website", key: "WEB", opened: null, merged: projects[0].statuses[4].id },
    ]);
    expect((await details(repository)).projects).toHaveLength(1);
  });

  it("are refused unless they are one of them, with statuses that there are", async () => {
    const put = (to: string, body: object = { opened: null, merged: null }, by = anna) => by.put(`${FEATURE}/github/${repository}/projects/${to}`, body);
    const one = await item();
    for (const id of [one.id, parts.projects!, "nothing"]) expect(refused(await put(id)), id).toEqual([404, "not_found"]);
    expect(refused(await put(site, { opened: "nothing", merged: null }))).toEqual([400, "github_status"]);
    const cancelled = (await database()).properties.find(({ name }) => name === "Status")!.config.options!.find(({ name }) => name === "Cancelled")!.id;
    expect(refused(await put(site, { opened: null, merged: cancelled }))).toEqual([400, "github_status"]);
    expect((await put(site, { opened: null })).statusCode).toBe(400);
    // Only the owners of the space.
    for (const by of [ada, vera, gus]) {
      expect(refused(await put(site, undefined, by))).toEqual([404, "not_found"]);
      expect(refused(await projectsIn(by))).toEqual([404, "not_found"]);
      expect(refused(await by.delete(`${FEATURE}/github/${repository}/projects/${site}`))).toEqual([404, "not_found"]);
    }
    expect(refused(await anna.delete(`${FEATURE}/github/${repository}/projects/${site}`))).toEqual([404, "not_found"]);
    expect(db.select().from(githubProjects).all()).toEqual([]);
  });

  it("go with the project", async () => {
    await connectProject();
    ok(await anna.delete(`/api/pages/${site}`));
    expect((await details(repository)).projects).toEqual([]);
    expect((await anna.put(`${FEATURE}/github/${repository}/projects/${site}`, { opened: null, merged: null })).statusCode).toBe(404);
    // And come back with it.
    ok(await anna.post(`/api/pages/${site}/restore`));
    expect((await details(repository)).projects).toMatchObject([{ id: site }]);
  });
});

describe("the last pull requests, to link one by hand", () => {
  const last = (page: string, by = anna) => by.get(`${FEATURE}/pages/${page}/pull-requests`);
  const seen = async (page: string, by = anna) => ok(await last(page, by)).pulls.map(({ number, title }: any) => [number, title]);

  it("have their titles and nothing else, without those that are linked", async () => {
    const one = await item();
    fake.pull(website, 1, { title: "Old", created_at: "2026-01-01T00:00:00Z" });
    fake.pull(website, 2, { title: "Newer", body: "A secret plan", pull: { branch: "secret-branch", draft: true } });
    fake.issue(website, 3);
    await after();
    const answer = await last(one.id, ada);
    expect(ok(answer).pulls).toEqual([
      { repository: "acme/website", number: 2, url: pull(2), title: "Newer", state: "draft" },
      { repository: "acme/website", number: 1, url: pull(1), title: "Old", state: "open" },
    ]);
    expect(answer.body).not.toContain("secret");
    await add(one.id, pull(2), ada);
    expect(await seen(one.id, ada)).toEqual([[1, "Old"]]);
  });

  it("have no title where those are hidden, not even for who hid them", async () => {
    const one = await item();
    fake.pull(website, 1, { title: "Merger with Umbrella", pull: { branch: "umbrella" }, body: "Umbrella" });
    await after();
    ok(await anna.patch(`${FEATURE}/github/${repository}`, { titles: false }));
    for (const by of [anna, ada]) {
      const answer = await last(one.id, by);
      expect(ok(answer).pulls).toMatchObject([{ number: 1, title: null }]);
      expect(answer.body).not.toMatch(/umbrella/i);
    }
  });

  it("say nothing to who can't edit the page, to guests, and with the feature off", async () => {
    const one = await item();
    await opens(41);
    ok(await anna.put(`/api/pages/${one.id}/shares`, { userId: await gus.id(), role: "editor" }));
    for (const by of [vera, gus]) expect(refused(await last(one.id, by))[0]).toBe(404);
    await turn(false);
    expect(refused(await last(one.id))[0]).toBe(404);
  });
});

describe("the pull requests of the items of a database", () => {
  const all = async (by = anna) => by.get(`${FEATURE}/databases/${parts.items}/pull-requests`);

  it("are numbers and states by item, also of those linked by hand", async () => {
    await connectProject();
    const [one, two] = [await item(), await item("B")];
    const first = await opens(41, { title: `${one.key} Secret` });
    fake.pull(website, 42);
    await after();
    await add(one.id, pull(42));
    await add(two.id, "https://example.com/pull/1");
    await settle();
    await merges(first);
    const answer = await all(vera);
    expect(ok(answer)).toEqual({
      pulls: {
        [one.id]: [
          { number: 41, state: "merged" },
          { number: 42, state: "open" },
        ],
      },
    });
  });

  it("are not for who can't read the database, and not of an item that is in the trash", async () => {
    await connectProject();
    const one = await item();
    await opens(41, { title: one.key });
    expect(refused(await all(gus))[0]).toBe(404);
    ok(await anna.put(`/api/pages/${one.id}/shares`, { userId: await gus.id(), role: "viewer" }));
    // Somebody with one item of it has that page, where the links say it, and nothing of the board.
    expect(refused(await all(gus))[0]).toBe(404);
    const id = await gus.id();
    expect(() => pullsIn(db, id, parts.items!)).toThrow();
    expect(await shown(one.id, gus)).toEqual([[one.key, "PR #41 · open"]]);
    ok(await anna.delete(`/api/pages/${one.id}`));
    expect(ok(await all())).toEqual({ pulls: {} });
  });
});
