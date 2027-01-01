import type { Notice } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { externalLinks, githubItems } from "../src/db/schema.js";
import { gitHubOf } from "../src/github.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { TOKEN, type FakeItem } from "./github-fake.js";
import {
  ada,
  add,
  after,
  anna,
  app,
  connect,
  DAY,
  db,
  details,
  fake,
  FEATURE,
  HOUR,
  links,
  MINUTE,
  ok,
  OTHER_TOKEN,
  pull,
  settle,
  space,
  turn,
  website,
} from "./github-fixture.js";
import type { Client } from "./helpers.js";
import {
  activity,
  change,
  connectProject,
  database,
  item,
  merges,
  opens,
  parts,
  project,
  pullsOf,
  repository,
  setStatus,
  statusOf,
  useGitHubTracker,
} from "./github-tracker-fixture.js";

/** What opening and merging pull requests does to the status of the items they name (github-items.ts). */

useGitHubTracker();

const RULES = { opened: "In progress", merged: "Done" };
const branch = (key: string, more = {}) => ({ pull: { branch: `${key.toLowerCase()}-login`, ...more } });
const statusLines = async (id: string) => (await activity(id)).filter((line) => line.includes("changed Status"));
const moved = (before: string, to: string) => `Boris changed Status from ${before} to ${to} · from GitHub`;

describe("opened and merged", () => {
  it("move the item, each once, with GitHub in its activity", async () => {
    await connectProject(RULES);
    const one = await item();
    const made = await opens(41, branch(one.key));
    expect(await statusOf(one.id)).toBe("In progress");
    await after();
    fake.change(made, { body: "More words", title: "Another title" });
    await after();
    await merges(made);
    expect(await statusOf(one.id)).toBe("Done");
    // Somebody opens the item again: what was merged then does nothing any more.
    await setStatus(one.id, "To do");
    fake.change(made, { body: "And more" });
    await after();
    await after(DAY);
    expect(await statusOf(one.id)).toBe("To do");
    expect(await statusLines(one.id)).toEqual(["Boris changed Status from Done to To do", moved("In progress", "Done"), moved("To do", "In progress")]);
  });

  it("do so from the title and after “fixes”, and “Refs” only links", async () => {
    await connectProject(RULES);
    const [one, two, three] = [await item(), await item("B"), await item("C")];
    fake.pull(website, 41, { title: `Login (${one.key})`, body: `Fixes ${two.key}\n\nRefs ${three.key}` });
    await after();
    expect(await Promise.all([one, two, three].map(({ id }) => statusOf(id)))).toEqual(["In progress", "In progress", "To do"]);
    expect(await pullsOf(three.id)).toEqual([41]);
    await merges(website.items[0]!);
    expect(await Promise.all([one, two, three].map(({ id }) => statusOf(id)))).toEqual(["Done", "Done", "To do"]);
  });

  it("do nothing without a rule, and one of them alone does only that", async () => {
    await connectProject({ merged: "In review" });
    const one = await item();
    const made = await opens(41, branch(one.key));
    expect(await statusOf(one.id)).toBe("To do");
    await merges(made);
    expect(await statusOf(one.id)).toBe("In review");
  });

  it("one that is opened and merged between two rounds goes straight to the end", async () => {
    await connectProject(RULES);
    const one = await item();
    fake.merge(fake.pull(website, 41, branch(one.key)));
    await after();
    expect(await statusLines(one.id)).toEqual([moved("To do", "Done")]);
  });

  it("a draft moves nothing until it is ready", async () => {
    await connectProject(RULES);
    const one = await item();
    const made = await opens(41, branch(one.key, { draft: true }));
    expect([await pullsOf(one.id), await statusOf(one.id)]).toEqual([[41], "To do"]);
    made.pull!.draft = false;
    fake.change(made, {});
    await after();
    expect(await statusOf(one.id)).toBe("In progress");
  });

  it("a key that is added later moves its item then, but not after the merge", async () => {
    await connectProject(RULES);
    const [one, two] = [await item(), await item("B")];
    const made = await opens(41, { body: `Refs ${one.key}` });
    expect(await statusOf(one.id)).toBe("To do");
    fake.change(made, { title: one.key });
    await after();
    expect(await statusOf(one.id)).toBe("In progress");
    await merges(made);
    fake.change(made, { title: `${one.key} ${two.key}` });
    await after();
    expect([await pullsOf(two.id), await statusOf(two.id)]).toEqual([[41], "To do"]);
  });

  it("one that is closed without a merge does nothing, and opened again it counts as opened", async () => {
    await connectProject(RULES);
    const one = await item();
    const made = await opens(41, branch(one.key));
    fake.change(made, { state: "closed" });
    await after();
    await setStatus(one.id, "To do");
    await after();
    expect(await statusOf(one.id)).toBe("To do");
    fake.change(made, { state: "open" });
    await after();
    expect(await statusOf(one.id)).toBe("In progress");
  });
});

