import { randomBytes, randomUUID } from "node:crypto";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mobileCommandResultsSchema, mobileRowActivitySchema, type ButtonConfigInput, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import type { ActivityFilter, ActivityPage } from "@nibloft/shared/activity";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { newOperation } from "../src/change-context.js";
import { recordChanges } from "../src/row-changes.js";
import { told } from "./activity-text.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** What the activity list of an item says, in words. Who may see what of it is in `project-leaks.test.ts`. */

const NOW = "2026-11-02T10:00";
let app: FastifyInstance;
let boris: Client;
let ada: Client;
let adaId: string;
let space: string;
let items: string;
let projects: string;
let title: string;
const column = {} as Record<"status" | "labels" | "note" | "done" | "when" | "estimate" | "who" | "project" | "twin", string>;

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const newDatabase = async (name: string) => ok(await boris.post("/api/databases", { workspaceId: space, title: name })).database as DatabaseData;
const addColumn = async (name: string, type: string, config = {}, id = items, twoWay = false) =>
  ok(await boris.post(url("/properties", id), { name, type, config, twoWay })).property as DatabaseProperty;
const add = async (name: string, values: Record<string, unknown> = {}, id = items) =>
  ok(await boris.post(url("/rows", id), { title: name, values })).row.id as string;
const edit = async (row: string, values: Record<string, unknown>, by = boris, id = items) => ok(await by.patch(url(`/rows/${row}`, id), { values }));
const raw = () => app.db.$client;
const options = (...names: string[]) => ({ options: names.map((name) => ({ id: name.toLowerCase(), name })) });

const activity = async (row: string, { by = boris, filter, cursor }: { by?: Client; filter?: ActivityFilter; cursor?: string } = {}) => {
  const page = ok<ActivityPage>(await by.get(`/api/pages/${row}/activity?${new URLSearchParams({ ...(filter && { filter }), ...(cursor && { cursor }) }).toString()}`));
  // An iPad knows everything that is told here.
  expect(mobileRowActivitySchema.parse(page)).toEqual(page);
  return page;
};
/** What `write` added to the list of a row, newest first. */
async function added(row: string, write: () => unknown, by?: Client) {
  const before = new Set((await activity(row, { by })).entries.map(({ id }) => id));
  await write();
  await app.automations.idle();
  return (await activity(row, { by })).entries.filter(({ id }) => !before.has(id)).map(told);
}

beforeAll(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  ada = await inviteUser(app, boris, { name: "Ada", email: "ada@example.test", password: "ada-passphrase" });
  adaId = await ada.id();
  const made = await newDatabase("Items");
  items = made.id;
  title = made.properties.find((p) => p.type === "title")!.id;
  projects = (await newDatabase("Projects")).id;
  column.status = (await addColumn("Status", "select", options("Open", "Closed"))).id;
  column.labels = (await addColumn("Labels", "multi_select", options("Web", "Api", "Docs"))).id;
  column.note = (await addColumn("Note", "text")).id;
  column.done = (await addColumn("Done", "checkbox")).id;
  column.when = (await addColumn("When", "date")).id;
  column.estimate = (await addColumn("Estimate", "number")).id;
  column.who = (await addColumn("Assignee", "person")).id;
  const project = await addColumn("Project", "relation", { databaseId: projects }, items, true);
  column.project = project.id;
  column.twin = project.config.twinPropertyId!;
  for (const id of [items, projects]) ok(await boris.put(`/api/pages/${id}/shares`, { userId: adaId, role: "editor" }));
});
afterAll(() => app.close());

