import type { DatabaseData, SearchResult } from "@nibloft/shared";
import type { AdoptDraftInput } from "@nibloft/shared/tracker-adopt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strayNumbers } from "../src/adopt-numbers.js";
import { rowsOfKeys } from "../src/key-lookup.js";
import { addRow, adopt, comparisonOf, idOf, makeDatabase, read, start } from "./adopt-hub.js";
import { usePartialDatabases, type Client } from "./helpers.js";
import { ada, anna, app, cleo, ok, prepare, space } from "./tracker-setup-fixture.js";

// IDs when databases become a tracker: what found an item goes on finding it, nobody else gets it, and what the comparison says comes true.

beforeEach(prepare);
afterEach(() => (usePartialDatabases(false), app.close()));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let projects: DatabaseData;
let items: DatabaseData;
let web: string;
let shop: string;
const made: Record<string, string> = {};
/** Two projects, and work items with one more column. */
async function team(name: string, type: "unique_id" | "text" | "number", config = {}) {
  projects = await makeDatabase("Projects", []);
  [web, shop] = [await addRow(projects, "Website"), await addRow(projects, "Shop")];
  items = await makeDatabase("Tasks", [
    ["Status", "status"],
    ["Project", "relation", { databaseId: projects.id }, true],
    [name, type, config],
  ]);
  for (const key of Object.keys(made)) delete made[key];
}
const item = async (title: string, project: string | null = null, cells: Record<string, unknown> = {}) =>
  (made[title] = await addRow(items, title, { ...(project && { Project: [project] }), ...cells }));
const draft = (more: Partial<AdoptDraftInput> = {}): AdoptDraftInput => ({
  databases: { items: items.id, projects: projects.id },
  numbers: { on: true, from: null },
  keys: { [web]: "WEB", [shop]: "APP" },
  ...more,
});
const allKeys = () =>
  app.db.$client
    .prepare("SELECT key, page_id AS page, current FROM item_keys JOIN database_properties c ON c.id = property_id WHERE c.database_id = ?")
    .all(items.id) as {
    key: string;
    page: string | null;
    current: 0 | 1;
  }[];
/** The ID that each item shows, by its title. */
const shownIds = () => {
  const current = new Map(allKeys().flatMap(({ key, page, current }) => (current && key.includes("-") ? [[page, key]] : [])));
  return Object.fromEntries(Object.entries(made).map(([title, id]) => [title, current.get(id) ?? null]));
};

async function assistant() {
  const { token } = ok(await anna.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: false, expiresInDays: null }));
  return async (pageId: string) => {
    const answer = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_page", arguments: { pageId } } },
    });
    const body = answer.body.startsWith("{") ? answer.body : /^data: (.*)$/m.exec(answer.body)![1]!;
    const { result } = JSON.parse(body) as { result: { content: { text: string }[]; isError?: boolean } };
    const text = result.content.map((part) => part.text).join("\n");
    return result.isError ? null : (Object.entries(made).find(([title]) => text.includes(title))?.[1] ?? text);
  };
}
/** The one item that an ID names, in each way in which one is looked up; null for none. */
async function lookups(named: string, ask?: (key: string) => Promise<string | null>, who: Client = anna) {
  const key = encodeURIComponent(named);
  const byKey = await who.get(`/api/items/by-key/${key}`);
  const only = (ids: string[]) => (ids.length > 1 ? ids.join(" and ") : (ids[0] ?? null));
  const { items: linked } = ok<{ items: { page: { id: string } }[] }>(await who.get(`/api/items/by-keys?keys=${key}`));
  const { results } = ok<{ results: SearchResult[] }>(await who.get(`/api/search?q=${key}`));
  const inDatabase = who === anna ? ok(await who.get(`/api/databases/${items.id}/rows/search?q=${key}`)).rows : undefined;
  const opened = await who.get(`/api/databases/${items.id}/rows/${key}`);
  return {
    typed: byKey.statusCode === 404 ? null : only(ok(byKey).matches.map(({ id }: { id: string }) => id)),
    linked: only(linked.map(({ page }) => page.id)),
    // Those found by their ID come first; one that only begins with it isn't meant.
    searched: results.find((result) => result.key)?.id ?? null,
    opened: opened.statusCode === 200 ? opened.json().row.id : null,
    ...(inDatabase && { chosen: inDatabase[0]?.id ?? null }),
    ...(who === anna && { github: only(rowsOfKeys(app.db, items.id, idOf(items, "Project"), [named]).map(({ id }) => id)) }),
    ...(ask && { assistant: await ask(named) }),
  };
}