it("a merge into another branch than the default one moves nothing, whatever that one is called", async () => {
  await connectProject(RULES);
  const [one, two] = [await item(), await item("B")];
  const into = await opens(41, branch(one.key, { base: "release" }));
  const trunk = await opens(42, branch(two.key));
  await merges(into, trunk);
  expect(await statusOf(one.id)).toBe("In progress");
  expect(await statusOf(two.id)).toBe("Done");
});

describe("several pull requests", () => {
  it("the item moves with the last one that is merged", async () => {
    await connectProject(RULES);
    const one = await item();
    const [first, second] = [await opens(41, branch(one.key)), await opens(42, { title: one.key })];
    await merges(first);
    expect(await statusOf(one.id)).toBe("In progress");
    await merges(second);
    expect(await statusOf(one.id)).toBe("Done");
    // Both in one round.
    const two = await item("B");
    await merges(await opens(43, branch(two.key)), await opens(44, { title: two.key }));
    expect(await statusLines(two.id)).toEqual([moved("In progress", "Done"), moved("To do", "In progress")]);
  });

  it("drafts and other repositories of the space hold it too; forks, what only refers to it, or was linked by hand, don't", async () => {
    await connectProject(RULES);
    const shop = fake.repository("acme/shop");
    fake.tokens.get(TOKEN)!.repositories.push(shop.id);
    const other = await connect({ repository: "acme/shop" });
    await connectProject({ to: other });
    await after();
    const held: [string, (key: string, number: number) => FakeItem][] = [
      ["draft", (key, number) => fake.pull(website, number, branch(key, { draft: true }))],
      ["other repository", (key, number) => fake.pull(shop, number, branch(key))],
    ];
    let number = 50;
    for (const [name, make] of held) {
      const one = await item(name);
      const [first, second] = [await opens(number++, branch(one.key)), make(one.key, number++)];
      await after();
      await merges(first);
      expect(await statusOf(one.id), name).toBe("In progress");
      fake.change(second, { state: "closed" });
    }
    const one = await item();
    const made = await opens(41, branch(one.key));
    fake.pull(website, 42, { body: `Refs ${one.key}` });
    fake.pull(website, 43);
    fake.pull(website, 44, branch(one.key, { from: 999 }));
    await after();
    await add(one.id, pull(43));
    await settle();
    expect(await pullsOf(one.id)).toEqual([41, 42, 43, 44]);
    await merges(made);
    expect(await statusOf(one.id)).toBe("Done");
  });
});