const uuid = () => {
  const clock = Date.now().toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
};
async function device() {
  const anon = new Client(app);
  const headers = bearer((await signInDevice(anon, boris)).access_token);
  const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark;
  return async (type: string, payload: { id: string } & Record<string, unknown>, field?: string) => {
    const base = field
      ? { [field]: ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?id=${payload.id}`, undefined, headers)).fields[field].revision }
      : {};
    const answer = await anon.post("/api/mobile/v1/commands", { incarnation, commands: [{ id: uuid(), type, payload, base, dependsOn: [] }] }, headers);
    expect(mobileCommandResultsSchema.parse(ok(answer)).outcomes, answer.body).toMatchObject([{ outcome: "applied" }]);
  };
}
const newToken = async () =>
  ok(await boris.post("/api/tokens", { name: "Helper", workspaceIds: [space], readOnly: false, expiresInDays: null })).token as string;

describe("a change of a cell", () => {
  it("says who changed what from what to what, by the kind of column", async () => {
    const row = await add("A", { [column.status]: "open" });
    const change = (values: Record<string, unknown>, by = boris) => added(row, () => edit(row, values, by));
    expect(await change({ [column.status]: "closed" }, ada)).toEqual(["Ada changed Status from Open to Closed"]);
    expect(await change({ [column.status]: null })).toEqual(["Boris cleared Status (was Closed)"]);
    expect(await change({ [column.labels]: ["web"] })).toEqual(["Boris added Web to Labels"]);
    expect(await change({ [column.labels]: ["api", "docs"] })).toEqual(["Boris changed Labels: added Api, Docs, removed Web"]);
    expect(await change({ [column.labels]: [] })).toEqual(["Boris removed Api, Docs from Labels"]);
    expect(await change({ [column.note]: "Hello" })).toEqual(["Boris set Note to Hello"]);
    expect(await change({ [column.done]: true })).toEqual(["Boris ticked Done"]);
    expect(await change({ [column.done]: false })).toEqual(["Boris unticked Done"]);
    expect(await change({ [column.estimate]: 5 })).toEqual(["Boris set Estimate to 5"]);
    expect(await change({ [column.when]: { start: "2026-12-01", end: "2026-12-04" } })).toEqual(["Boris set When to 2026-12-01–2026-12-04"]);
    expect(await change({ [column.who]: [adaId] })).toEqual(["Boris added Ada to Assignee"]);
  });

  it("of a status gives each option with its category, whichever it is", async () => {
    const of = (id: string, name: string, group: string) => ({ id, name, color: "gray", group });
    const state = (await addColumn("State", "status", { options: [of("later", "Later", "backlog"), of("dropped", "Dropped", "cancelled")] })).id;
    const row = await add("A", { [state]: "later" });
    expect(await added(row, () => edit(row, { [state]: "dropped" }))).toEqual(["Boris changed State from Later to Dropped"]);
    expect((await activity(row)).entries[0]).toMatchObject({
      cells: [{ change: { before: [{ option: { name: "Later", group: "backlog" } }], after: [{ option: { name: "Dropped", group: "cancelled" } }] } }],
    });
    ok(await boris.delete(url(`/properties/${state}`)));
  });

  it("is one entry with a list when several were changed together, in the order of the columns", async () => {
    const row = await add("A", { [column.status]: "open" });
    expect(await added(row, () => edit(row, { [column.estimate]: 3, [column.done]: true, [column.status]: "closed" }))).toEqual([
      "Boris changed 3 properties\n  Status: Open → Closed\n  Done: ticked\n  Estimate: 3",
    ]);
  });

  it("of the title is a new name, from the table or the page", async () => {
    const row = await add("One");
    expect(await added(row, async () => ok(await boris.patch(url(`/rows/${row}`), { title: "Two" })))).toEqual(["Boris renamed this item from One to Two"]);
    expect(await added(row, async () => ok(await ada.patch(`/api/pages/${row}`, { title: "Three" })))).toEqual(["Ada renamed this item from Two to Three"]);
  });

  it("from the iPad, the API, an agent, a button and an automation says so", async () => {
    const button = (await addColumn("Close", "button", { button: { label: "Close", steps: [{ type: "update_row", values: { [column.status]: "closed" } }] } }))
      .id;
    const row = await add("A", { [column.status]: "open" });
    const send = await device();
    expect(await added(row, () => send("row.setCells", { id: row, databaseId: items, values: { [column.status]: "closed" } }, `p:${column.status}`))).toEqual([
      "Boris changed Status from Open to Closed · on the iPad",
    ]);
    expect(await added(row, () => send("page.rename", { id: row, title: "B" }, "title"))).toEqual(["Boris renamed this item from A to B · on the iPad"]);

    const token = await newToken();
    const anon = new Client(app);
    const api = async () => ok(await anon.request("PATCH", url(`/rows/${row}`), { values: { [column.status]: "open" } }, bearer(token)));
    expect(await added(row, api)).toEqual(["Boris changed Status from Closed to Open · via Helper"]);

    const base = app.server.listening ? app.listeningOrigin : await app.listen({ port: 0, host: "127.0.0.1" });
    const client = new McpClient({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: bearer(token) } }));
    const agent = () => client.callTool({ name: "update_database_row", arguments: { rowId: row, databaseId: items, values: { Note: "By an agent" } } });
    expect(await added(row, agent)).toEqual(["Boris set Note to By an agent · via Helper"]);
    await client.close();

    const { id } = ok(
      await boris.post(url("/automations"), {
        name: "Closed",
        trigger: { type: "property_changed", propertyId: column.status },
        steps: [{ type: "update_row", values: { [column.note]: "Seen" } }],
      }),
    ).automation;
    const press = async () =>
      ok(await ada.post("/api/buttons/run", { now: NOW, source: { kind: "column", databaseId: items, propertyId: button, rowId: row } }));
    expect(await added(row, press)).toEqual([
      "Automation “Closed” changed Note from By an agent to Seen · on behalf of Boris",
      "Ada changed Status from Open to Closed · with the button “Close”",
    ]);
    ok(await boris.delete(`/api/automations/${id}`));
    // A name that is gone isn't asked for.
    expect((await activity(row)).entries.map(told)[0]).toBe("An automation changed Note from By an agent to Seen · on behalf of Boris");
  });

  it("on the other side of a relation names the item, and dates that moved along say why", async () => {
    const [big, small] = [await add("Big", {}, projects), await add("Small", {}, projects)];
    const row = await add("A");
    expect(await added(big, () => edit(row, { [column.project]: [big] }))).toEqual(["Boris linked A with this item, under Items"]);
    expect(await added(big, () => edit(row, { [column.project]: [small] }))).toEqual(["Boris removed the link with A, under Items"]);
    expect((await activity(row)).entries.map(told).slice(0, 2)).toEqual(["Boris changed Project: added Small, removed Big", "Boris added Big to Project"]);

    const { properties } = ok(await boris.put(url("/structure"), { subItems: false, dependencies: true }));
    const role = (name: string) => (properties as DatabaseProperty[]).find((p) => p.config.role === name)!;
    ok(await boris.patch(url(`/properties/${role("blocks").id}`), { config: { ...role("blocks").config, shiftDependents: true } }));
    const before = await add("Before", { [column.when]: { start: "2026-12-01", end: "2026-12-04" } });
    const after = await add("After", { [column.when]: { start: "2026-12-07", end: null }, [role("blockedBy").id]: [before] });
    expect(await added(after, () => edit(before, { [column.when]: { start: "2026-12-02", end: "2026-12-07" } }))).toEqual([
      "Boris moved an item this one waits for, so When went from 2026-12-07 to 2026-12-10",
    ]);
  });

  it("of a long text says only that it changed, by whom and when", async () => {
    const row = await add("A");
    const lines = await added(row, () => {
      for (let i = 0; i < 10; i++)
        recordChanges(app.db, newOperation("web", adaId), () => {
          raw()
            .prepare("UPDATE pages SET props = json_object(?, ?) WHERE id = ?")
            .run(column.note, `${i}${"x".repeat(20_000 + i)}`, row);
        });
    });
    expect(lines).toEqual(Array<string>(10).fill("Ada changed Note"));
    expect((await boris.get(`/api/pages/${row}/activity`)).body).not.toContain("xxx");
  });

  it("that nobody announced has no person", async () => {
    const row = await add("A", { [column.status]: "open" });
    const byHand = (props: object) => () => void raw().prepare("UPDATE pages SET props = ? WHERE id = ?").run(JSON.stringify(props), row);
    expect(await added(row, byHand({ [column.status]: "closed", gone: "x" }))).toEqual(["This item was changed\n  Status: Open → Closed"]);
    // Nothing but a column nobody knows any more: no entry.
    expect(await added(row, byHand({ [column.status]: "closed" }))).toEqual([]);
  });
});

describe("a column that changes", () => {
  it("another type, a deleted option and a deleted column name what was there", async () => {
    const [size, tags] = [(await addColumn("Size", "text")).id, (await addColumn("Tags", "multi_select", options("Red", "Blue"))).id];
    const row = await add("A", { [size]: "12", [tags]: ["red", "blue"] });
    const patch = (id: string, change: object) => async () => ok(await boris.patch(url(`/properties/${id}`), change));
    expect(await added(row, patch(size, { type: "number" }))).toEqual(["Boris changed the type of Size: 12 became 12"]);
    expect(await added(row, patch(tags, { config: options("Blue") }))).toEqual(["Boris deleted the option Red of Tags"]);
    for (const id of [size, tags]) ok(await boris.delete(url(`/properties/${id}`)));
    // What was said before stays said, now under the names they had.
    expect((await activity(row)).entries.map(told)).toEqual([
      "Boris deleted the column Tags (was Blue)",
      "Boris deleted the column Size (was 12)",
      "Boris deleted the option Red of Tags",
      "Boris changed the type of Size: 12 became 12",
      "Boris created this item",
    ]);
  });
});

/** Every type whose values become others, with a value, and how that value reads. The types of one line keep each other's values as they are. */
const KEPT_ALIKE = [
  ["text", "url", "email", "phone"],
  ["number", "currency", "percent"],
  ["select", "status"],
];
const VALUES: Record<string, [value: unknown, said: string, config?: object]> = {
  text: ["12", "12"],
  url: ["https://example.test", "https://example.test"],
  email: ["ada@example.test", "ada@example.test"],
  phone: ["+36 1", "+36 1"],
  number: [12, "12"],
  currency: [12, "12"],
  percent: [12, "12"],
  date: [{ start: "2026-12-01", end: null }, "2026-12-01"],
  select: ["red", "Red", options("Red")],
  status: ["red", "Red", options("Red")],
  multi_select: [["red", "blue"], "Red, Blue", options("Red", "Blue")],
  checkbox: [true, "ticked"],
  person: [[], "Ada"],
};
/** How a value reads that the server stored under the new type. Null: there is none. */
const reads = (value: unknown, names: Map<string, string>): string | null => {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map((one) => reads(one, names)).join(", ") || null;
  if (typeof value === "boolean") return value ? "ticked" : "not ticked";
  if (typeof value === "object") return (value as { start: string }).start;
  return names.get(String(value)) ?? String(value);
};

describe("a column of another type", () => {
  it.each(Object.keys(VALUES))("from %s: says what it was and what became of it, and never that somebody took it out", async (from) => {
    const [value, said, config = {}] = VALUES[from]!;
    let lost = 0;
    for (const to of Object.keys(VALUES)) {
      if (to === from) continue;
      const { id } = await addColumn("Column", from, config);
      const row = await add("A", { [id]: from === "person" ? [adaId] : value });
      const lines = await added(row, async () => ok(await boris.patch(url(`/properties/${id}`), { type: to })));
      const props = JSON.parse(raw().prepare("SELECT props FROM pages WHERE id = ?").pluck().get(row) as string) as Record<string, unknown>;
      const names = raw().prepare("SELECT config FROM database_properties WHERE id = ?").pluck().get(id) as string;
      const after = reads(props[id], new Map(((JSON.parse(names).options ?? []) as { id: string; name: string }[]).map((option) => [option.id, option.name])));
      if (after === null) lost++;
      if (KEPT_ALIKE.some((alike) => alike.includes(from) && alike.includes(to))) expect(lines, to).toEqual([]);
      else if (after === null) expect(lines, to).toEqual([`Boris changed the type of Column, which emptied it (was ${said})`]);
      else expect(lines, to).toEqual([`Boris changed the type of Column: ${said} became ${after}`]);
      ok(await boris.delete(url(`/properties/${id}`)));
    }
    expect(lost).toBeGreaterThan(0);
  });
});

describe("an item", () => {
  it("made, put in the trash and restored", async () => {
    const row = await add("A");
    expect((await activity(row)).entries.map(told)).toEqual(["Boris created this item"]);
    ok(await ada.post(url("/rows/delete"), { ids: [row] }));
    expect((await boris.get(`/api/pages/${row}/activity`)).statusCode).toBe(404);
    ok(await boris.post(`/api/pages/${row}/restore`));
    expect((await activity(row)).entries.map(told)).toEqual([
      "Boris restored this item from the trash",
      "Ada moved this item to the trash",
      "Boris created this item",
    ]);
  });

  it("that came by an import, as a copy, through a form or from a template", async () => {
    const name = raw().prepare("SELECT name FROM database_properties WHERE id = ?").pluck().get(title);
    ok(await boris.post(url("/import"), { csv: `${name}\nFrom a file`, createColumns: false }));
    const named = (it: string) => raw().prepare("SELECT id FROM pages WHERE title = ? ORDER BY created_at DESC LIMIT 1").pluck().get(it) as string;
    expect((await activity(named("From a file"))).entries.map(told)).toEqual(["Boris imported this item"]);

    const original = await add("Original");
    const copy = ok(await ada.post(url(`/rows/${original}/duplicate`))).row.id as string;
    expect((await activity(copy)).entries.map(told)).toEqual(["Ada created this item as a copy"]);

    const config: ButtonConfigInput = {
      label: "Send",
      form: { fields: [{ id: "f1", label: "Idea", type: "text", required: true }] },
      steps: [{ type: "add_row", databaseId: items, values: { [title]: "{{form.Idea}}" } }],
    };
    const page = await boris.createPage(space, "Buttons");
    ok(await boris.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config } }] } }));
    const { link } = ok(await boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", publish: config }));
    const anon = new Client(app);
    const { revision } = ok(await anon.get(`/api/forms/${link.token}`));
    ok(await anon.post(`/api/forms/${link.token}`, { now: NOW, revision, form: { f1: "Picnic" } }));
    expect((await activity(named("Picnic"))).entries.map(told)).toEqual(["This item came in through a form"]);

    const template = ok(await boris.post(url("/templates"))).template.id as string;
    // A template is no item yet: nothing is recorded of it.
    expect(await activity(template)).toEqual({ entries: [], next: null, unrecorded: false });
    const daily = {
      frequency: "daily",
      interval: 1,
      weekdays: [],
      monthDay: 1,
      time: "08:00",
      timeZone: "Europe/Paris",
      startDate: "2026-01-01",
      parentId: null,
    };
    ok(await boris.patch(`/api/pages/${template}`, { title: "Every day" }));
    const due = new Date(ok(await boris.put(`/api/pages/${template}/recurrence`, daily)).recurrence.nextRunAt);
    await app.recurrences.tick(new Date(due.getTime() + 60_000));
    const made = raw().prepare("SELECT row_id FROM row_changes ORDER BY id DESC LIMIT 1").pluck().get() as string;
    expect((await activity(made)).entries.map(told)).toEqual([
      expect.stringMatching(/^A repeating template renamed this item from Every day to Every day — .+ · on behalf of Boris$/),
      "A repeating template created this item · on behalf of Boris",
    ]);
  });

  it("whose first line is gone says that there was more; other pages have no list", async () => {
    const row = await add("A");
    await edit(row, { [column.done]: true });
    expect((await activity(row)).unrecorded).toBe(false);
    raw().prepare("DELETE FROM row_changes WHERE row_id = ? AND kind = 0").run(row);
    expect(await activity(row)).toMatchObject({ entries: [{ kind: "row.changed" }], next: null, unrecorded: true });
    expect((await activity(row, { filter: "comments" })).unrecorded).toBe(false);
    for (const id of [await boris.createPage(space, "Page"), items, randomUUID()]) expect((await boris.get(`/api/pages/${id}/activity`)).statusCode).toBe(404);
  });
});

describe("a visitor", () => {
  it("gets no list, not even of an item that is public and whose page has the section", async () => {
    const row = await add("Public", { [column.note]: "earlier note" });
    await edit(row, { [column.note]: "present note" });
    const document = {
      format: 1,
      layouts: [
        {
          id: "l",
          name: "L",
          tabs: [{ id: "t", name: "", main: ["text", "activity"].map((kind) => ({ id: kind, kind, title: "", folded: false })), side: [] }],
        },
      ],
      properties: {},
    };
    ok(await boris.put(url("/presentation"), { baseVersion: 0, document }));
    const { link } = ok(await boris.put(`/api/pages/${row}/public-link`, {}));
    const visitor = new Client(app);
    const shown = await visitor.get(`/api/public/${link.token}/pages/${row}`);
    expect(ok(shown).page.title).toBe("Public");
    expect(shown.body).toContain("present note");
    expect(shown.body).not.toMatch(/activity|earlier note/);
    expect((await visitor.get(`/api/pages/${row}/activity`)).statusCode).toBe(401);
    expect((await visitor.get(`/api/public/${link.token}/pages/${row}/activity`)).statusCode).toBe(404);
  });
});

describe("an iPad", () => {
  it("gets the list the browser of the same person gets, with the same filters and pages, and says that it can", async () => {
    const row = await add("A");
    ok(await ada.post(`/api/pages/${row}/comments`, { body: "Looks good" }));
    for (let i = 0; i < 55; i++) await edit(row, { [column.estimate]: i });
    const anon = new Client(app);
    const viewer = await inviteUser(app, boris, { name: "Vera", email: "vera@example.test", password: "vera-passphrase" });
    ok(await boris.put(`/api/pages/${items}/shares`, { userId: await viewer.id(), role: "viewer" }));
    const guest = await inviteUser(app, boris, { name: "Gil", email: "gil@example.test", password: "gil-passphrase" });
    ok(await boris.put(`/api/pages/${row}/shares`, { userId: await guest.id(), role: "viewer" }));
    const stranger = await inviteUser(app, boris, { name: "Sam", email: "sam@example.test", password: "sam-passphrase" });
    const other = await add("B");
    const gone = await add("C");
    ok(await boris.delete(`/api/pages/${gone}`));

    for (const [by, reads] of [
      [boris, [row, other]],
      [viewer, [row, other]],
      [guest, [row]],
      [stranger, []],
    ] as const) {
      const headers = bearer((await signInDevice(anon, by)).access_token);
      const on = (path: string) => anon.request("GET", path, undefined, headers);
      for (const id of [row, other, gone, items, randomUUID()]) {
        const first = await on(`/api/pages/${id}/activity`);
        expect(first.statusCode).toBe(reads.some((one) => one === id) ? 200 : 404);
        expect(first.body).toBe((await by.get(`/api/pages/${id}/activity`)).body);
        if (first.statusCode !== 200 || id !== row) continue;
        const { entries, next } = ok<ActivityPage>(first);
        expect([entries.length, typeof next]).toEqual([50, "string"]);
        for (const query of [`?cursor=${next}`, "?filter=changes", "?filter=comments"])
          expect((await on(`/api/pages/${id}/activity${query}`)).body).toBe((await by.get(`/api/pages/${id}/activity${query}`)).body);
      }
    }
    expect(ok(await anon.get("/api/mobile/discovery")).operations.database.activity).toBe(true);
  });

  it("asks at most 120 times a minute", async () => {
    const row = await add("A");
    const anon = new Client(app);
    const headers = bearer((await signInDevice(anon, boris)).access_token);
    vi.useFakeTimers({ toFake: ["Date"], now: Math.ceil(Date.now() / 60_000) * 60_000 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 121; i++) statuses.push((await anon.request("GET", `/api/pages/${row}/activity`, undefined, headers)).statusCode);
      expect([new Set(statuses.slice(0, 120)), statuses[120]]).toEqual([new Set([200]), 429]);
      expect((await boris.get(`/api/pages/${row}/activity`)).statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("comments and the text", () => {
  it("stand among the changes by their time, and the filter shows one kind", async () => {
    const row = await add("A");
    const { thread } = ok(await ada.post(`/api/pages/${row}/comments`, { body: "Is this **done**?" }));
    await edit(row, { [column.done]: true });
    ok(await boris.post(`/api/comments/threads/${thread.id}/replies`, { body: "x".repeat(500) }));
    const all = await activity(row);
    expect(all.entries.map(told)).toEqual(["Boris replied to a comment", "Boris ticked Done", "Ada commented", "Boris created this item"]);
    expect(all.entries[0]).toMatchObject({ type: "comment", threadId: thread.id, text: `${"x".repeat(280)}…` });
    expect((await activity(row, { filter: "comments" })).entries).toEqual([all.entries[0], all.entries[2]]);
    expect((await activity(row, { filter: "changes" })).entries).toEqual([all.entries[1], all.entries[3]]);
    expect((await boris.get(`/api/pages/${row}/activity?filter=other`)).statusCode).toBe(400);
  });

  it("say that somebody deleted the comment of another person, not what it said, and nothing of one's own", async () => {
    const row = await add("A");
    const say = async (by: Client, body: string) => ok(await by.post(`/api/pages/${row}/comments`, { body })).thread.comments[0].id as string;
    const [unwanted, own] = [await say(ada, "Unwanted words"), await say(boris, "Mine")];
    expect(await added(row, async () => ok(await boris.delete(`/api/comments/${unwanted}`)))).toEqual(["Boris deleted a comment by Ada"]);
    expect(await added(row, async () => ok(await boris.delete(`/api/comments/${own}`)))).toEqual([]);
    const token = await newToken();
    const third = await say(ada, "Unwanted words");
    ok(await app.inject({ method: "DELETE", url: `/api/comments/${third}`, headers: bearer(token) }));
    const { entries } = await activity(row, { filter: "comments" });
    expect(entries.map(told)).toEqual(["Boris deleted a comment by Ada · via Helper", "Boris deleted a comment by Ada"]);
    expect((await activity(row, { filter: "changes" })).entries.map(told)).toEqual(["Boris created this item"]);
    expect(JSON.stringify([await activity(row), raw().prepare("SELECT * FROM row_changes WHERE row_id = ?").all(row)])).not.toContain("Unwanted");
    // A page that is no item has no such list, and nothing is kept.
    const lines = () => raw().prepare("SELECT count(*) FROM row_changes").pluck().get();
    const page = await boris.createPage(space, "Plain");
    ok(await boris.put(`/api/pages/${page}/shares`, { userId: adaId, role: "commenter" }));
    const { thread } = ok(await ada.post(`/api/pages/${page}/comments`, { body: "Hello" }));
    const before = lines();
    ok(await boris.delete(`/api/comments/${thread.comments[0].id}`));
    expect(lines()).toBe(before);
  });

  it("edits of the text are one entry for each person and hour, a restored version its own", async () => {
    const row = await add("A");
    raw().prepare("DELETE FROM page_snapshots WHERE page_id = ?").run(row);
    const hour = Date.UTC(2026, 10, 2, 10);
    const version = raw().prepare(
      "INSERT INTO page_snapshots (id, page_id, title, content, created_at, authors, restored_from, agent) VALUES (?, ?, 'A', '{}', ?, ?, ?, ?)",
    );
    const borisId = await boris.id();
    const kept = (minutes: number, authors: string[], restored: number | null = null, agent: string | null = null) =>
      version.run(randomUUID(), row, hour + minutes * 60_000, JSON.stringify(authors), restored, agent);
    kept(1, [adaId]);
    kept(20, [adaId, borisId]);
    kept(61, [adaId]);
    kept(70, [adaId], null, "Helper");
    kept(80, [borisId], hour);
    const texts = (await activity(row)).entries.filter((entry) => entry.type === "text");
    expect(texts.map((entry) => [told(entry), entry.at.slice(11, 16)])).toEqual([
      ["Boris restored an older version of the text", "11:20"],
      ["Ada edited the text · via Helper", "11:10"],
      ["Ada edited the text", "11:01"],
      ["Ada edited the text", "10:20"],
      ["Boris edited the text", "10:20"],
    ]);
  });
});

describe("a long list", () => {
  it("comes in pages of 50 without a gap or a double, also where many have the same moment", async () => {
    const row = await add("A");
    const insert = raw().prepare(
      "INSERT INTO row_changes (row_id, database_id, at, operation, depth, kind, source, actor_id, cells) SELECT row_id, database_id, ?, randomblob(16), 0, ?, ?, actor_id, ? FROM row_changes WHERE row_id = ? LIMIT 1",
    );
    const [kind, source] = [1, raw().prepare("SELECT source FROM row_changes WHERE row_id = ? LIMIT 1").pluck().get(row)];
    const start = Date.now() + 1000;
    raw().transaction(() => {
      for (let i = 0; i < 5000; i++)
        insert.run(start + Math.floor(i / 70) * 1000, kind, source, JSON.stringify({ [column.estimate]: [i, i + 1, { column: "Estimate" }] }), row);
    })();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 4; pages++) {
      const { entries, next } = await activity(row, { cursor });
      expect(entries).toHaveLength(50);
      seen.push(...entries.map(told));
      cursor = next!;
    }
    expect(seen).toEqual(Array.from({ length: 200 }, (_, i) => `Boris changed Estimate from ${4999 - i} to ${5000 - i}`));
    // Something new meanwhile, and one that the cursor names is gone: still nothing twice.
    await edit(row, { [column.done]: true });
    expect((await activity(row, { cursor })).entries.map(told)[0]).toBe("Boris changed Estimate from 4799 to 4800");
    const times: number[] = [];
    for (let i = 0; i < 15; i++) {
      const at = performance.now();
      await activity(row);
      times.push(performance.now() - at);
    }
    const middle = times.sort((a, b) => a - b)[7]!;
    console.info(`5,000 entries: the first page takes ${middle.toFixed(1)} ms`);
    expect(middle).toBeLessThan(100);
    expect((await boris.get(`/api/pages/${row}/activity?cursor=nonsense`)).statusCode).toBe(400);
  });
});