describe.each(["WEB", "web", "TASK", "Büro_1"])("an ID column that shows %s before its numbers", (prefix) => {
  it("goes on finding each item, in every way, and nobody gets an ID that was there", async () => {
    usePartialDatabases();
    await team("Nr", "unique_id", { prefix });
    await item("Alder", web);
    await item("Birch", shop);
    await item("Cedar");
    await item("Dogwood", web);
    await item("Elder", shop);
    await item("Fir", shop);
    await item("Gorse", web);
    ok(await anna.delete(`/api/pages/${made.Dogwood}`));
    ok(await anna.delete(`/api/pages/${made.Elder}`));
    ok(await anna.delete(`/api/pages/${made.Gorse}`));
    ok(await anna.delete(`/api/pages/${made.Gorse}/permanent`));
    // Somebody with this one item, and nothing else of the database.
    ok(await anna.put(`/api/pages/${made.Birch}/shares`, { userId: await cleo.id(), role: "viewer" }));
    const ask = await assistant();
    const ids = [1, 2, 3, 4, 5, 6, 7].map((number) => `${prefix}-${number}`);
    const all = async () => {
      const found: Record<string, unknown> = {};
      for (const id of ids) found[id] = [await lookups(id, ask), await lookups(id, undefined, cleo)];
      return found;
    };
    const before = await all();
    const birch = before[ids[1]!] as Record<string, string>[];
    for (const found of birch) expect(new Set(Object.values(found))).toEqual(new Set([made.Birch]));

    const { comparison, setup } = await adopt(draft());
    expect([setup.state, setup.failed]).toEqual(["finished", undefined]);
    expect(await all()).toEqual(before);
    const old = new Set(ids.map((id) => id.toUpperCase()));

    // What is added gets none of them, and the first is what the comparison said.
    const next = Object.fromEntries(comparison.numbers.counts.map(({ id, key, next }) => [id, `${key}-${next}`]));
    for (const [project, name] of [
      [web, "New site"],
      [shop, "New shop"],
    ] as const) {
      for (let i = 0; i < 6; i++) await item(`${name} ${i}`, project);
      expect(shownIds()[`${name} 0`], name).toBe(next[project]);
    }
    for (const [title, id] of Object.entries(shownIds())) if (title.startsWith("New")) expect(old.has(id!), `${title}: ${id}`).toBe(false);
    expect(await all()).toEqual(before);

    // Out of the trash, each is found by what it was called, and by what it is called now.
    for (const title of ["Dogwood", "Elder"]) ok(await anna.post(`/api/pages/${made[title]}/restore`));
    expect((await lookups(ids[3]!)).typed).toBe(made.Dogwood);
    expect((await lookups(ids[4]!)).typed).toBe(made.Elder);
    expect((await lookups(shownIds().Elder!)).typed).toBe(made.Elder);
    expect((await lookups(ids[6]!)).typed).toBeNull();
    const keys = allKeys().map(({ key }) => key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

it("somebody with a part of the database finds an item by an old ID of the column, and not by that of a project they can't read", async () => {
  usePartialDatabases();
  await team("Nr", "unique_id", { prefix: "TASK" });
  await item("Alder", web);
  await adopt(draft());
  expect(shownIds().Alder).toBe("WEB-1");
  ok(await anna.patch(`/api/databases/${items.id}/rows/${made.Alder}`, { values: { [idOf(items, "Project")]: [shop] } }));
  ok(await anna.put(`/api/pages/${made.Alder}/shares`, { userId: await cleo.id(), role: "viewer" }));
  const typed = async (key: string, who: Client) => (await lookups(key, undefined, who)).typed;
  expect([await typed("TASK-1", cleo), await typed("APP-1", cleo), await typed("WEB-1", cleo)]).toEqual([made.Alder, made.Alder, null]);
  expect(await typed("WEB-1", ada)).toBe(made.Alder);
});

it("nor by one that a project gave it that has the old prefix as its key", async () => {
  usePartialDatabases();
  await team("Nr", "unique_id", { prefix: "TASK" });
  await item("Alder", web);
  await adopt(draft());
  const key = idOf(await read(projects.id), "Key");
  const { row } = ok(await anna.post(`/api/databases/${projects.id}/rows`, { title: "Hidden", values: { [key]: "TASK" } }));
  await item("Birch", row.id);
  const old = shownIds().Birch!;
  expect(old).toBe("TASK-2");
  ok(await anna.patch(`/api/databases/${items.id}/rows/${made.Birch}`, { values: { [idOf(items, "Project")]: [shop] } }));
  ok(await anna.put(`/api/pages/${made.Birch}/shares`, { userId: await cleo.id(), role: "viewer" }));
  // The column never showed it: it names a project that they can't read.
  expect([(await lookups(old, undefined, cleo)).typed, (await lookups(old)).typed]).toEqual([null, made.Birch]);
});

it("a column that counted by project before gives the items back what they had", async () => {
  await team("Nr", "unique_id", { prefix: "TASK" });
  const { property: key } = ok(await anna.post(`/api/databases/${projects.id}/properties`, { name: "Code", type: "text" }));
  for (const [id, code] of [
    [web, "WEB"],
    [shop, "APP"],
  ])
    ok(await anna.patch(`/api/databases/${projects.id}/rows/${id}`, { values: { [key.id]: code } }));
  const meaning = (numberBy: unknown) => anna.put(`/api/databases/${items.id}/properties/${idOf(items, "Nr")}/meaning`, { numberBy } as never);
  ok(await meaning({ relationPropertyId: idOf(items, "Project"), keyPropertyId: key.id }));
  await item("Alder", web);
  await item("Birch", shop);
  await item("Cedar", web);
  const before = shownIds();
  expect(before).toEqual({ Alder: "WEB-1", Birch: "APP-1", Cedar: "WEB-2" });
  ok(await meaning(null));
  await item("Dogwood", web);
  const { comparison } = await adopt(draft({ keys: {} }));
  for (const [title, id] of Object.entries(before)) expect((await lookups(id!)).typed, id!).toBe(made[title]);
  const counted = comparison.numbers.counts.find(({ id }) => id === web)!;
  await item("Elder", web);
  expect(shownIds().Elder).toBe(`WEB-${counted.next}`);
  const keys = allKeys().filter(({ current }) => current);
  expect(new Set(keys.map(({ key }) => key)).size).toBe(keys.length);
});

describe("numbers in a column of texts", () => {
  it("an ID of another project stays with its item, and the next new one goes past it", async () => {
    await team("Ticket", "text");
    await item("Alder", web, { Ticket: "WEB-1" });
    await item("Birch", shop, { Ticket: "web-3" });
    await item("Cedar", null, { Ticket: "#WEB-04" });
    await item("Dogwood", web);
    await item("Elder", shop, { Ticket: "OLD-7" });
    await item("Fir", web, { Ticket: "WEB-1" });
    const { comparison } = await adopt(draft({ numbers: { on: true, from: idOf(items, "Ticket") } }));
    expect(comparison.numbers.refused.rows.map(({ title, problem }) => [title, problem])).toEqual([
      ["Birch", "project"],
      ["Elder", "project"],
      ["Fir", "twice"],
    ]);
    expect(shownIds()).toEqual({ Alder: "WEB-1", Birch: "APP-1", Cedar: null, Dogwood: "WEB-2", Elder: "APP-2", Fir: "WEB-5" });
    for (const [key, title] of Object.entries({ "WEB-1": "Alder", "WEB-3": "Birch", "WEB-4": "Cedar", "OLD-7": "Elder" }))
      expect((await lookups(key)).typed, key).toBe(made[title]);
    expect(comparison.numbers.counts.map(({ key, highest, next }) => [key, highest, next])).toEqual([
      ["WEB", 1, 6],
      ["APP", null, 3],
    ]);
    await item("New", web);
    expect(shownIds().New).toBe("WEB-6");
  });

  it("one that stands far apart is named, and left out if the owner says so: its item is still found by it", async () => {
    await team("Ticket", "number");
    await item("Alder", web, { Ticket: 3 });
    await item("Birch", web, { Ticket: 20270102 });
    await item("Cedar", web);
    await item("Dogwood", shop, { Ticket: 5 });
    const from = idOf(items, "Ticket");
    const kept = await comparisonOf(draft({ numbers: { on: true, from } }));
    const stray = { total: 1, rows: [{ id: made.Birch, title: "Birch", number: 20270102 }] };
    expect(kept.numbers.counts).toEqual([
      { id: web, title: "Website", key: "WEB", highest: 20270102, next: 20270104, stray },
      { id: shop, title: "Shop", key: "APP", highest: 5, next: 6 },
    ]);
    const { comparison } = await adopt(draft({ numbers: { on: true, from, leaveOut: [web, shop] } }));
    expect(comparison.answers.numbers).toEqual({ on: true, from, leaveOut: [web] });
    expect(comparison.numbers.counts[0]).toEqual({ id: web, title: "Website", key: "WEB", highest: 3, next: 6, stray });
    expect(shownIds()).toEqual({ Alder: "WEB-3", Birch: "WEB-4", Cedar: "WEB-5", Dogwood: "APP-5" });
    expect((await lookups("WEB-20270102")).typed).toBe(made.Birch);
    await item("New", web);
    expect(shownIds().New).toBe("WEB-6");
    // The column they came from is as it was.
    expect((await read(items.id)).rows.find(({ id }) => id === made.Birch)!.values[from]).toBe(20270102);
  });

  it("a stray number that came after the comparison stops the start", async () => {
    await team("Ticket", "number");
    await item("Alder", web, { Ticket: 3 });
    const comparison = await comparisonOf(draft({ numbers: { on: true, from: idOf(items, "Ticket") } }));
    await item("Birch", web, { Ticket: 4 });
    await item("Cedar", web, { Ticket: 999999 });
    expect((await start(comparison)).json().error).toBe("tracker_comparison_changed");
  });
});

it("a stray number of an ID column is left out in the same way", async () => {
  await team("Nr", "unique_id", { prefix: "WEB" });
  await item("Alder", web);
  app.db.$client.prepare("UPDATE id_counters SET next = 5000000 WHERE property_id = ?").run(idOf(items, "Nr"));
  await item("Birch", web);
  const { comparison } = await adopt(draft({ numbers: { on: true, from: null, leaveOut: [web] } }));
  expect(comparison.numbers.counts[0]).toMatchObject({ highest: 1, next: 3, stray: { total: 1 } });
  expect(shownIds()).toEqual({ Alder: "WEB-1", Birch: "WEB-2" });
  expect((await lookups("WEB-5000000")).typed).toBe(made.Birch);
});

it("two items that show one number: the one that was found by it keeps it, whichever is older", async () => {
  await team("Nr", "unique_id", { prefix: "WEB" });
  await item("Alder", web);
  await item("Birch", web);
  // As an import or a restored row can leave it: the older one shows the number of the other.
  const nr = idOf(items, "Nr");
  app.db.$client.prepare("DELETE FROM item_keys WHERE page_id = ?").run(made.Alder);
  app.db.$client.prepare(`UPDATE pages SET props = json_set(props, '$."${nr}"', 2) WHERE id = ?`).run(made.Alder);
  const before = await lookups("WEB-2");
  expect(before.typed).toBe(made.Birch);
  const { comparison, setup } = await adopt(draft());
  expect([setup.state, comparison.numbers.refused.rows]).toEqual(["finished", [{ id: made.Alder, title: "Alder", text: "2", problem: "taken" }]]);
  expect(shownIds()).toEqual({ Alder: "WEB-3", Birch: "WEB-2" });
  // In the search for an item to link, Alder came first before: it showed the same ID.
  expect(before.chosen).toBe(made.Alder);
  expect(await lookups("WEB-2")).toEqual({ ...before, chosen: made.Birch });
});

it("stray numbers are those far above the rest", () => {
  const cases: [number[], number[]][] = [
    [[], []],
    [[1, 2, 3], []],
    [[1, 9, 800], []],
    [[40, 300], []],
    [[40, 1000], [1000]],
    [
      [1, 2, 3, 20270102, 20270103],
      [20270102, 20270103],
    ],
    // Half of them or more: that is how they count.
    [[1, 5000, 5001, 5002], []],
    [[5000], []],
    [[99_999, 100_000], []],
    [[20270102], [20270102]],
  ];
  for (const [numbers, stray] of cases) expect(strayNumbers(numbers), numbers.join()).toEqual(stray);
});

describe("IDs of other databases in the space", () => {
  const bugs = async (prefix: string) => {
    const data = await makeDatabase("Bugs", [["No", "unique_id", { prefix }]]);
    await addRow(data, "A bug");
    return data;
  };

  it("a project isn't given a key they begin with, and one that somebody chose or wrote is refused", async () => {
    const data = await bugs("web");
    await team("Ticket", "text");
    await item("Alder", web);
    const suggested = await comparisonOf(draft({ keys: {} }));
    expect(suggested.answers.keys).toEqual({ [web]: "WEB2", [shop]: "SHO" });
    const problems = async (more: Partial<AdoptDraftInput>) => {
      const { blocked, numbers } = await comparisonOf(draft(more));
      return [blocked, numbers.projects.flatMap(({ title, problem }) => (problem ? [[title, problem]] : []))];
    };
    expect(await problems({})).toEqual([true, [["Website", "used"]]]);
    expect(await problems({ numbers: { on: false, from: null } })).toEqual([false, []]);
    // Also in the trash: it can come back.
    ok(await anna.delete(`/api/pages/${data.id}`));
    expect(await problems({})).toEqual([true, [["Website", "used"]]]);
    ok(await anna.delete(`/api/pages/${data.id}/permanent`));
    expect(await problems({})).toEqual([false, []]);
  });

  it("nor is the first project, where there are none yet", async () => {
    await bugs("TAS");
    await team("Ticket", "text");
    const databases = { items: items.id, projects: null };
    const suggested = await comparisonOf({ databases, numbers: { on: true, from: null } });
    expect([suggested.answers.project, suggested.blocked]).toEqual([{ name: "Tasks", key: "TAS2" }, false]);
    const chosen = { databases, project: { name: "Tasks", key: "TAS" } };
    const { blocked, numbers } = await comparisonOf({ ...chosen, numbers: { on: true, from: null } });
    expect([blocked, numbers.projects]).toEqual([true, [{ id: "first", title: "Tasks", key: "TAS", problem: "used" }]]);
    expect((await comparisonOf(chosen)).blocked).toBe(false);
  });

  it("an old ID of a text that is theirs isn't taken from them", async () => {
    await bugs("BUG");
    await team("Ticket", "text");
    await item("Alder", web, { Ticket: "BUG-1" });
    const before = await lookups("BUG-1");
    await adopt(draft({ numbers: { on: true, from: idOf(items, "Ticket") } }));
    expect(await lookups("BUG-1")).toEqual(before);
  });
});

it("the next number is the one that comes, with items in the trash, doubled numbers and items that get a project on the way", async () => {
  await team("Ticket", "text");
  for (let i = 1; i <= 30; i++) await item(`Item ${i}`, i % 3 ? (i % 2 ? web : shop) : null, { Ticket: i % 5 ? String((i * 7) % 23 || "") : "?" });
  for (const title of ["Item 4", "Item 9", "Item 13"]) ok(await anna.delete(`/api/pages/${made[title]}`));
  for (const defaultProject of [web]) {
    const { comparison } = await adopt(draft({ defaultProject, numbers: { on: true, from: idOf(items, "Ticket") } }));
    const now = shownIds();
    const live = Object.entries(now).filter(([title]) => !["Item 4", "Item 9", "Item 13"].includes(title));
    expect(live.filter(([, id]) => !id)).toEqual([]);
    for (const { id, key, next } of comparison.numbers.counts) {
      await item(`New ${key}`, id);
      expect(shownIds()[`New ${key}`]).toBe(`${key}-${next}`);
    }
    const texts = new Map((await read(items.id)).rows.map((row) => [row.id, row.values[idOf(items, "Ticket")]]));
    const same = live.filter(([title, id]) => texts.get(made[title]!) === id!.split("-")[1]).length;
    expect(same).toBe(comparison.numbers.kept - Object.entries(now).filter(([title, id]) => !live.some(([other]) => other === title) && id).length);
  }
});

it("an ID that two databases have shown names neither in a link, also once one of them is a tracker", async () => {
  await team("Nr", "unique_id", { prefix: "TASK" });
  await item("Alder", web);
  const bugs = await makeDatabase("Bugs", [["No", "unique_id", { prefix: "TASK" }]]);
  const bug = await addRow(bugs, "A bug");
  const linked = async () => ok<{ items: unknown[] }>(await anna.get("/api/items/by-keys?keys=TASK-1")).items;
  expect(await linked()).toEqual([]);
  await adopt(draft());
  expect(await linked()).toEqual([]);
  // Typed, both are there to choose from.
  const { matches } = ok<{ matches: { id: string }[] }>(await anna.get("/api/items/by-key/TASK-1"));
  expect(new Set(matches.map(({ id }) => id))).toEqual(new Set([made.Alder, bug]));
});

describe("an ID column and gaps in its numbers", () => {
  it("old IDs ahead of a project's numbers don't move its counter, and the settings say the number that comes", async () => {
    await team("Nr", "unique_id", { prefix: "TASK" });
    const nr = idOf(items, "Nr");
    await item("Alder", web);
    app.db.$client.prepare("UPDATE id_counters SET next = 5000 WHERE property_id = ?").run(nr);
    await item("Birch", web);
    // The project without items has the prefix as its key: TASK-1 and TASK-5000 are old IDs of others.
    const { comparison } = await adopt(draft({ keys: { [web]: "WEB", [shop]: "TASK" } }));
    const next = { said: comparison.numbers.counts.find(({ id }) => id === shop)!.next, settings: 0 };
    const preview = ok(await anna.get(`/api/databases/${items.id}/properties/${nr}/numbering`));
    next.settings = preview.projects.find(({ id }: { id: string }) => id === shop).next;
    expect(next).toEqual({ said: 2, settings: 2 });
    await item("New", shop);
    expect(shownIds().New).toBe("TASK-2");
    expect([(await lookups("TASK-1")).typed, (await lookups("TASK-5000")).typed]).toEqual([made.Alder, made.Birch]);
  });

  it("an item that gets back what it had in its project takes no new number", async () => {
    await team("Nr", "unique_id", { prefix: "TASK" });
    await item("Alder", shop);
    await item("Birch", web);
    await item("Cedar", web);
    const { property: key } = ok(await anna.post(`/api/databases/${projects.id}/properties`, { name: "Code", type: "text" }));
    for (const [id, code] of Object.entries({ [web]: "WEB", [shop]: "APP" }))
      ok(await anna.patch(`/api/databases/${projects.id}/rows/${id}`, { values: { [key.id]: code } }));
    const meaning = (numberBy: unknown) => anna.put(`/api/databases/${items.id}/properties/${idOf(items, "Nr")}/meaning`, { numberBy } as never);
    ok(await meaning({ relationPropertyId: idOf(items, "Project"), keyPropertyId: key.id }));
    expect(shownIds()).toEqual({ Alder: "APP-1", Birch: "WEB-1", Cedar: "WEB-2" });
    ok(await meaning(null));
    const { comparison } = await adopt(draft({ keys: {} }));
    // Birch shows 2 by then, which is an old ID of Cedar.
    expect(comparison.numbers.refused.rows.map(({ title, problem }) => [title, problem])).toEqual([["Birch", "taken"]]);
    expect(shownIds()).toEqual({ Alder: "APP-1", Birch: "WEB-1", Cedar: "WEB-3" });
    await item("New", web);
    expect(shownIds().New).toBe(`WEB-${comparison.numbers.counts.find(({ id }) => id === web)!.next}`);
  });
});

it("of two that claim one number, the one in the trash gives way, also if it is older", async () => {
  await team("Ticket", "text");
  await item("Alder", web, { Ticket: "5" });
  await item("Birch", web, { Ticket: "5" });
  ok(await anna.delete(`/api/pages/${made.Alder}`));
  const { comparison } = await adopt(draft({ numbers: { on: true, from: idOf(items, "Ticket") } }));
  expect([comparison.numbers.refused.total, shownIds().Birch]).toEqual([0, "WEB-5"]);
  ok(await anna.post(`/api/pages/${made.Alder}/restore`));
  expect(shownIds().Alder).toBe("WEB-6");
});