describe("of several that end between two rounds", () => {
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
  const close = (one: FakeItem, at: Date) => fake.change(one, { state: "closed", closed_at: at.toISOString().replace(/\.\d+Z$/, "Z") }, at);

  it("the last merge counts when the others were closed, name the item no more, or were merged elsewhere, in whatever order", async () => {
    await connectProject(RULES);
    const cases: [string, (others: FakeItem[], last: FakeItem) => void][] = [
      ["closed, then merged", ([one], last) => (close(one!, ago(60)), fake.merge(last, ago(30)))],
      ["merged, then closed", ([one], last) => (fake.merge(last, ago(60)), close(one!, ago(30)))],
      ["names it no more", ([one], last) => (fake.change(one!, { title: "Something else" }, ago(60)), fake.merge(last, ago(30)))],
      ["merged elsewhere", ([one], last) => ((one!.pull!.base = "release"), fake.merge(one!, ago(60)), fake.merge(last, ago(30)))],
      ["three", ([one, two], last) => (close(one!, ago(90)), fake.merge(two!, ago(60)), fake.merge(last, ago(30)))],
      ["the older one last", ([one, two], last) => (fake.merge(last, ago(90)), close(two!, ago(60)), fake.merge(one!, ago(30)))],
      // As what a fork's named before the merge isn't known later, only the order within the round helps it.
      ["closed, then a fork's merged", ([one], last) => (close(one!, ago(60)), fake.merge(last, ago(30)))],
      ["merged elsewhere, then a fork's", ([one], last) => ((one!.pull!.base = "release"), fake.merge(one!, ago(60)), fake.merge(last, ago(30)))],
      [
        "closed, opened again and merged",
        ([one, two], last) => (close(two!, ago(90)), close(one!, ago(80)), fake.merge(one!, ago(40)), fake.merge(last, ago(30))),
      ],
    ];
    let number = 41;
    for (const [name, happens] of cases) {
      const one = await item(name);
      const pulls = [];
      for (let i = 0; i < 3; i++) pulls.push(await opens(number++, { title: one.key, ...(i === 2 && name.includes("fork") && { pull: { from: 999 } }) }));
      if (!/three|older|again/.test(name)) close(pulls.splice(1, 1)[0]!, ago(1));
      await after();
      expect(await statusOf(one.id), name).toBe("In progress");
      happens(pulls.slice(0, -1), pulls.at(-1)!);
      await after();
      expect(await statusOf(one.id), name).toBe("Done");
      expect(await statusLines(one.id), name).toHaveLength(2);
    }
  });

  it("one that is open again holds it", async () => {
    await connectProject(RULES);
    const one = await item();
    const [first, second] = [await opens(41, branch(one.key)), await opens(42, { title: one.key })];
    close(first, ago(90));
    fake.change(first, { state: "open", closed_at: null }, ago(60));
    fake.merge(second, ago(30));
    await after();
    expect(await statusOf(one.id)).toBe("In progress");
  });

  describe("in two repositories, each of which is asked at its own time", () => {
    let shop: ReturnType<typeof fake.repository>;
    let other: string;
    const ask = async (id: string) => {
      await gitHubOf(app).ask(id, new AbortController().signal);
      await settle();
    };
    /** One in each, with the merge heard of first. */
    async function two(happens: (here: FakeItem, there: FakeItem) => void, more = {}) {
      const one = await item();
      const here = await opens(fake.repositories.flatMap(({ items }) => items).length + 41, { title: one.key, ...more });
      const there = await opens(fake.repositories.flatMap(({ items }) => items).length + 41, { title: one.key }, shop);
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      happens(here, there);
      await ask(repository);
      const before = await statusOf(one.id);
      await ask(other);
      return [before, await statusOf(one.id)];
    }
    beforeEach(async () => {
      shop = fake.repository("acme/shop");
      fake.tokens.get(TOKEN)!.repositories.push(shop.id);
      other = await connect({ repository: "acme/shop" });
      await connectProject(RULES);
      await connectProject({ to: other, opened: "In progress", merged: "In review" });
      await after();
    });

    it("a merge counts when it turns out that the other one had ended before, by the rule of where it was merged", async () => {
      const closed = await two((here, there) => (close(there, ago(60)), fake.merge(here, ago(30))));
      expect(closed).toEqual(["In progress", "Done"]);
      const renamed = await two((here, there) => (fake.change(there, { title: "Something else" }, ago(60)), fake.merge(here, ago(30))));
      expect(renamed).toEqual(["In progress", "Done"]);
    });

    it("but not when that one was open at the merge, still is, or the merge went elsewhere", async () => {
      expect(await two((here, there) => (fake.merge(here, ago(60)), close(there, ago(30))))).toEqual(["In progress", "In progress"]);
      expect(await two((here, there) => (fake.change(there, { body: "More" }, ago(60)), fake.merge(here, ago(30))))).toEqual(["In progress", "In progress"]);
      const elsewhere = await two((here, there) => (close(there, ago(60)), fake.merge(here, ago(30))), { pull: { base: "release" } });
      expect(elsewhere).toEqual(["In progress", "In progress"]);
    });

    it("nor when a third one is open, or the merged one is from a fork, whose writer could have named the item just before", async () => {
      const closed = (here: FakeItem, there: FakeItem) => (close(there, ago(60)), fake.merge(here, ago(30)));
      const third = await two((here, there) => {
        closed(here, there);
        fake.pull(website, 90, { title: here.title });
      });
      expect(third).toEqual(["In progress", "In progress"]);
      expect(await two(closed, { pull: { from: 999 } })).toEqual(["In progress", "In progress"]);
    });

    it("nor when the merge was over a week ago, or before its repository was connected", async () => {
      const [one, two] = [await item(), await item("B")];
      const here = await opens(41, { title: one.key });
      const there = [await opens(1, { title: one.key }, shop), await opens(2, { title: two.key }, shop)];
      // The token of the one can't read it for nine days.
      fake.before = (path) => (path.includes("shop") || path.includes(`/${shop.id}`) ? { status: 401, body: {} } : undefined);
      close(there[0]!, new Date(Date.now() + MINUTE));
      await after();
      fake.merge(here);
      await after(9 * DAY);
      fake.before = undefined;
      fake.tokens.set(OTHER_TOKEN, { repositories: [shop.id], pulls: true, issues: true });
      ok(await anna.patch(`${FEATURE}/github/${other}`, { token: OTHER_TOKEN }));
      await settle();
      await after();
      expect(await statusOf(one.id)).toBe("In progress");

      const third = fake.repository("acme/third");
      fake.tokens.get(TOKEN)!.repositories.push(third.id);
      fake.before = (path) => (path.includes("shop") || path.includes(`/${shop.id}`) ? { status: 502, body: {} } : undefined);
      close(there[1]!, ago(60));
      fake.merge(fake.pull(third, 5, { title: two.key }), ago(30));
      await connectProject({ to: await connect({ repository: "acme/third" }), ...RULES });
      await after();
      fake.before = undefined;
      await after(30 * MINUTE);
      expect([await pullsOf(two.id), await statusOf(two.id)]).toEqual([[2, 5], "In progress"]);
      expect(db.select().from(githubItems).where(eq(githubItems.number, 2)).all()).toMatchObject([{ open: false }]);
    });
  });
});

it("“Revert” on GitHub sets nothing to done again", async () => {
  await connectProject(RULES);
  const one = await item();
  const made = await opens(41, { title: `${one.key} Fix the login`, pull: { branch: `ada/${one.key.toLowerCase()}-login` } });
  await merges(made);
  await setStatus(one.id, "To do");
  const back = await opens(42, { title: `Revert "${made.title}"`, pull: { branch: `revert-41-${made.pull!.branch}` } });
  expect([await pullsOf(one.id), await statusOf(one.id)]).toEqual([[41, 42], "To do"]);
  await merges(back);
  expect(await statusOf(one.id)).toBe("To do");
});

it("counts the links that are plain for a moment after titles were hidden", async () => {
  await connectProject(RULES);
  const one = await item();
  const [first, second] = [await opens(41, branch(one.key)), await opens(42, { title: one.key })];
  // As they are between the change and the next look at them.
  const plain = () => db.update(externalLinks).set({ provider: null, reference: null, kind: null, state: null }).run();
  plain();
  expect(ok(await anna.get(`${FEATURE}/pages/${one.id}/pull-requests`)).pulls).toEqual([]);
  await merges(first);
  expect(await statusOf(one.id)).toBe("In progress");
  plain();
  await merges(second);
  expect(await statusOf(one.id)).toBe("Done");
});

describe("an item only goes forward", () => {
  it("by category, and within one in the order of its statuses", async () => {
    await connectProject({ opened: "In progress", merged: "In review" });
    const cases = [
      ["Backlog", "In progress", "In review"],
      ["In review", "In review", "In review"],
      ["Done", "Done", "Done"],
      ["Cancelled", "Cancelled", "Cancelled"],
      [null, "In progress", "In review"],
    ] as const;
    for (const [i, [from, opened, merged]] of cases.entries()) {
      const one = await item(`Item ${i}`, from);
      const made = await opens(41 + i, branch(one.key));
      expect(await statusOf(one.id), `${from} opened`).toBe(opened);
      await merges(made);
      expect(await statusOf(one.id), `${from} merged`).toBe(merged);
    }
  });

  it("and stays where it is when the status of the rule was deleted, or means something else now", async () => {
    await connectProject(RULES);
    const one = await item();
    const data = await database();
    const status = data.properties.find(({ name }) => name === "Status")!;
    const write = async (options: unknown[]) =>
      ok(await anna.patch(`/api/databases/${parts.items}/properties/${status.id}`, { config: { ...status.config, options } }));
    await write(status.config.options!.filter(({ name }) => name !== "In progress"));
    const made = await opens(41, branch(one.key));
    expect([await pullsOf(one.id), await statusOf(one.id)]).toEqual([[41], "To do"]);
    // Or stands for given up by now.
    await write(status.config.options!.map((option) => (option.name === "Done" ? { ...option, group: "cancelled" } : option)));
    await merges(made);
    expect(await statusOf(one.id)).toBe("To do");
    expect((await details(repository)).problem).toBeNull();
  });

  it("by the rule of the project it is in now, and of none when that one isn't listed", async () => {
    await connectProject(RULES);
    const [shop, sea] = [await project("Shop", "APP"), await project("Sea", "SEA")];
    await connectProject({ of: shop, opened: "In review" });
    const [one, two] = [await item(), await item("B")];
    ok(await change(one.id, { Project: [shop] }));
    ok(await change(two.id, { Project: [sea] }));
    await opens(41, { title: `${one.key} ${two.key}` });
    expect([await statusOf(one.id), await statusOf(two.id)]).toEqual(["In review", "To do"]);
    expect(await pullsOf(two.id)).toEqual([41]);
  });
});

describe("what happened before", () => {
  it("the repository was connected moves nothing, and what happens afterwards to the same pull request does", async () => {
    const shop = fake.repository("acme/shop");
    fake.tokens.get(TOKEN)!.repositories.push(shop.id);
    const [one, two] = [await item(), await item("B")];
    const opened = fake.pull(shop, 1, branch(one.key));
    fake.merge(fake.pull(shop, 2, branch(two.key)));
    // The project is listed before the first look is over: GitHub doesn't answer yet.
    let lists = 0;
    fake.before = (path) => (path.includes("/pulls") && lists++ ? { status: 502, body: {} } : undefined);
    const other = await connect({ repository: "acme/shop" });
    await connectProject({ to: other, ...RULES });
    expect(await pullsOf(one.id)).toEqual([]);
    fake.before = undefined;
    for (let i = 0; i < 4; i++) await after(20 * MINUTE);
    expect([await pullsOf(one.id), await pullsOf(two.id)]).toEqual([[1], [2]]);
    expect([await statusOf(one.id), await statusOf(two.id)]).toEqual(["To do", "To do"]);
    await merges(opened);
    expect(await statusOf(one.id)).toBe("Done");
  });

  it("moves nothing when it is only found later, such as an old one that somebody writes something in", async () => {
    await connectProject(RULES);
    const one = await item();
    const made = fake.pull(website, 41, { ...branch(one.key), updated_at: "2027-01-08T10:00:00Z" });
    fake.merge(made, new Date("2027-01-08T12:00:00Z"));
    fake.change(made, { body: "Thanks!" });
    await after();
    expect([await pullsOf(one.id), await statusOf(one.id)]).toEqual([[41], "To do"]);
  });

  it("is news for a week: an old merge that is only heard of now moves nothing", async () => {
    await connectProject(RULES);
    const [one, two] = [await item(), await item("B")];
    const [first, second] = [await opens(41, branch(one.key)), await opens(42, branch(two.key))];
    // The token ends, and a new one comes after nine days.
    fake.tokens.get(TOKEN)!.over = true;
    fake.merge(first);
    await after(6 * DAY);
    fake.merge(second);
    await after(3 * DAY);
    fake.tokens.set(OTHER_TOKEN, { repositories: [website.id], pulls: true, issues: true });
    ok(await anna.patch(`${FEATURE}/github/${repository}`, { token: OTHER_TOKEN }));
    await settle();
    await after();
    expect([await statusOf(one.id), await statusOf(two.id)]).toEqual(["In progress", "Done"]);
  });
});

describe("a pull request from a fork", () => {
  it("moves nothing when it is opened, and when it is merged only what it named before", async () => {
    await connectProject(RULES);
    const [one, two, three] = [await item(), await item("B"), await item("C")];
    const made = await opens(41, { title: one.key, pull: { from: 999 } });
    expect([await pullsOf(one.id), await statusOf(one.id)]).toEqual([[41], "To do"]);
    // Its writer adds a key just before the merge.
    fake.change(made, { title: `${one.key} ${two.key}` });
    await merges(made);
    expect([await statusOf(one.id), await statusOf(two.id)]).toEqual(["Done", "To do"]);
    // Never seen before.
    fake.merge(fake.pull(website, 42, { title: three.key, pull: { from: null } }));
    await after();
    expect([await pullsOf(three.id), await statusOf(three.id)]).toEqual([[42], "To do"]);
  });
});

describe("the rights of the person whose token it is", () => {
  const raw = async (by: Client) => {
    await settle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    await settle();
    const { groups } = ok(await by.get("/api/notices?list=open"));
    return groups.flatMap((group: { notices: Notice[] }) => group.notices) as Notice[];
  };

  it("are asked at the moment of the change: who may only read by now moves nothing, and nobody is told", async () => {
    // Ada owns the space too, and connects with a token of hers.
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "owner" }));
    fake.tokens.set(OTHER_TOKEN, { repositories: [website.id], pulls: true, issues: true });
    ok(await ada.patch(`${FEATURE}/github/${repository}`, { token: OTHER_TOKEN }));
    await settle();
    await connectProject(RULES);
    const one = await item();
    const made = await opens(41, branch(one.key));
    expect((await activity(one.id))[0]).toBe("Ada changed Status from To do to In progress · from GitHub");
    ok(await anna.put(`/api/workspaces/${space}/members`, { userId: await ada.id(), role: "viewer" }));
    const two = await item("B");
    fake.pull(website, 42, branch(two.key));
    await merges(made);
    expect([await statusOf(one.id), await statusOf(two.id)]).toEqual(["In progress", "To do"]);
    expect(await pullsOf(two.id)).toEqual([]);
  });

  it("a locked item stays, and the others go on", async () => {
    await connectProject(RULES);
    const [one, two] = [await item(), await item("B")];
    const made = await opens(41, { title: `${one.key} ${two.key}` });
    ok(await anna.patch(`/api/pages/${one.id}`, { locked: true }));
    await merges(made);
    expect([await statusOf(one.id), await statusOf(two.id)]).toEqual(["In progress", "Done"]);
  });

  it("an item that the pull request was unlinked from is left alone", async () => {
    await connectProject(RULES);
    const one = await item();
    const made = await opens(41, branch(one.key));
    const [link] = await links(one.id);
    ok(await anna.delete(`/api/pages/${one.id}/web-links/${link!.id}`));
    await merges(made);
    expect(await statusOf(one.id)).toBe("In progress");
  });

  it("those concerned are told of the change, also the person whose token it is, and nobody is named", async () => {
    await connectProject(RULES);
    const [one, two] = [await item(), await item("B")];
    ok(await change(one.id, { Assignee: [await ada.id()] }));
    ok(await change(two.id, { Assignee: [await anna.id()] }));
    await opens(41, { title: one.key });
    // And not only in the regular rounds: a link by hand has this one asked about at once.
    fake.pull(website, 42, { title: two.key });
    await add(two.id, pull(42));
    await settle();
    expect(await statusOf(two.id)).toBe("In progress");
    for (const by of [ada, anna]) {
      const told = (await raw(by)).filter(({ status }) => status);
      const notice = { kind: "status", actorName: null, automatic: true, status: { before: { name: "To do" }, after: { name: "In progress" } } };
      // Anna made both, so she watches both.
      expect(told).toMatchObject(by === ada ? [notice] : [notice, notice]);
    }
  });
});

it("an automation that waits for the status hears of it, once", async () => {
  await connectProject(RULES);
  const data = await database();
  const status = data.properties.find(({ name }) => name === "Status")!;
  ok(
    await anna.post(`/api/databases/${parts.items}/automations`, {
      trigger: { type: "property_changed", propertyId: status.id, to: "Done" },
      steps: [{ type: "add_row", databaseId: parts.projects, values: {} }],
    }),
  );
  const had = (await database(parts.projects)).rows.length;
  const one = await item();
  await merges(await opens(41, branch(one.key)));
  await app.automations.idle();
  await after();
  await app.automations.idle();
  expect(await statusOf(one.id)).toBe("Done");
  expect((await database(parts.projects)).rows.length).toBe(had + 1);
});

it("with the feature off nothing moves, and switched on again what is new does", async () => {
  await connectProject(RULES);
  const one = await item();
  await turn(false);
  fake.pull(website, 41, branch(one.key));
  await after(HOUR);
  expect(await pullsOf(one.id)).toEqual([]);
  expect(db.select().from(githubItems).where(eq(githubItems.number, 41)).all()).toEqual([]);
  await turn(true);
  await after();
  expect([await pullsOf(one.id), await statusOf(one.id)]).toEqual([[41], "In progress"]);
});
