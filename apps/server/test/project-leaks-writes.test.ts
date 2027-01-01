import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tIn, type CellValue, type NoticeGroup, type DatabaseData, type PropertyConfig, type PropertyType } from "@nibloft/shared";
import type { ActivityPage } from "@nibloft/shared/activity";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { timeOrderedId } from "../src/audit.js";
import { buttonExecution, readButton } from "../src/buttons.js";
import { attachments, pagePermissions, pages, users } from "../src/db/schema.js";
import { writeContent } from "../src/collab.js";
import { fileStore } from "../src/files.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { requirePageRole } from "../src/permissions.js";
import { insertUser } from "../src/users.js";
import { told } from "./activity-text.js";
import { Client, makeApp, usePartialDatabases } from "./helpers.js";
import { bearer } from "./mobile-session-helpers.js";
import { makeLeakTracker, searched, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";

/**
 * Writing with rights on a part of a database, rule by rule (docs/TRACKER_CONTRACTS.md, "Writing with rights on a part"): in the
 * browser, with an API token, through an assistant, with a button and with the commands of an iPad. Every answer is searched for traces of what is hidden, and what
 * is refused must have changed nothing. In a file of its own, as it writes to the tracker of the leak matrix all the time.
 */

let app: FastifyInstance;
let tracker: LeakTracker;
/** What this file adds to the tracker. */
const more = {} as Record<
  "viewed" | "ofViewed" | "seen" | "stranger" | "go" | "due" | "talks" | "sources" | "main" | "note" | "file" | "secretFile" | "secretNumber" | "key" | "items",
  string
>;
type Json = Record<string, any>;

const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
  const { client, column, page, share } = tracker;
  const { O } = client;
  const add = async (databaseId: string, name: string, type: PropertyType, config: PropertyConfig = {}, twoWay = false) =>
    ok(await O.post(`/api/databases/${databaseId}/properties`, { name, type, config, twoWay })).property.id as string;
  const { items, notes, projects } = page;
  // A project they may read and not change, with an item, and a note of the same kind.
  more.viewed = ok(await O.post(`/api/databases/${projects}/rows`, { title: "Project to read" })).row.id;
  more.ofViewed = ok(await O.post(`/api/databases/${items}/rows`, { title: "Item to read", values: { [column.project]: [more.viewed] } })).row.id;
  more.seen = ok(await O.post(`/api/databases/${notes}/rows`, { title: "Note to read" })).row.id;
  share("E", more.viewed, "viewer");
  share("E", more.seen, "viewer");
  more.stranger = app.db.transaction((tx) =>
    insertUser(tx, { name: `${SECRET} account`, email: "stranger@example.test", role: "member", locale: "en", passwordHash: "fixture" }),
  ).id;
  more.due = await add(items, "Due", "date");
  more.talks = await add(items, "Discussed in", "relation", { databaseId: notes }, true);
  more.sources = await add(items, "Sources", "relation", { databaseId: notes });
  more.main = await add(items, "Main note", "relation", { databaseId: notes });
  ok(await O.put(`/api/databases/${items}/properties/${more.main}/meaning`, { single: true }));
  more.note = await add(items, "Note", "text");
  more.file = await add(items, "File", "file");
  more.secretFile = await add(items, `${SECRET} file`, "file");
  more.secretNumber = await add(items, `${SECRET} number`, "number");
  more.go = await add(items, "Go", "button", { button: { label: "Go", color: "blue", steps: [], form: null } });
  const blocks = ok(await O.get(`/api/databases/${items}/properties`)).properties.find(({ id }: Json) => id === column.blocks);
  ok(await O.patch(`/api/databases/${items}/properties/${column.blocks}`, { config: { ...blocks.config, shiftDependents: true } }));
  const { version, document } = ok(await O.get(`/api/databases/${items}/presentation`));
  const ofB = { propertyId: column.project, isAnyOf: [page.b] };
  const properties = { ...document.properties, [more.secretFile]: ofB, [more.secretNumber]: ofB };
  ok(await O.put(`/api/databases/${items}/presentation`, { baseVersion: version, document: { ...document, properties } }));
  const ofProjects = ok(await O.get(`/api/databases/${projects}/properties`)).properties as Json[];
  more.key = ofProjects.find(({ name }) => name === "Key")!.id;
  more.items = ofProjects.find(({ config }) => config.twinPropertyId === column.project)!.id;
  ok(await O.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true }, webhookPrivateNetworks: true }));
  // What came with the item from B is known to its readers: see "Just moved" in the matrix.
  ok(await O.patch(`/api/databases/${items}/rows/${page.moved}`, { values: { [column.area]: null } }));
}, 60_000);
afterAll(async () => {
  usePartialDatabases(false);
  await app.close();
});
beforeEach(() => usePartialDatabases());

// --- What is stored ---

const cells = (id: string) => (app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, id)).get()?.props ?? {}) as Record<string, CellValue>;
const cell = (id: string, propertyId: string) => cells(id)[propertyId] ?? null;
/** Every row, as it is stored, but for the settings of the button these tests press. */
const titleOf = (id: string) => app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").pluck().get(id) as string;
const everything = () => JSON.stringify(app.db.$client.prepare("SELECT id, parent_id, title, props, position, deleted_at FROM pages ORDER BY id").all());
/** An item made by the owner, whose cells are as given. */
async function item(title: string, project: string | null, values: Record<string, unknown> = {}) {
  const { column, page, client } = tracker;
  return ok(await client.O.post(`/api/databases/${page.items}/rows`, { title, values: { ...(project && { [column.project]: [project] }), ...values } })).row
    .id as string;
}

// --- Ways to write ---

interface Outcome {
  /** 200, or the status of the refusal. Undefined: an assistant isn't told. */
  status?: number;
  error?: string;
  message?: string;
  body: string;
  id?: string;
}
interface Way {
  make(account: Account, values: Record<string, unknown>, extra?: object): Promise<Outcome>;
  edit(account: Account, rowId: string, values: Record<string, unknown>, extra?: object, databaseId?: string): Promise<Outcome>;
}

const outcome = (answer: LightMyRequestResponse): Outcome => {
  const json = answer.json();
  return answer.statusCode === 200
    ? { status: 200, body: answer.body, id: json.row?.id }
    : { status: answer.statusCode, error: json.error, message: json.message, body: answer.body };
};
/** T and O may read all of it. */
const look = (account: Account, text: string, place: string) => {
  if (account !== "T" && account !== "O") withoutTrace(tracker, text, `${account}'s ${place}`);
};
/** As the account's browser, every answer searched. */
const inBrowser = (account: Account) => (account === "T" || account === "O" ? tracker.client[account] : searched(tracker, account));
const tokens: Partial<Record<Account, string>> = {};
/** A request with an API token of the account, searched like one of its browser. */
async function withToken(account: Account, method: string, url: string, body?: unknown) {
  const { ids, workspaceId } = tracker;
  tokens[account] ??= createApiToken(app.db, ids[account], { name: "Script", workspaceIds: [workspaceId], readOnly: false, expiresInDays: null }).token;
  const headers = { ...bearer(tokens[account]), ...(body !== undefined && { "content-type": "application/json" }) };
  const answer = await app.inject({ method: method as "GET", url, headers, ...(body !== undefined && { payload: JSON.stringify(body) }) });
  look(account, `${JSON.stringify(answer.headers)}\n${answer.body}`, `token: ${method} ${url}`);
  return answer;
}
async function assistant(account: Account, tool: string, input: object): Promise<Outcome> {
  const answer = await tracker.assistant(account, tool, input);
  look(account, answer.body, `assistant: ${tool}`);
  const data = answer.headers["content-type"]?.toString().startsWith("text/event-stream") ? JSON.parse(/^data: (.*)$/m.exec(answer.body)![1]!) : answer.json();
  const { isError, content } = data.result;
  const text = content[0].text as string;
  return isError ? { message: text, body: text } : { status: 200, body: text, id: JSON.parse(text).id };
}
let pressed = 0;
/** Presses the button of an item, which the owner has just given these steps. */
async function press(account: Account, rowId: string, steps: object[]) {
  const { client, page } = tracker;
  ok(await client.O.patch(`/api/databases/${page.items}/properties/${more.go}`, { config: { button: { label: "Go", color: "blue", steps, form: null } } }));
  const payload = { now: "2026-11-02T08:30", source: { kind: "column", databaseId: page.items, propertyId: more.go, rowId } };
  // A minute has room for so many from one address.
  const remoteAddress = `10.0.${pressed >> 8}.${pressed++ & 255}`;
  const headers = { cookie: client[account].cookie, origin: "http://localhost:3000" };
  const answer = await app.inject({ method: "POST", url: "/api/buttons/run", headers, payload, remoteAddress });
  look(account, answer.body, "button");
  return answer;
}
const asTexts = (values: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.join(",") : typeof value === "object" && value ? (value as Json).start : String(value),
    ]),
  );

let incarnation = "";
/** The iPad of somebody, and what it is told of one command. */
async function deviceOf(account: Account) {
  const headers = await tracker.device(account);
  incarnation ||= ok(await app.inject({ method: "GET", url: "/api/mobile/v1/catalog/snapshot", headers })).watermark.incarnation;
  const command = async (type: string, payload: object, base: object = {}) => {
    const commands = [{ id: timeOrderedId(), type, dependsOn: [], base, payload }];
    // A new row comes with what was written on it, so that it gets the template of its database.
    const { id, values } = payload as { id: string; values: object };
    const batch = { incarnation, commands, ...(type === "row.create" && { newRows: [{ id, written: Object.keys(values).map((column) => `p:${column}`) }] }) };
    const answer = await app.inject({ method: "POST", url: "/api/mobile/v1/commands", headers, payload: batch });
    look(account, answer.body, type);
    return ok(answer).outcomes[0] as Json;
  };
  const trash = async (id: string) => {
    const { fields } = ok(await app.inject({ method: "GET", url: `/api/mobile/v1/commands/revisions?id=${id}`, headers }));
    return command("page.trash", { id }, { lifecycle: fields.lifecycle.revision });
  };
  return { headers, incarnation, command, trash };
}
const refusal = ({ outcome, reason, message }: Json) => [outcome, reason, message];

const requests = (send: (account: Account, method: string, url: string, body: unknown) => Promise<LightMyRequestResponse>): Way => ({
  make: async (account, values, extra) => outcome(await send(account, "POST", `/api/databases/${tracker.page.items}/rows`, { title: "New", values, ...extra })),
  edit: async (account, rowId, values, extra, databaseId = tracker.page.items) =>
    outcome(await send(account, "PATCH", `/api/databases/${databaseId}/rows/${rowId}`, { values, ...extra })),
});
/** The proofs that somebody's iPad has of the cells of a row, for a command that replaces them. None for what they can't read. */
async function proofs(account: Account, id: string): Promise<Record<string, string>> {
  const answer = await app.inject({ method: "GET", url: `/api/mobile/v1/commands/revisions?id=${id}`, headers: await tracker.device(account) });
  look(account, answer.body, "revisions");
  if (answer.statusCode !== 200) return {};
  return Object.fromEntries(Object.entries(answer.json().fields as Json).map(([field, { revision }]) => [field, revision]));
}
const commanded = ({ outcome, reason, message, target }: Json): Outcome =>
  outcome === "applied" ? { status: 200, body: JSON.stringify(target), id: target.id } : { message, body: `${outcome} ${reason} ${message}` };
const ways: Record<"browser" | "API token" | "assistant" | "button" | "iPad", Way> = {
  iPad: {
    async make(account, values, extra = {}) {
      const id = timeOrderedId();
      const sheet = (extra as Json).pageType === "notebook" && { initialSheetId: id };
      return commanded(await (await deviceOf(account)).command("row.create", { id, databaseId: tracker.page.items, title: "New", values, ...sheet, ...extra }));
    },
    async edit(account, id, values, extra, databaseId = tracker.page.items) {
      const known = await proofs(account, id);
      // What only adds and takes out links needs no proof.
      const whole = Object.entries(values).filter(([, value]) => !value || typeof value !== "object" || Array.isArray(value) || "start" in value);
      const base = Object.fromEntries(whole.flatMap(([column]) => (known[`p:${column}`] ? [[`p:${column}`, known[`p:${column}`]]] : [])));
      return commanded(await (await deviceOf(account)).command("row.setCells", { id, databaseId, values, ...extra }, base));
    },
  },
  browser: requests((account, method, url, body) => inBrowser(account).request(method, url, body)),
  "API token": requests(withToken),
  assistant: {
    make: (account, values, extra) => assistant(account, "add_database_row", { databaseId: tracker.page.items, values, ...extra }),
    edit: (account, rowId, values, extra, databaseId = tracker.page.items) =>
      assistant(account, "update_database_row", { databaseId, rowId, values, ...extra }),
  },
  button: {
    async make(account, values) {
      const answer = await press(account, account === "S" ? tracker.page.alone : tracker.page.plain, [
        { type: "add_row", databaseId: tracker.page.items, values: asTexts(values) },
      ]);
      const done = outcome(answer);
      return done.status === 200 ? { ...done, id: answer.json().created[0].id } : done;
    },
    edit: async (account, rowId, values) => outcome(await press(account, rowId, [{ type: "update_row", values: asTexts(values) }])),
  },
};
const everyWay = Object.keys(ways) as (keyof typeof ways)[];
/** Those that send a cell as it is: a button has texts, and none for "no entry", or for what to add. */
const inJson = everyWay.filter((name) => name !== "button");

// --- Refusals ---

type Text = Parameters<typeof tIn>[1];
const said = (key: Text, name = "Project") => tIn("en", key, { name });
const refusals = {
  project: () => [400, "project_needed", said("error.projectNeeded")],
  editor: (name?: string) => [400, "link_needs_editor", said("error.linkNeedsEditor", name)],
  unknown: (name?: string) => [400, "unknown_row", said("error.unknownRow", name)],
  person: () => [400, "person_unavailable", said("error.personUnavailable", "Lead")],
  place: () => [400, "unknown_place", said("error.unknownPlace")],
  nothing: () => [404, "not_found", said("error.notFound")],
} satisfies Record<string, (name?: string) => [number, string, string]>;

/** Those with nothing to edit in the projects. A guest has no token, and is told so whatever they ask. */
const readers = (way: keyof typeof ways) => (way === "API token" || way === "assistant" ? (["V", "S"] as const) : (["G", "V", "S"] as const));

/** Refused with exactly this, however it was asked, and nothing is changed. */
async function refused(way: keyof typeof ways, ask: () => Promise<Outcome>, [status, error, text]: [number, string, string]) {
  let message = text;
  if (way === "button") await press("O", tracker.page.plain, []);
  const before = everything();
  const answer = await ask();
  const { body: _body, ...told } = answer;
  // A device's command is told the same of what may not be and of what isn't there.
  if (way === "iPad" && status === 404) message = said("error.forbidden");
  expect(told, `${way}: ${answer.body}`).toEqual(
    way === "assistant" || way === "iPad" ? { message } : { status, error, message: way === "button" ? `Step 1: ${message}` : message },
  );
  expect(everything()).toBe(before);
}
const done = (answer: Outcome) => {
  expect(answer.status, answer.body).toBe(200);
  return answer.id!;
};

/** Every line of the matrix that this file tests, under the same name. */
const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};

describe(line("New item and bulk edit"), () => {
  describe.each(everyWay)("W1 and W2, a new item and another project, with: %s", (name) => {
    const way = ways[name];

    it("makes an item in a project of theirs, and shows it on both sides", async () => {
      const { column, page } = tracker;
      for (const account of ["E", "H", "T", "O"] as const) {
        const id = done(await way.make(account, { [column.project]: [page.a] }));
        expect(cell(id, column.project), account).toEqual([page.a]);
        expect(cell(page.a, more.items), account).toContain(id);
      }
      done(await way.make("E", { [column.project]: [page.empty] }));
      done(await way.make("O", { [column.estimate]: 1 }));
    });

    it("refuses one without a project of theirs, and says of a hidden project what it says of an invented one", async () => {
      const { column, page } = tracker;
      const { project } = column;
      for (const account of ["E", "H", "T"] as const) await refused(name, () => way.make(account, { [column.estimate]: 1 }), refusals.project());
      await refused(name, () => way.make("E", { [project]: [more.viewed] }), refusals.editor());
      for (const id of [page.b, page.unshared, randomUUID()]) {
        await refused(name, () => way.make("E", { [project]: [id] }), refusals.unknown());
        await refused(name, () => way.make("E", { [project]: [page.a, id] }), refusals.unknown());
        await refused(name, () => way.make("E", { [project]: [id, more.viewed] }), refusals.unknown());
      }
      // Whoever reads all projects is told what they lack; for an invented one it stays unknown.
      await refused(name, () => way.make("T", { [project]: [page.b] }), refusals.editor());
      await refused(name, () => way.make("T", { [project]: [randomUUID()] }), refusals.unknown());
      await refused(name, () => way.make("H", { [project]: [page.empty] }), refusals.unknown());
    });

    it("refuses whoever may edit no project, as if there were no such database", async () => {
      const { column, page } = tracker;
      for (const account of readers(name))
        for (const id of [page.a, page.b, randomUUID()]) await refused(name, () => way.make(account, { [column.project]: [id] }), refusals.nothing());
    });

    it("moves an item between projects of theirs, and nowhere else", async () => {
      const { column, page } = tracker;
      const { project } = column;
      const id = await item("Moves", page.a);
      done(await way.edit("E", id, { [project]: [page.empty] }));
      expect([cell(id, project), (cell(page.a, more.items) as string[]).includes(id), (cell(page.empty, more.items) as string[]).includes(id)]).toEqual([
        [page.empty],
        false,
        true,
      ]);
      done(await way.edit("E", id, { [project]: [page.a] }));
      await refused(name, () => way.edit("E", id, { [project]: [more.viewed] }), refusals.editor());
      await refused(name, () => way.edit("T", id, { [project]: [page.b] }), refusals.editor());
      for (const target of [page.b, page.unshared, randomUUID()]) await refused(name, () => way.edit("E", id, { [project]: [target] }), refusals.unknown());
      // The one they have a single item of isn't theirs to put anything in, and they read no project.
      for (const target of [page.empty, page.b, randomUUID()])
        await refused(name, () => way.edit("S", page.alone, { [project]: [target] }), refusals.unknown());
      // In the project they may only read, its items are too.
      await refused(name, () => way.edit("E", more.ofViewed, { [project]: [page.a] }), refusals.nothing());
      for (const hidden of name === "button" ? [] : [page.inB, page.none, page.two, randomUUID()])
        await refused(name, () => way.edit("E", hidden, { [project]: [page.a] }), refusals.nothing());
    });
  });

  it.each(inJson)("W2: refuses to take an item out of its project, with: %s", async (name) => {
    const { column, page } = tracker;
    const id = await item("Stays", page.a);
    for (const account of ["E", "H", "T"] as const)
      for (const nothing of [null, [], ...(name === "assistant" ? [] : [{ remove: [page.a] }])])
        await refused(name, () => ways[name].edit(account, id, { [column.project]: nothing }), refusals.project());
    done(await ways[name].edit("O", id, { [column.project]: [] }));
    expect(cell(id, column.project)).toBeNull();
  });

  it("W2: says nothing of a project that whoever has the item alone can't read, and keeps it", async () => {
    const { column, page } = tracker;
    for (const given of [[], null, { remove: [page.a] }, { remove: [randomUUID()] }]) {
      const answer = await searched(tracker, "S").patch(`/api/databases/${page.items}/rows/${page.alone}`, { values: { [column.project]: given } });
      expect(ok(answer).row.values[column.project] ?? null).toBeNull();
      expect(cell(page.alone, column.project)).toEqual([page.a]);
    }
  });

  it("W1: takes the project from the view it is added in, among those they may choose", async () => {
    const { column, page } = tracker;
    for (const send of ["browser", "API token"] as const) {
      const id = done(await ways[send].make("E", {}, { links: { [column.project]: ["Project A"] } }));
      expect(cell(id, column.project)).toEqual([page.a]);
      for (const text of [`${SECRET} project B`, page.b, "Project to read", more.viewed, "No such project", randomUUID()])
        await refused(send, () => ways[send].make("E", {}, { links: { [column.project]: [text] } }), refusals.project());
      // A view filtered on a hidden row leaves the column out, as on one that was never there.
      for (const text of [`${SECRET} item of B`, page.inB, "No such item"]) {
        const made = done(await ways[send].make("E", { [column.project]: [page.a] }, { links: { [column.blockedBy]: [text] } }));
        expect(cell(made, column.blockedBy)).toBeNull();
      }
    }
  });

  it("W1: gives no wished key to an editor of a project", async () => {
    const { column, page } = tracker;
    for (const name of inJson.filter((name) => name !== "iPad"))
      for (const key of ["A-900", `${SECRET}B-1`, "NOPE-1"]) {
        const before = everything();
        const answer = await ways[name].make("E", { [column.project]: [page.a] }, { keys: { ID: key } });
        expect(answer.message, answer.body).toBe(said("error.keysNeedFull"));
        expect(everything()).toBe(before);
      }
  });

  describe.each(inJson)("W3 and W4, links, with: %s", (name) => {
    const way = ways[name];

    it("keeps the hidden entries of a cell they send back, on both sides", async () => {
      const { column, page } = tracker;
      const { blockedBy, blocks, sprint } = column;
      const id = await item("Linked", page.a, { [blockedBy]: [page.plain, page.inB, page.two], [sprint]: [page.sprint] });
      const shown = ok(await searched(tracker, "E").get(`/api/databases/${page.items}/rows/${id}`)).row.values;
      expect([shown[blockedBy], shown[sprint] ?? null]).toEqual([[page.plain], null]);
      // As it was sent, with another one, and with none.
      done(await way.edit("E", id, { [blockedBy]: shown[blockedBy], [sprint]: [] }));
      expect(new Set(cell(id, blockedBy) as string[])).toEqual(new Set([page.plain, page.inB, page.two]));
      done(await way.edit("E", id, { [blockedBy]: [page.plain, page.moved] }));
      expect(new Set(cell(id, blockedBy) as string[])).toEqual(new Set([page.plain, page.moved, page.inB, page.two]));
      done(await way.edit("E", id, { [blockedBy]: [], [sprint]: null }));
      expect(new Set(cell(id, blockedBy) as string[])).toEqual(new Set([page.inB, page.two]));
      expect(cell(id, sprint)).toEqual([page.sprint]);
      for (const other of [page.inB, page.two]) expect(cell(other, blocks)).toContain(id);
      for (const other of [page.plain, page.moved]) expect(cell(other, blocks) ?? []).not.toContain(id);
    });

    it("lets them link what they may edit, and only read where the link shows on one side", async () => {
      const { column, page } = tracker;
      const id = await item("Links", page.a);
      done(await way.edit("E", id, { [more.talks]: [page.elsewhere], [more.sources]: [more.seen, page.elsewhere], [column.blockedBy]: [page.plain] }));
      expect([cell(id, more.talks), cell(id, more.sources)]).toEqual([[page.elsewhere], [more.seen, page.elsewhere]]);
      await refused(name, () => way.edit("E", id, { [more.talks]: [page.elsewhere, more.seen] }), refusals.editor("Discussed in"));
      await refused(name, () => way.edit("E", id, { [column.blockedBy]: [page.plain, more.ofViewed] }), refusals.editor(blockedName()));
      for (const target of [page.notShared, page.inB, randomUUID()])
        for (const [propertyId, label] of [
          [more.talks, "Discussed in"],
          [more.sources, "Sources"],
          [more.main, "Main note"],
          [column.blockedBy, blockedName()],
        ] as const)
          await refused(name, () => way.edit("E", id, { [propertyId]: [target] }), refusals.unknown(label));
      for (const target of [page.sprint, randomUUID()]) await refused(name, () => way.edit("E", id, { [column.sprint]: [target] }), refusals.unknown("Sprint"));
      // In a new item too.
      for (const target of [page.inB, randomUUID()])
        await refused(name, () => way.make("E", { [column.project]: [page.a], [column.blockedBy]: [target] }), refusals.unknown(blockedName()));
    });

    it("lets them take out an entry they can read, whatever right they have on it", async () => {
      const { page } = tracker;
      const id = await item("Cut", page.a, { [more.talks]: [more.seen, page.notShared] });
      const other = noteTwin();
      done(await way.edit("E", id, { [more.talks]: [] }));
      expect(cell(id, more.talks)).toEqual([page.notShared]);
      expect(cell(more.seen, other) ?? []).not.toContain(id);
      expect(cell(page.notShared, other)).toContain(id);
    });

    it("lets a choice take the place of a hidden one where there is one entry, without a word of it", async () => {
      const { page } = tracker;
      const id = await item("One", page.a, { [more.main]: [page.notShared] });
      const empty = await item("One without", page.a);
      const answers = [];
      for (const one of [id, empty]) answers.push(await way.edit("E", one, { [more.main]: [more.seen] }));
      for (const [i, one] of [id, empty].entries()) {
        done(answers[i]!);
        expect(cell(one, more.main)).toEqual([more.seen]);
      }
      // The change record has what was there: who may read it sees it in the history.
      const changes = JSON.stringify(app.db.$client.prepare("SELECT * FROM row_changes WHERE row_id = ?").all(id));
      expect(changes).toContain(page.notShared);
    });
  });

  it("W4: offers in the list of a cell what they may link there, and nothing else they read", async () => {
    const { column, page } = tracker;
    // Looked for by its title: without a text only the first ones come.
    const offers = async (account: Account, databaseId: string, columnId: string, id: string, row = page.plain) => {
      const asked = new URLSearchParams({ q: titleOf(id), row, column: columnId });
      return ok(await inBrowser(account).get(`/api/databases/${databaseId}/rows/search?${asked}`)).rows.some((found: Json) => found.id === id) as boolean;
    };
    const own = await item("To link", page.a);
    for (const account of ["E", "T"] as const) {
      const linked = [];
      for (const id of [own, more.ofViewed, page.inB]) linked.push(await offers(account, page.items, column.blockedBy, id));
      expect(linked, account).toEqual([true, false, false]);
      const projects = [];
      for (const id of [more.viewed, page.b, page.empty]) projects.push(await offers(account, page.projects, column.project, id, own));
      expect(projects, account).toEqual([false, false, account === "E"]);
    }
    // Shown on one side only: what they can read.
    expect(await offers("E", page.notes, more.sources, more.seen)).toBe(true);
    expect(await offers("E", page.notes, more.talks, more.seen)).toBe(false);
  });

  it("W3: answers alike when told to take out a hidden entry and an invented one, and changes nothing", async () => {
    const { column, page } = tracker;
    const id = await item("Told", page.a, { [column.blockedBy]: [page.plain, page.inB] });
    const bodies = [];
    for (const gone of [page.inB, page.two, randomUUID()]) {
      const before = cells(id);
      const answer = await searched(tracker, "E").patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.blockedBy]: { remove: [gone] } } });
      const { updatedAt: _at, ...row } = ok(answer).row;
      bodies.push(JSON.stringify(row));
      expect(cells(id)).toEqual(before);
    }
    expect(new Set(bodies).size).toBe(1);
  });

  describe.each(inJson)("W5, the items of a project, written on the project, with: %s", (name) => {
    const edit = (account: Account, value: unknown, project = tracker.page.a) =>
      ways[name].edit(account, project, { [more.items]: value }, {}, tracker.page.projects);
    const now = (project = tracker.page.a) => itemsSent(project);

    it("moves an item of another project of theirs, and takes none out", async () => {
      const { column, page } = tracker;
      const id = await item("Taken in", page.empty);
      const mine = await now();
      done(await edit("E", [...mine, id]));
      expect(cell(id, column.project)).toEqual([page.a]);
      expect(cell(page.empty, more.items) ?? []).not.toContain(id);
      await refused(name, () => edit("E", mine), refusals.project());
      await refused(name, () => edit("E", []), refusals.project());
      expect(cell(id, column.project)).toEqual([page.a]);
    });

    it("refuses an item they may not edit, and a hidden one like an invented one", async () => {
      const { page } = tracker;
      const mine = await now();
      await refused(name, () => edit("E", [...mine, more.ofViewed]), refusals.editor("Items"));
      for (const id of [page.inB, page.none, page.two, page.template, randomUUID()])
        await refused(name, () => edit("E", [...mine, id]), refusals.unknown("Items"));
      // The viewer of the whole tracker is told that they may not.
      const all = (cell(page.a, more.items) as string[]).filter((id) => id !== page.template);
      await refused(name, () => edit("T", [...all, page.inB]), refusals.editor("Items"));
      // Nothing can be put in a project they may only read, or not at all.
      await refused(name, () => edit("E", [page.plain], more.viewed), refusals.nothing());
      for (const id of [page.b, randomUUID()]) await refused(name, () => edit("E", [page.plain], id), refusals.nothing());
    });
  });

  it("W7: moves the dates of what waits for an item, except for what they may not edit and what waits for that", async () => {
    const { column, page, client } = tracker;
    const { blockedBy } = column;
    const due = (start: string) => ({ [more.due]: { start, end: null } });
    const dayOf = (id: string) => (cell(id, more.due) as { start: string }).start;
    for (const name of ["browser", "API token", "assistant", "button", "owner"] as const) {
      const first = await item("First", page.a, due("2027-01-01"));
      const next = await item("Next", page.a, { ...due("2027-01-02"), [blockedBy]: [first] });
      const third = await item("Third", page.a, { ...due("2027-01-03"), [blockedBy]: [next] });
      const hidden = await item(`${SECRET} next`, page.b, { ...due("2027-01-02"), [blockedBy]: [first] });
      const read = await item("Next, to read", more.viewed, { ...due("2027-01-02"), [blockedBy]: [first] });
      const behind = await item("Behind the hidden one", page.a, { ...due("2027-01-03"), [blockedBy]: [hidden] });
      const moved = due("2027-01-11");
      const answer =
        name === "owner" ? ok(await client.O.patch(`/api/databases/${page.items}/rows/${first}`, { values: moved })) : await ways[name].edit("E", first, moved);
      if (name !== "owner") done(answer as Outcome);
      expect(JSON.stringify(answer)).not.toContain(name === "owner" ? "\u0000" : hidden);
      expect([first, next, third, hidden, read, behind].map(dayOf), name).toEqual(
        name === "owner"
          ? ["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-12", "2027-01-12", "2027-01-13"]
          : ["2027-01-11", "2027-01-12", "2027-01-13", "2027-01-02", "2027-01-02", "2027-01-03"],
      );
    }
  });

  it("W8: orders by hand beside what they read, and refuses a hidden place like an invented one", async () => {
    const { page, client } = tracker;
    const order = async (account: Account) =>
      (ok(await client[account].get(`/api/databases/${page.items}?${new URLSearchParams({ page: page.a })}`)).database as DatabaseData).rows.map(
        ({ id }) => id,
      );
    const url = `/api/databases/${page.items}/rows/${page.inA}`;
    for (const name of inJson) {
      const place = (account: Account, given: object) => ways[name].edit(account, page.inA, {}, given);
      done(await place("E", { after: page.plain }));
      const seen = await order("E");
      expect(seen.indexOf(page.inA), name).toBe(seen.indexOf(page.plain) + 1);
      for (const id of [page.inB, page.none, page.two, page.template, page.elsewhere, randomUUID()])
        for (const given of [{ after: id }, { before: id }]) await refused(name, () => place("E", given), refusals.place());
      // First of all, for them: before the first one they have, wherever that is among the others.
      const all = ok(await client.O.get(`/api/databases/${page.items}`)).database.rows.map(({ id }: Json) => id) as string[];
      done(await place("E", { after: null }));
      const now = ok(await client.O.get(`/api/databases/${page.items}`)).database.rows.map(({ id }: Json) => id) as string[];
      const first = seen.find((id) => id !== page.inA)!;
      expect(now).toEqual(all.filter((id) => id !== page.inA).flatMap((id) => (id === first ? [page.inA, id] : [id])));
    }
    // Whoever may make no item may order none.
    for (const account of ["G", "V", "S"] as const)
      for (const given of [page.plain, page.inB, randomUUID()]) {
        const answer = await searched(tracker, account).post(`/api/databases/${page.items}/rows/${account === "S" ? page.alone : page.inA}/move`, {
          after: given,
        });
        expect([account, answer.statusCode]).toEqual([account, 404]);
      }
    ok(await searched(tracker, "E").post(`${url}/move`, { after: page.plain }));
    const answers = [];
    for (const id of [page.inB, randomUUID()]) answers.push((await searched(tracker, "E").post(`${url}/move`, { after: id })).body);
    expect(answers[0]).toBe(answers[1]);
  });

  it("W9: refuses a circle that closes through hidden items, and names none", async () => {
    const { column, page } = tracker;
    const { blockedBy } = column;
    const first = await item("Circle", page.a);
    const between = await item(`${SECRET} between`, page.b, { [blockedBy]: [first] });
    const last = await item("Circle's end", page.a, { [blockedBy]: [between] });
    const plain = await item("Plain circle", page.a, { [blockedBy]: [first] });
    for (const name of everyWay) {
      const [hidden, open] = [await ways[name].edit("E", first, { [blockedBy]: [last] }), await ways[name].edit("E", first, { [blockedBy]: [plain] })];
      expect(hidden.message).toContain(said("error.dependencyLoop"));
      expect(hidden).toEqual(open);
      expect(cell(first, blockedBy)).toBeNull();
    }
  });

  describe("W11, a copy", () => {
    const copy = (account: Account, id: string, send: typeof withToken) =>
      send(account, "POST", `/api/databases/${tracker.page.items}/rows/${id}/duplicate`, {});
    const browser: typeof withToken = (account, method, url, body) => searched(tracker, account).request(method, url, body);

    it.each([
      ["browser", browser],
      ["API token", withToken],
    ] as const)("has only the links they may make themselves, with: %s", async (_, send) => {
      const { column, page } = tracker;
      const id = await item("Original", page.a, {
        [column.blockedBy]: [page.plain, page.inB, more.ofViewed],
        [column.sprint]: [page.sprint],
        [column.parent]: [page.none],
        [more.talks]: [page.elsewhere, more.seen, page.notShared],
        [more.sources]: [more.seen, page.notShared],
      });
      const copied = ok(await copy("E", id, send)).row.id as string;
      const { project, blockedBy, sprint, parent } = column;
      expect([project, blockedBy, sprint, parent, more.talks, more.sources].map((one) => cell(copied, one))).toEqual([
        [page.a],
        [page.plain],
        null,
        null,
        [page.elsewhere],
        [more.seen],
      ]);
      for (const other of [page.inB, more.ofViewed]) expect(cell(other, column.blocks) ?? []).not.toContain(copied);
      // The owner's copy has what it always had.
      const whole = ok(await tracker.client.O.post(`/api/databases/${page.items}/rows/${id}/duplicate`, {})).row.id as string;
      expect(cell(whole, blockedBy)).toEqual([page.plain, page.inB, more.ofViewed]);
      // What they may read and not change can't be copied: the copy would be in that project.
      const refusal = await copy("E", more.ofViewed, send);
      expect([refusal.statusCode, refusal.json().error, refusal.json().message]).toEqual(refusals.project());
      const answers = new Set<string>();
      for (const other of [page.inB, page.none, page.two, page.template, randomUUID()])
        answers.add(await copy("E", other, send).then(({ statusCode, body }) => `${statusCode} ${body}`));
      expect([...answers]).toEqual([expect.stringMatching(/^404 /)]);
      for (const account of ["V", "S"] as const) expect((await copy(account, page.alone, send)).statusCode).toBe(404);
    });
  });

  describe.each(everyWay)("W13, the people in a cell, with: %s", (name) => {
    const way = ways[name];

    it("are those who can read the item as the change leaves it", async () => {
      const { column, ids, page } = tracker;
      const { lead, project } = column;
      const id = await item("Whose", page.a);
      for (const who of ["G", "V", "T", "H", "E", "O"] as const) done(await way.edit("E", id, { [lead]: [ids[who]] }));
      for (const who of [ids.S, more.stranger, randomUUID()]) {
        await refused(name, () => way.edit("E", id, { [lead]: [who] }), refusals.person());
        await refused(name, () => way.make("E", { [project]: [page.a], [lead]: [who] }), refusals.person());
      }
      // In the other project, H reads nothing: neither before the item is there, nor in the change that brings it.
      const away = await item("Elsewhere", page.empty);
      await refused(name, () => way.edit("E", away, { [lead]: [ids.H] }), refusals.person());
      await refused(name, () => way.edit("E", id, { [lead]: [ids.H], [project]: [page.empty] }), refusals.person());
      done(await way.edit("E", away, { [lead]: [ids.H], [project]: [page.a] }));
      done(await way.edit("E", page.alone, { [lead]: [ids.S] }));
      // Whoever is named already stays, also once they can read it no more.
      done(await way.edit("E", away, { [project]: [page.empty] }));
      expect(cell(away, lead)).toEqual([ids.H]);
      done(await way.edit("E", away, { [lead]: [ids.H, ids.V] }));
    });
  });

  it("W14: notebooks and whiteboards follow the same rules", async () => {
    const { column, page } = tracker;
    for (const name of inJson)
      for (const pageType of ["notebook", "whiteboard"]) {
        const id = done(await ways[name].make("E", { [column.project]: [page.a] }, { pageType }));
        expect([cell(id, column.project), app.db.select().from(pages).where(eq(pages.id, id)).get()!.pageType]).toEqual([[page.a], pageType]);
        await refused(name, () => ways[name].make("E", {}, { pageType }), refusals.project());
        for (const project of [page.b, randomUUID()])
          await refused(name, () => ways[name].make("E", { [column.project]: [project] }, { pageType }), refusals.unknown());
        for (const account of readers(name))
          await refused(name, () => ways[name].make(account, { [column.project]: [page.a] }, { pageType }), refusals.nothing());
      }
  });

  it("W16: the browser's own routes for a row take no device", async () => {
    const { column, page } = tracker;
    const headers = await tracker.device("E");
    const before = everything();
    for (const [method, url, payload] of [
      ["GET", `/api/pages/${page.inA}`],
      ["GET", `/api/databases/${page.items}/rows/${page.inA}`],
      ["PATCH", `/api/databases/${page.items}/rows/${page.inA}`, { title: "New" }],
      ["POST", `/api/databases/${page.items}/rows`, { title: "New", values: { [column.project]: [page.a] } }],
      ["POST", `/api/databases/${page.items}/rows/${page.inA}/duplicate`, {}],
    ] as const) {
      const answer = await app.inject({ method, url, headers, ...(payload && { payload }) });
      expect([answer.statusCode, answer.json().error], url).toEqual([403, "mobile_route_not_allowed"]);
    }
    expect(everything()).toBe(before);
  });

  it("W16: a device copies an item, and makes notebooks, whiteboards and files, in a project of theirs", async () => {
    const { column, page } = tracker;
    const pdf = await fs.readFile(new URL("fixtures/rent.pdf", import.meta.url));
    const inA = { [column.project]: [page.a] };
    const copy = async (account: Account, id: string, databaseId = page.items) =>
      (await deviceOf(account)).command("row.duplicate", { id, copyId: timeOrderedId(), databaseId });
    const copied = await copy("E", page.inA);
    expect(copied.outcome).toBe("applied");
    expect(cell(copied.target.id, column.project)).toEqual([page.a]);
    const surface = async (account: Account, pageType: "notebook" | "whiteboard", values: object, databaseId = page.items) => {
      const { headers } = await deviceOf(account);
      const id = timeOrderedId();
      const answer = await app.inject({
        method: "POST",
        url: "/api/mobile/v1/surfaces/rows",
        headers: {
          ...headers,
          "idempotency-key": timeOrderedId(),
          "x-nibloft-sync-incarnation": incarnation,
          "x-nibloft-account-id": tracker.ids[account],
        },
        payload: { id, databaseId, title: "New", pageType, values, ...(pageType === "notebook" && { initialSheetId: timeOrderedId() }) },
      });
      look(account, answer.body, "surface");
      return { id, told: [answer.statusCode, answer.body] };
    };
    const upload = async (account: Account, props: object, databaseId = page.items) => {
      const { headers } = await deviceOf(account);
      const file = { filename: "File.pdf", mediaType: "application/pdf", size: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex") };
      const target = { kind: "filePage", destination: { databaseId, props } };
      const send = async (method: "POST" | "PATCH", end: string, payload: Buffer | object) => {
        const type = { "content-type": Buffer.isBuffer(payload) ? "application/octet-stream" : "application/json" };
        const answer = await app.inject({ method, url: `/api/mobile/v1/assets/uploads${end}`, headers: { ...headers, ...type }, payload });
        look(account, answer.body, "upload");
        return answer;
      };
      const started = await send("POST", "", { incarnation, requestId: timeOrderedId(), target, ...file });
      if (started.statusCode !== 201) return [started.statusCode, started.body];
      const { stageId } = started.json();
      ok(await send("PATCH", `?${new URLSearchParams({ incarnation, stageId, offset: "0" })}`, pdf));
      const finished = await send("POST", "/finalize", { incarnation, stageId, requestId: timeOrderedId() });
      return [finished.statusCode, finished.body];
    };
    for (const pageType of ["notebook", "whiteboard"] as const) {
      const { id, told } = await surface("E", pageType, inA);
      expect(told[0], pageType).toBe(200);
      expect(cell(id, column.project), pageType).toEqual([page.a]);
    }
    const [status, body] = await upload("E", inA);
    expect(status, body as string).toBe(200);
    expect(cell(JSON.parse(body as string).pageId, column.project)).toEqual([page.a]);
    const before = everything();
    expect(refusal(await copy("E", page.inB))).toEqual(refusal(await copy("E", randomUUID())));
    for (const pageType of ["notebook", "whiteboard"] as const) {
      const hidden = (await surface("E", pageType, { [column.project]: [page.b] })).told;
      expect(hidden[0], pageType).toBe(400);
      expect(hidden, pageType).toEqual((await surface("E", pageType, { [column.project]: [randomUUID()] })).told);
      expect((await surface("E", pageType, {})).told[0], pageType).toBe(400);
    }
    const hidden = await upload("E", { [column.project]: [page.b] });
    expect(hidden[0]).toBe(400);
    expect(hidden).toEqual(await upload("E", { [column.project]: [randomUUID()] }));
    expect((await upload("E", {}))[0]).toBe(400);
    for (const account of ["G", "V", "S"] as const) {
      expect((await copy(account, page.inA)).outcome, account).toBe("refused");
      const { told } = await surface(account, "notebook", inA);
      expect(told[0], account).toBe(404);
      expect(told, account).toEqual((await surface(account, "notebook", inA, randomUUID())).told);
      const sent = await upload(account, inA);
      expect(sent[0], account).toBe(404);
      expect(sent, account).toEqual(await upload(account, inA, randomUUID()));
    }
    expect(everything()).toBe(before);
  });

  it("W16: a device makes a row from a template of a project of theirs, and is told nothing of another one", async () => {
    const { client, column, page } = tracker;
    const template = async (project: string) => {
      const { id } = ok(await client.O.post(`/api/databases/${page.items}/templates`, {})).template;
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { title: "Like this", values: { [column.project]: [project] } }));
      return id as string;
    };
    const [ofA, ofB] = [await template(page.a), await template(page.b)];
    const make = async (account: Account, templateId: string, databaseId = page.items) => {
      const { headers } = await deviceOf(account);
      const answer = await app.inject({
        method: "POST",
        url: `/api/mobile/v1/content/templates/rows?databaseId=${databaseId}`,
        headers: { ...headers, "idempotency-key": timeOrderedId(), "x-nibloft-generation": incarnation },
        payload: { title: "New", templateId, values: { [column.project]: [page.a] } },
      });
      look(account, answer.body, "device template");
      return [answer.statusCode, answer.body] as [number, string];
    };
    const [status, body] = await make("E", ofA);
    expect(status, body).toBe(200);
    app.db.update(pages).set({ defaultTemplateId: ofB }).where(eq(pages.id, page.items)).run();
    const listed = await app.inject({
      method: "GET",
      url: `/api/mobile/v1/content/templates/rows?databaseId=${page.items}&limit=50&offset=0`,
      headers: await tracker.device("E"),
    });
    app.db.update(pages).set({ defaultTemplateId: null }).where(eq(pages.id, page.items)).run();
    withoutTrace(tracker, listed.body, "templates");
    expect(listed.body).toContain(ofA);
    expect(listed.body).not.toContain(ofB);
    const before = everything();
    const hidden = await make("E", ofB);
    expect(hidden[0]).toBeGreaterThanOrEqual(400);
    expect(hidden).toEqual(await make("E", randomUUID()));
    for (const account of ["G", "V", "S"] as const) {
      const asked = await make(account, ofA);
      expect(asked[0], account).toBe(404);
      expect(asked, account).toEqual(await make(account, ofA, randomUUID()));
    }
    expect(everything()).toBe(before);
    for (const id of [ofA, ofB]) ok(await client.O.request("DELETE", `/api/pages/${id}`));
  });

  it("closed to a quick note, from the browser, an API token, an assistant and a device", async () => {
    const { ids, page } = tracker;
    const { command } = await deviceOf("E");
    const before = everything();
    // A device sends notes to the place chosen in the account, here one of the time when E could still edit all of it.
    const saved = async (pageId: string) => {
      app.db
        .update(users)
        .set({ captureTarget: { pageId, values: {} } })
        .where(eq(users.id, ids.E))
        .run();
      const told = await command("inbox.capture", { id: timeOrderedId(), text: "Note", now: "2026-11-02T08:30" });
      app.db.update(users).set({ captureTarget: null }).where(eq(users.id, ids.E)).run();
      return told;
    };
    const answers = async (destinationId: string) => {
      const [browser, token] = [
        await searched(tracker, "E").post("/api/capture", { text: "Note", destinationId }),
        await withToken("E", "POST", "/api/capture", { text: "Note", destinationId }),
      ];
      return [
        [browser.statusCode, browser.body],
        [token.statusCode, token.body],
        (await assistant("E", "quick_capture", { text: "Note", destinationId })).message,
        refusal(await saved(destinationId)),
      ];
    };
    const [asked, invented] = [await answers(page.items), await answers(randomUUID())];
    expect(asked).toEqual(invented);
    expect(asked[3]![0]).toBe("refused");
    expect(everything()).toBe(before);
  });

  it("refuses a hidden column named by its id in a new item like an invented one", async () => {
    const { column, page } = tracker;
    const browser: typeof withToken = (account, method, url, body) => searched(tracker, account).request(method, url, body);
    for (const send of [browser, withToken]) {
      const before = everything();
      const answers = [];
      for (const propertyId of [column.ofB, randomUUID()]) {
        const answer = await send("E", "POST", `/api/databases/${page.items}/rows`, {
          title: "New",
          values: { [column.project]: [page.a], [propertyId]: "x" },
        });
        answers.push([answer.statusCode, answer.body]);
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]![0]).toBe(400);
      expect(everything()).toBe(before);
    }
  });

  it("takes no item out of a project of theirs into one they edit without its items", async () => {
    const { column, page } = tracker;
    const { id: userId } = app.db.transaction((tx) => insertUser(tx, { name: "P", email: "p@example.test", role: "member", locale: "en", passwordHash: "x" }));
    for (const pageId of [page.projects, page.a]) app.db.insert(pagePermissions).values({ pageId, userId, role: "editor" }).run();
    const person = new Client(app);
    person.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
    const id = await item("Of A", page.a);
    const add = (project: string) => person.patch(`/api/databases/${page.projects}/rows/${project}`, { values: { [more.items]: { add: [id] } } });
    const answer = await add(page.b);
    expect([answer.statusCode, answer.json().error]).toEqual([400, "link_needs_editor"]);
    expect(cell(id, column.project)).toEqual([page.a]);
    app.db.delete(pagePermissions).where(eq(pagePermissions.userId, userId)).run();
  });

  describe("when a share ends while files are copied, and what is copied has just gone to another project of theirs", () => {
    /** Asks for a copy of `id`; before it is written, the owner moves the original and takes the share of its project back. */
    async function whileCopying(id: string, ask: () => Promise<LightMyRequestResponse>) {
      const { client, column, page, share, unshare } = tracker;
      const store = fileStore(app.config.dataDir);
      const file = randomUUID();
      await store.putBuffer(file, Buffer.from("body"), "text/plain");
      app.db.insert(attachments).values({ id: file, pageId: id, filename: "n.txt", size: 4, mimeType: "text/plain" }).run();
      const real = store.copy.bind(store);
      const spy = vi.spyOn(store, "copy").mockImplementationOnce(async (from: string, to: string) => {
        const copied = await real(from, to);
        ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.project]: [page.empty] } }));
        unshare("E", page.a);
        return copied;
      });
      const rows = () => app.db.$client.prepare("SELECT id FROM pages WHERE parent_id = ?").pluck().all(page.items) as string[];
      const before = rows();
      try {
        const answer = await ask();
        expect(spy).toHaveBeenCalledOnce();
        return {
          answer,
          projects: rows()
            .filter((one) => !before.includes(one))
            .map((one) => cell(one, column.project)),
        };
      } finally {
        spy.mockRestore();
        share("E", page.a, "editor");
      }
    }

    it("W11: leaves no copy without a project", async () => {
      const { client, page } = tracker;
      const id = await item("With a file", page.a);
      const { answer, projects } = await whileCopying(id, () => client.E.post(`/api/databases/${page.items}/rows/${id}/duplicate`, {}));
      expect(projects).toEqual([]);
      expect([answer.statusCode, answer.json().error]).toEqual([400, "project_needed"]);
    });

    it("W12: makes no item from a template in the project that is no longer theirs", async () => {
      const { client, column, page } = tracker;
      const { id } = ok(await client.O.post(`/api/databases/${page.items}/templates`, {})).template;
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { title: "With a file", values: { [column.project]: [page.a] } }));
      const { projects } = await whileCopying(id, () => client.E.post(`/api/databases/${page.items}/rows`, { title: "New", templateId: id, values: {} }));
      expect(projects).not.toContainEqual([page.a]);
      expect(projects).not.toContainEqual(null);
      ok(await client.O.request("DELETE", `/api/pages/${id}`));
    });
  });
});

const blockedName = () => columnNames[tracker.column.blockedBy]!;
const columnNames = {} as Record<string, string>;
let twinOfTalks = "";
const noteTwin = () => twinOfTalks;
beforeAll(async () => {
  const { client, page } = tracker;
  for (const { id, name, config } of ok(await client.O.get(`/api/databases/${page.items}/properties`)).properties) {
    columnNames[id] = name;
    if (id === more.talks) twinOfTalks = config.twinPropertyId;
  }
});
/** The items of a project as its editor is sent them. */
async function itemsSent(project: string) {
  return (ok(await searched(tracker, "E").get(`/api/databases/${tracker.page.projects}/rows/${project}`)).row.values[more.items] ?? []) as string[];
}

describe(line("An item with a hidden parent gets a new one"), () => {
  it.each(everyWay)("W6: it has one parent, the hidden one loses it, and the answer says nothing, with: %s", async (name) => {
    const { column, page } = tracker;
    const { parent, children } = column;
    const hidden = await item(`${SECRET} parent`, page.b);
    const seen = await item("Parent", page.a);
    const id = await item("Child", page.a, { [parent]: [hidden] });
    const without = await item("Child without", page.a);
    const shown = ok(await searched(tracker, "E").get(`/api/databases/${page.items}/rows/${id}`)).row.values;
    expect(shown[parent] ?? null).toBeNull();
    const answers = [];
    for (const one of [id, without]) answers.push(await ways[name].edit("E", one, { [parent]: [seen] }));
    answers.forEach(done);
    // Of a kind with that of an item that had none.
    if (name === "browser") expect(JSON.parse(answers[0]!.body).row.values[parent]).toEqual(JSON.parse(answers[1]!.body).row.values[parent]);
    expect([cell(id, parent), cell(hidden, children) ?? [], new Set(cell(seen, children) as string[])]).toEqual([[seen], [], new Set([id, without])]);
  });

  it.each(inJson)("W6: also from the side of the new parent, and for a hidden parent in the trash, with: %s", async (name) => {
    const { client, column, page } = tracker;
    const { parent, children } = column;
    for (const trashed of [false, true]) {
      const hidden = await item(`${SECRET} parent`, page.b);
      const seen = await item("Parent", page.a);
      const id = await item("Child", page.a, { [parent]: [hidden] });
      if (trashed) ok(await client.O.request("DELETE", `/api/pages/${hidden}`));
      done(await ways[name].edit("E", seen, { [children]: [id] }));
      expect([cell(id, parent), cell(hidden, children) ?? [], cell(seen, children)], String(trashed)).toEqual([[seen], [], [id]]);
      if (trashed) {
        ok(await client.O.post(`/api/pages/${hidden}/restore`));
        expect([cell(id, parent), cell(hidden, children) ?? []]).toEqual([[seen], []]);
      }
    }
  });

  it("W6: taking an item out of its parent leaves a hidden one alone", async () => {
    const { column, page } = tracker;
    const hidden = await item(`${SECRET} parent`, page.b);
    const id = await item("Child", page.a, { [column.parent]: [hidden] });
    done(await ways.browser.edit("E", id, { [column.parent]: [] }));
    expect([cell(id, column.parent), cell(hidden, column.children)]).toEqual([[hidden], [id]]);
  });
});

describe(line("Template with a hidden value"), () => {
  const template = async (title: string, project: string | null, values: Record<string, unknown> = {}) => {
    const { client, column, page } = tracker;
    const id = ok(await client.O.post(`/api/databases/${page.items}/templates`, {})).template.id as string;
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { title, values: { ...(project && { [column.project]: [project] }), ...values } }));
    return id;
  };

  it("W12: is offered in its own project, stored with the new item, and not in the answer", async () => {
    const { column, page } = tracker;
    const { sprint, blockedBy } = column;
    const own = await template("Template of A", page.a, { [sprint]: [page.sprint], [blockedBy]: [page.inB, page.plain], [column.estimate]: 8 });
    const others = [
      await template(`${SECRET} template`, page.b),
      await template(`${SECRET} template without`, null),
      await template("Template to read", more.viewed),
    ];
    const twin = ok(await tracker.client.O.get(`/api/databases/${page.items}/properties`)).properties.find(({ id }: Json) => id === sprint).config
      .twinPropertyId;
    const listed = ok(await searched(tracker, "E").get(`/api/databases/${page.items}?${new URLSearchParams({ page: page.a })}`)).database;
    expect(listed.templates.find(({ id }: Json) => id === own)).toMatchObject({ project: page.a });
    for (const name of ["browser", "API token"] as const) {
      const way = ways[name];
      // The template names the project where they don't.
      for (const values of [{}, { [column.project]: [page.a] }]) {
        const id = done(await way.make("E", values, { templateId: own, title: undefined }));
        expect([column.project, sprint, column.estimate].map((one) => cell(id, one))).toEqual([[page.a], [page.sprint], 8]);
        expect(new Set(cell(id, blockedBy) as string[])).toEqual(new Set([page.inB, page.plain]));
        expect(cell(page.sprint, twin)).toContain(id);
        expect(cell(page.inB, column.blocks)).toContain(id);
      }
      await refused(name, () => way.make("E", { [column.project]: [page.empty] }, { templateId: own }), refusals.nothing());
      for (const id of [...others, page.inA, page.inB, randomUUID()])
        for (const values of [{}, { [column.project]: [page.a] }]) await refused(name, () => way.make("E", values, { templateId: id }), refusals.nothing());
      for (const account of readers(name))
        await refused(name, () => way.make(account, { [column.project]: [page.a] }, { templateId: own }), refusals.nothing());
    }
  });

  it("W12: the default one is used in its own project, and without a word in no other", async () => {
    const { column, page } = tracker;
    const own = await template("Default of A", page.a, { [column.sprint]: [page.sprint], [column.estimate]: 13 });
    const other = await template(`${SECRET} default`, page.b, { [column.estimate]: 21 });
    const setDefault = (id: string | null) => app.db.update(pages).set({ defaultTemplateId: id }).where(eq(pages.id, page.items)).run();
    try {
      for (const name of everyWay) {
        const made = async (project: string) => {
          const id = done(await ways[name].make("E", { [column.project]: [project] }));
          return [cell(id, column.project), cell(id, column.sprint), cell(id, column.estimate)];
        };
        setDefault(own);
        expect(await made(page.a), name).toEqual([[page.a], [page.sprint], 13]);
        expect(await made(page.empty), name).toEqual([[page.empty], null, null]);
        // It doesn't choose the project of somebody who chose none, and says nothing of itself.
        if (name !== "button") await refused(name, () => ways[name].make("E", {}), refusals.project());
        setDefault(other);
        expect(await made(page.a), name).toEqual([[page.a], null, null]);
        if (name !== "button") await refused(name, () => ways[name].make("E", {}), refusals.project());
      }
    } finally {
      setDefault(null);
    }
  });
});

describe(line("Buttons: values in texts, formulas and web requests"), () => {
  it("W15: send what the person who presses may read, and nothing of what is hidden", async () => {
    const { client, column, page } = tracker;
    const got: string[] = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        got.push(`${decodeURIComponent(req.url!)} ${body}`);
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const hook = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const [secret, blocked] = [`${SECRET} column of B`, blockedName()];
    const id = await item("Pressed", page.a, { [column.blockedBy]: [page.plain, page.inB], [column.sprint]: [page.sprint], [column.parent]: [page.none] });
    const steps = [
      {
        type: "webhook",
        url: `${hook}/?sprint={{row.Sprint}}&estimate={{row.Estimate}}`,
        body: `{"blocked": "{{row.${blocked}}}", "secret": "{{row.${secret}}}"}`,
      },
      { type: "webhook", url: hook },
      {
        type: "webhook",
        url: hook,
        body: `{"blocked": "{{= length(prop("${blocked}"))}}", "all": "{{= join(prop("${blocked}"), ", ")}}", "sprint": "{{= length(prop("Sprint"))}}"}`,
      },
      { type: "update_row", values: { [more.note]: `{{row.${blocked}}} {{row.Sprint}} {{row.${secret}}} {{= length(prop("${blocked}"))}}` } },
    ];
    try {
      for (const account of ["E", "H"] as const) {
        ok(await press(account, id, steps));
        expect(got, account).toHaveLength(3);
        for (const text of got) withoutTrace(tracker, text, `${account}'s web request`);
        expect(got[1]).toContain('"Blockers"');
        expect(JSON.parse(got[2]!.slice(2))).toEqual({ blocked: "1", all: "Plain item", sprint: "0" });
        withoutTrace(tracker, String(cell(id, more.note)), "the item's text");
        got.length = 0;
        ok(await press(account, id, [{ type: "webhook", url: hook, body: `{"secret": "{{= prop("${secret}")}}"}` }]));
        expect(got.splice(0)).toEqual(['/ {"secret": ""}']);
      }
      ok(await press("O", id, steps));
      expect(got.join()).toContain(`"${secret}":""`);
      expect(got.join()).toContain(page.inB);
      got.length = 0;
      // What the owner reads stands in a text now, which others would read.
      ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [more.note]: null } }));
      // Whoever may only read the item changes nothing with it, and one they can't read has no button.
      for (const account of ["G", "V"] as const) expect((await press(account, id, steps.slice(3))).statusCode, account).toBe(404);
      const refusals = [];
      for (const other of [page.inB, page.none, randomUUID()]) refusals.push((await press("E", other, steps)).body);
      expect(new Set(refusals).size).toBe(1);
      expect(got).toEqual([]);
    } finally {
      server.close();
      ok(
        await client.O.patch(`/api/databases/${page.items}/properties/${more.go}`, {
          config: { button: { label: "Go", color: "blue", steps: [], form: null } },
        }),
      );
    }
  });

  it("W15: leave a column they aren't sent as it is, as if it weren't there any more", async () => {
    const { column, page } = tracker;
    const values = (hidden: string, text: string) => ({ [hidden]: text, [more.note]: "Written" });
    for (const account of ["E", "H"] as const) {
      const id = await item("Pressed", page.a);
      const answers = [];
      for (const hidden of [column.ofB, more.secretFile, randomUUID()]) {
        ok(await tracker.client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [more.note]: null } }));
        const answer = await press(account, id, [{ type: "update_row", values: values(hidden, "not a value of a file") }]);
        answers.push([answer.statusCode, answer.body]);
        expect([cell(id, column.ofB), cell(id, more.note)], account).toEqual([null, "Written"]);
      }
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size, account).toBe(1);
      expect(answers[0]![0]).toBe(200);
      // Also when the text there is no value of the column.
      ok(await press(account, id, [{ type: "update_row", values: { [more.secretNumber]: "many" } }]));
      expect((await press("O", id, [{ type: "update_row", values: { [more.secretNumber]: "many" } }])).statusCode).toBe(400);
      const made = ok(
        await press(account, id, [{ type: "add_row", databaseId: page.items, values: { ...values(column.ofB, "x"), [column.project]: page.a } }]),
      );
      expect([cell(made.created[0].id, column.ofB), cell(made.created[0].id, more.note)]).toEqual([null, "Written"]);
      ok(await press("O", id, [{ type: "update_row", values: values(column.ofB, "After") }]));
      expect(cell(id, column.ofB)).toBe("After");
      ok(await tracker.client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.ofB]: null } }));
    }
  });

  it("W15: find by name only people they know, unless the owner of the button wrote it, and quote nothing of the steps", async () => {
    const { column, page, ids } = tracker;
    const id = await item("Pressed", page.a);
    app.db.update(users).set({ email: "v@example.test" }).where(eq(users.id, ids.V)).run();
    const { name, email } = app.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, ids.V)).get()!;
    const lead = (value: string) => [{ type: "update_row", values: { [column.lead]: value } }];
    const write = async (text: string) => ok(await tracker.client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [more.note]: text } }));
    for (const text of [name, email]) {
      await write(text);
      ok(await press("E", id, lead("{{row.Note}}")));
      expect(cell(id, column.lead), text).toEqual([ids.V]);
    }
    ok(await press("E", id, lead(name)));
    const told = [];
    for (const text of [`${SECRET} account`, "stranger@example.test", "Nobody of that name"]) {
      await write(text);
      const answer = await press("E", id, lead("{{row.Note}}"));
      told.push([answer.statusCode, answer.json().error, answer.json().message]);
      expect(cell(id, column.lead)).toEqual([ids.V]);
    }
    expect(new Set(told.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(told[0]!.slice(0, 2)).toEqual([400, "unknown_person"]);
    await write("");
    // Written there by the owner, of somebody who can't open the item: whether there is such an account isn't told.
    const [stranger, nobody] = [await press("E", id, lead("stranger@example.test")), await press("E", id, lead("nobody@example.test"))];
    expect([stranger.statusCode, stranger.body]).toEqual([nobody.statusCode, nobody.body]);
    expect(nobody.json().error).toBe("unknown_person");
    // In a button of their own they wrote the name themselves: it finds nobody they don't know.
    const own = async (value: string) => {
      const step = { type: "add_row", databaseId: page.items, values: { [column.project]: page.a, [column.lead]: value } };
      const config = { label: "Go", color: "blue", steps: [step], form: null };
      await writeContent(app.collab, app.db, page.below, { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "own", config } }] });
      const source = { kind: "block", pageId: page.below, blockId: "own" };
      const { statusCode, body } = await inBrowser("E").post("/api/buttons/run", { now: "2026-11-02T08:30", source });
      return [statusCode, body.replace(value, "…")];
    };
    expect(await own("stranger@example.test")).toEqual(await own("nobody@example.test"));
    expect((await own(email))[0]).toBe(200);
    // What is wrong with a step is told without what stands in it.
    const steps = [
      [{ type: "update_row", values: { [column.estimate]: `${SECRET} number` } }],
      [{ type: "update_row", values: { [more.note]: `{{= prop("${SECRET}" }}` } }],
      [{ type: "webhook", url: `http://${SECRET}.invalid/`, body: "" }],
    ];
    for (const step of steps) {
      const answer = await press("E", id, step);
      expect(answer.statusCode).toBeGreaterThanOrEqual(400);
      expect(answer.body).not.toMatch(new RegExp(SECRET, "i"));
      expect((await press("O", id, step)).body).toMatch(new RegExp(SECRET, "i"));
    }
  });

  it("W15: read nothing of an item again when access ends while the steps run", async () => {
    const { page, ids } = tracker;
    for (const [account, shared] of [
      ["E", page.a],
      ["S", page.alone],
    ] as const) {
      const id = account === "S" ? page.alone : await item("Pressed", page.a);
      const steps = [
        { type: "update_row", values: { [more.note]: "First" } },
        { type: "webhook", url: "http://example.test/", body: "{{row.Note}}" },
      ];
      ok(
        await tracker.client.O.patch(`/api/databases/${page.items}/properties/${more.go}`, {
          config: { button: { label: "Go", color: "blue", steps, form: null } },
        }),
      );
      const run = (ends: boolean) => {
        const source = { kind: "column" as const, databaseId: page.items, propertyId: more.go!, rowId: id };
        const button = readButton(app.db, app.collab, requirePageRole(app.db, ids[account], id, "viewer").page, source)!;
        const user = app.db.select().from(users).where(eq(users.id, ids[account])).get()!;
        const execution = buttonExecution(app.db, "http://localhost", { user, anonymous: false }, button, { now: "2026-11-02T08:30", form: {} });
        expect(execution.next().value).toMatchObject({ type: "update_row" });
        app.db.$client.prepare("UPDATE pages SET props = json_set(props, '$.' || json_quote(?), 'Written meanwhile') WHERE id = ?").run(more.note, id);
        if (ends) tracker.unshare(account, shared);
        return execution.next().value as Json;
      };
      expect(run(false).body, account).toBe("Written meanwhile");
      app.db.$client.prepare("UPDATE pages SET props = json_remove(props, '$.' || json_quote(?)) WHERE id = ?").run(more.note, id);
      expect(run(true).body, account).toBe("");
      tracker.share(account, shared, "editor");
    }
  });

  it("W15: add no row to a database they can't read, and say so as for one that isn't there", async () => {
    const { page } = tracker;
    const answers = [];
    for (const databaseId of [page.sprints, randomUUID()]) {
      const before = everything();
      answers.push((await press("E", page.plain, [{ type: "add_row", databaseId, values: {} }])).body);
      expect(everything()).toBe(before);
    }
    expect(answers[0]).toBe(answers[1]);
  });
});

describe("what an editor of single rows is told beforehand, so that nothing is offered that would be refused", () => {
  const rights = ({ limits, createIn, accessPropertyId }: Json) => ({ limits, createIn, accessPropertyId });

  it("names the cells they can't change and where they may add rows, beside the database and beside a row", async () => {
    const { column, page } = tracker;
    for (const account of ["E", "H", "T"] as const) {
      const browser = inBrowser(account);
      const { database } = ok(await browser.get(`/api/databases/${page.items}`));
      expect(database.limits, account).toEqual({ kept: [column.project], readers: true });
      expect(database.accessPropertyId, account).toBe(column.project);
      expect(database.createIn, account).toContain(page.a);
      expect(database.createIn, account).not.toContain(page.b);
      expect(rights(ok(await browser.get(`/api/databases/${page.items}/rows/${page.plain}`))), account).toEqual(rights(database));
    }
    // An item alone: they may add none.
    expect(rights(ok(await inBrowser("S").get(`/api/databases/${page.items}/rows/${page.alone}`)))).toEqual({
      limits: { kept: [column.project], readers: true },
    });
    // A project alone: its key and the items that leave it.
    const ofA = ok(await inBrowser("E").get(`/api/databases/${page.projects}/rows/${page.a}`));
    expect(rights(ofA)).toEqual({ limits: { fixed: [more.key], kept: [more.items] } });
    // To whoever may only read it, or may change all of it, there is nothing to say; nor to a device.
    for (const account of ["G", "V", "O"] as const) {
      const browser = inBrowser(account);
      expect(rights(ok(await browser.get(`/api/databases/${page.items}/rows/${page.plain}`))), account).toEqual({});
      expect(ok(await browser.get(`/api/databases/${page.items}`)).database.limits, account).toBeUndefined();
    }
  });

  it("offers for a person cell those of their directory who can read the row, and answers for a hidden row like for an invented one", async () => {
    const { ids, page, client } = tracker;
    for (const account of ["E", "T"] as const) {
      const browser = inBrowser(account);
      const { people } = ok(await browser.get(`/api/databases/${page.items}/rows/${page.plain}/people`)) as { people: { id: string; name: string }[] };
      const directory = ok(await client[account].get("/api/users")).users.map(({ id }: Json) => id);
      const offered = people.map(({ id }) => id);
      expect(offered, account).toContain(ids[account]);
      expect(offered, account).not.toContain(ids.S);
      expect(offered, account).not.toContain(more.stranger);
      expect(
        offered.filter((id) => !directory.includes(id)),
        account,
      ).toEqual([]);
      for (const id of offered) expect((await ways.browser.edit(account, page.plain, { [tracker.column.lead]: [id] })).status, account).toBe(200);
      const answers = new Set<string>();
      for (const id of [page.inB, page.none, page.two, page.b, page.a, randomUUID()]) {
        // T reads all of these, and may change none.
        const answer = await browser.get(`/api/databases/${page.items}/rows/${id}/people`);
        answers.add(`${answer.statusCode} ${answer.body}`);
      }
      const invented = await browser.get(`/api/databases/${randomUUID()}/rows/${page.plain}/people`);
      expect([...answers], account).toEqual([`404 ${invented.body}`]);
    }
    for (const account of ["G", "V"] as const)
      expect((await inBrowser(account).get(`/api/databases/${page.items}/rows/${page.plain}/people`)).statusCode).toBe(404);
    expect(ok(await inBrowser("S").get(`/api/databases/${page.items}/rows/${page.alone}/people`)).people.map(({ id }: Json) => id)).toContain(ids.S);
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.plain}`, { values: { [tracker.column.lead]: null } }));
  });

  it("says whether they may trash an item or a project, where their role on it doesn't", async () => {
    const { page, share, unshare } = tracker;
    const may = async (account: Account, id: string) => ok(await inBrowser(account).get(`/api/pages/${id}`)).page.mayTrash;
    for (const account of ["E", "H", "T", "S"] as const) expect(await may(account, account === "S" ? page.alone : page.plain), account).toBe(true);
    for (const account of ["G", "V", "O"] as const) expect(await may(account, page.plain), account).toBeUndefined();
    expect(await may("E", page.a)).toBeUndefined();
    unshare("E", page.a);
    share("E", page.a, "full");
    // Full access to a project alone isn't enough to trash it.
    expect(await may("E", page.a)).toBe(false);
    unshare("E", page.a);
    share("E", page.a, "editor");
    expect(await may("O", page.a)).toBeUndefined();
  });

  it("says none of it with access to a part switched off", async () => {
    const { page } = tracker;
    usePartialDatabases(false);
    expect(rights(ok(await tracker.client.S.get(`/api/databases/${page.items}/rows/${page.alone}`)))).toEqual({});
    expect(ok(await tracker.client.S.get(`/api/pages/${page.alone}`)).page).not.toHaveProperty("mayTrash");
  });
});

describe(line("Trash or key of project A"), () => {
  const whole = () => [403, "needs_whole_database", said("error.projectTrash")];
  const says = (answer: LightMyRequestResponse) => [answer.statusCode, answer.json().error, answer.json().message];

  it("W10: an editor of a project trashes its items, one or several", async () => {
    const { column, page, client } = tracker;
    const trashed = (id: string) => !!app.db.select().from(pages).where(eq(pages.id, id)).get()!.deletedAt;
    const inTrash = [];
    for (const account of ["E", "H", "T"] as const) {
      const one = await item("To trash", page.a, { [column.blockedBy]: [page.inB] });
      ok(await inBrowser(account).request("DELETE", `/api/pages/${one}`));
      const [two, three, four] = [await item("To trash", page.a), await item("To trash", page.a), await item("To trash", page.a)];
      ok(await inBrowser(account).post(`/api/databases/${page.items}/rows/delete`, { ids: [two] }));
      ok(await withToken(account, "DELETE", `/api/pages/${three}`));
      done(await assistant(account, "trash_page", { pageId: four }));
      inTrash.push(one, two, three, four);
    }
    expect(inTrash.map(trashed)).toEqual(inTrash.map(() => true));
    ok(await client.O.post(`/api/pages/${inTrash[0]}/restore`));
    // Of the others, only what they may edit; a hidden one is unknown.
    for (const account of ["G", "V"] as const) expect((await searched(tracker, account).request("DELETE", `/api/pages/${page.plain}`)).statusCode).toBe(404);
    expect((await searched(tracker, "E").request("DELETE", `/api/pages/${more.ofViewed}`)).statusCode).toBe(404);
    const answers = new Set<string>();
    for (const id of [page.inB, page.none, page.two, page.b, randomUUID()]) {
      answers.add((await searched(tracker, "E").request("DELETE", `/api/pages/${id}`)).body);
      answers.add((await searched(tracker, "E").post(`/api/databases/${page.items}/rows/delete`, { ids: [id] })).body);
      answers.add((await withToken("E", "DELETE", `/api/pages/${id}`)).body);
    }
    expect(answers.size).toBe(1);
    expect([page.plain, page.inB, page.none, page.two].map(trashed)).toEqual([false, false, false, false]);
  });

  it("W10: nobody with the project alone trashes it or changes its key, not even with full access to it", async () => {
    const { client, page, share, unshare } = tracker;
    for (const role of ["editor", "full"] as const) {
      unshare("E", page.a);
      share("E", page.a, role);
      const before = everything();
      expect(says(await searched(tracker, "E").request("DELETE", `/api/pages/${page.a}`)), role).toEqual(whole());
      expect(says(await searched(tracker, "E").post(`/api/databases/${page.projects}/rows/delete`, { ids: [page.a] })), role).toEqual(whole());
      expect(says(await withToken("E", "DELETE", `/api/pages/${page.a}`)), role).toEqual(whole());
      expect((await assistant("E", "trash_page", { pageId: page.a })).message, role).toBe(whole()[2]);
      const key: [number, string, string] = [400, "needs_whole_database", said("error.projectKey", "Key")];
      for (const name of inJson)
        for (const value of ["NEW", "", null]) await refused(name, () => ways[name].edit("E", page.a, { [more.key]: value }, {}, page.projects), key);
      // Its other cells are theirs to change, and the key can come along as it is.
      done(await ways.browser.edit("E", page.a, { [more.key]: "A" }, { title: "Project A" }, page.projects));
      expect(everything().replace(/"position".*?,/g, "")).toBe(before.replace(/"position".*?,/g, ""));
      // On an iPad, whose commands ask the same.
      const { command, trash } = await deviceOf("E");
      expect(refusal(await trash(page.a)).slice(0, 2), role).toEqual(["refused", "no_permission"]);
      const keyed = { id: page.a, databaseId: page.projects, values: { [more.key]: "NEW" } };
      expect(refusal(await command("row.setCells", keyed)), role).toEqual(["refused", "validation", key[2]]);
      expect(cell(page.a, more.key)).toBe("A");
      expect(everything().replace(/"position".*?,/g, "")).toBe(before.replace(/"position".*?,/g, ""));
    }
    // The same command from somebody with the whole database.
    expect((await (await deviceOf("O")).trash(page.empty)).outcome).toBe("applied");
    ok(await client.O.post(`/api/pages/${page.empty}/restore`));
    // Nor do they bring it back, or delete it for good.
    ok(await client.O.request("DELETE", `/api/pages/${page.empty}`));
    unshare("E", page.empty);
    share("E", page.empty, "full");
    for (const [method, url] of [
      ["POST", `/api/pages/${page.empty}/restore`],
      ["DELETE", `/api/pages/${page.empty}/permanent`],
    ] as const)
      expect(says(await searched(tracker, "E").request(method, url)), url).toEqual(whole());
    ok(await client.O.post(`/api/pages/${page.empty}/restore`));
    ok(await client.O.patch(`/api/databases/${page.projects}/rows/${page.empty}`, { values: { [more.key]: "EMPTY" } }));
    for (const id of [page.a, page.empty]) {
      unshare("E", id);
      share("E", id, "editor");
    }
  });
});

describe(line("Files, pictures, drawings, notes on files"), () => {
  const boundary = "nibloft-test-boundary";
  const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const form = (fields: Record<string, string>, bytes: Buffer, filename: string) =>
    Buffer.concat([
      Buffer.from(
        Object.entries(fields)
          .map(([name, value]) => field(name, value))
          .join(""),
      ),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
  const send = (account: Account, url: string, fields: Record<string, string>, bytes: Buffer, name = "File.pdf") =>
    searched(tracker, account).post(url, form(fields, bytes, name), {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      "idempotency-key": randomUUID(),
    });
  let pdf: Buffer;
  beforeAll(async () => void (pdf = await fs.readFile(new URL("fixtures/rent.pdf", import.meta.url))));
  const says = (answer: LightMyRequestResponse) => [answer.statusCode, answer.json().error, answer.json().message];

  it("W14: a file as an item goes into a project of theirs, and its files are read with it", async () => {
    const { column, page } = tracker;
    const make = (account: Account, project: string | null, databaseId = page.items) =>
      send(account, "/api/file-pages", { databaseId, props: JSON.stringify(project ? { [column.project]: [project] } : {}) }, pdf);
    const answer = await make("E", page.a);
    expect(answer.statusCode, answer.body).toBe(201);
    const made = answer.json().page.id as string;
    expect(cell(made, column.project)).toEqual([page.a]);
    const before = everything();
    // This route has one code for all that is wrong with the form.
    const like = ([status, , message]: [number, string, string]) => [status, "validation", message];
    expect(says(await make("E", null))).toEqual(like(refusals.project()));
    expect(says(await make("E", more.viewed))).toEqual(like(refusals.editor()));
    for (const id of [page.b, randomUUID()]) expect(says(await make("E", id))).toEqual(like(refusals.unknown()));
    for (const account of ["G", "V", "S"] as const) expect(says(await make(account, page.a))).toEqual(says(await make(account, page.a, randomUUID())));
    expect(everything()).toBe(before);
    // The one route here that takes a device too.
    const onDevice = async (account: Account, project: string, databaseId = page.items) => {
      const payload = form({ databaseId, props: JSON.stringify({ [column.project]: [project] }) }, pdf, "File.pdf");
      const headers = { ...(await tracker.device(account)), "content-type": `multipart/form-data; boundary=${boundary}`, "idempotency-key": randomUUID() };
      const answer = await app.inject({ method: "POST", url: "/api/file-pages", headers, payload });
      look(account, answer.body, "file page");
      return answer;
    };
    const sent = await onDevice("E", page.a);
    expect(sent.statusCode, sent.body).toBe(201);
    const after = everything();
    for (const id of [page.b, randomUUID()]) expect(says(await onDevice("E", id))).toEqual(like(refusals.unknown()));
    for (const account of ["G", "V", "S"] as const) expect(says(await onDevice(account, page.a))).toEqual(says(await onDevice(account, page.a, randomUUID())));
    expect(everything()).toBe(after);
  });

  it("are read by who reads the item, and unknown to everybody else", async () => {
    const { client, page } = tracker;
    const upload = async (id: string, name: string) =>
      ok(await client.O.post(`/api/pages/${id}/attachments`, form({}, pdf, name), { "content-type": `multipart/form-data; boundary=${boundary}` }));
    const idOf = (answer: Json) => (answer.attachment?.id ?? answer.id) as string;
    const [seen, hidden] = [idOf(await upload(page.inA, "Seen.pdf")), idOf(await upload(page.inB, `${SECRET}.pdf`))];
    for (const account of ["G", "E", "V", "H"] as const)
      for (const end of ["", "/info", "/annotations"]) {
        const read = await client[account].get(`/api/attachments/${seen}${end}`);
        expect(read.statusCode, `${account}${end}`).toBe(200);
        const [asked, invented] = [
          await searched(tracker, account).get(`/api/attachments/${hidden}${end}`),
          await searched(tracker, account).get(`/api/attachments/${randomUUID()}${end}`),
        ];
        expect([asked.statusCode, asked.body], `${account}${end}`).toEqual([invented.statusCode, invented.body]);
        expect(asked.statusCode).toBe(404);
      }
    const batch = { operations: [{ op: "delete", id: randomUUID() }] };
    const answers = [];
    for (const id of [hidden, randomUUID()]) answers.push((await searched(tracker, "E").post(`/api/attachments/${id}/annotations/batch`, batch)).body);
    expect(answers[0]).toBe(answers[1]);
  });

  it("go into a cell of an item they may edit, not into a column that isn't one of its project", async () => {
    const { client, page } = tracker;
    const upload = async (account: Account, rowId: string, propertyId: string) => {
      const uploadId = timeOrderedId();
      const url = `/api/databases/${page.items}/rows/${rowId}`;
      const answer = await client[account].request("PATCH", `${url}?${new URLSearchParams({ propertyId, uploadId })}`, form({}, pdf, "File.pdf"), {
        "content-type": `multipart/form-data; boundary=${boundary}`,
      });
      withoutTrace(tracker, answer.body, "upload into a cell");
      if (answer.statusCode !== 200) return says(answer);
      const saved = await client[account].patch(url, { fileUploads: { propertyId, ids: [uploadId] } });
      withoutTrace(tracker, saved.body, "upload into a cell");
      return [saved.statusCode];
    };
    expect(await upload("E", page.inA, more.file)).toEqual([200]);
    expect(cell(page.inA, more.file)).toHaveLength(1);
    const unknown = await upload("E", page.inA, randomUUID());
    expect(unknown[0]).toBe(404);
    expect(await upload("E", page.inA, more.secretFile)).toEqual(unknown);
    expect(await upload("E", page.inB, more.file)).toEqual(unknown);
    for (const account of ["G", "V"] as const) expect((await upload(account, page.inA, more.file))[0], account).toBe(404);
  });
});

it("leaves the same record, activity and notices as any other write, and none that tells of a hidden row", async () => {
  const { client, column, ids, page } = tracker;
  const { id: status } = ok(await client.O.post(`/api/databases/${page.items}/properties`, { name: "Status", type: "status", config: {} })).property;
  ok(await client.O.put(`/api/databases/${page.items}/task-columns`, { status, assignee: column.lead, due: more.due }));
  const hidden = await item(`${SECRET} parent`, page.b);
  const [seen, first] = [await item("Parent", page.a), await item("First", page.a, { [more.due]: { start: "2027-02-01", end: null } })];
  const day = { start: "2027-02-02", end: null };
  // One with hidden rows wherever one can be, and one without.
  const full = await item("Told of", page.a, {
    [column.parent]: [hidden],
    [column.blockedBy]: [first, page.inB],
    [more.main]: [page.notShared],
    [column.sprint]: [page.sprint],
    [more.due]: day,
  });
  const bare = await item("Told of", page.a, { [column.blockedBy]: [first], [more.due]: day });
  for (const account of ["G", "V", "H"] as const) for (const id of [full, bare]) ok(await client[account].put(`/api/pages/${id}/watch`, { watching: true }));
  const since = Number(app.db.$client.prepare("SELECT max(id) AS id FROM row_changes").pluck().get());
  for (const id of [full, bare]) {
    done(
      await ways.browser.edit("E", id, {
        [column.parent]: [seen],
        [column.blockedBy]: [first, page.plain],
        [more.main]: [more.seen],
        [column.sprint]: [],
        [column.lead]: [ids.V],
      }),
    );
    done(await ways.browser.edit("E", id, { [column.blockedBy]: [first], [column.project]: [page.empty] }));
    done(await ways.browser.edit("E", id, { [column.project]: [page.a] }));
  }
  // Moves both, as they wait for it.
  done(await ways.browser.edit("E", first, { [more.due]: { start: "2027-02-04", end: null } }));

  const lines = app.db.$client.prepare("SELECT row_id AS row, actor_id AS actor FROM row_changes WHERE id > ? AND row_id IN (?, ?)").all(since, full, bare) as {
    row: string;
    actor: string;
  }[];
  expect(new Set(lines.map(({ actor }) => actor))).toEqual(new Set([ids.E]));
  const activity = async (account: Account, id: string) => {
    const { entries } = ok(await searched(tracker, account).get(`/api/pages/${id}/activity`)) as ActivityPage;
    return entries.map(told);
  };
  for (const account of ["G", "V", "H", "E"] as const) {
    const [one, other] = [await activity(account, full), await activity(account, bare)];
    // H, who reads one of the two projects, knows it since it came back.
    expect(one.length, account).toBeGreaterThanOrEqual(account === "H" ? 1 : 5);
    // E and nobody else reads the note that was chosen, and all read the rest alike.
    expect(one, account).toEqual(other);
  }
  expect((await activity("V", full)).join("\n")).toContain("Parent");
  // The owner is told what was there.
  expect((ok(await client.O.get(`/api/pages/${full}/activity`)) as ActivityPage).entries.map(told).join("\n")).toContain(`${SECRET} note`);

  await app.eventDelivery.idle();
  await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  for (const account of ["G", "V", "H"] as const) {
    const { groups } = ok(await searched(tracker, account).get("/api/notices?list=open")) as { groups: NoticeGroup[] };
    const [one, other] = [full, bare].map((id) =>
      groups
        .filter(({ pageId }) => pageId === id)
        .flatMap(({ notices }) => notices.map(({ id: _id, at: _at, ...notice }) => JSON.stringify(notice).replaceAll(id, "…"))),
    );
    expect(one!.length, account).toBeGreaterThan(0);
    expect(one, account).toEqual(other);
  }
});

it("tests every line of the matrix that names this suite", () => {
  expect([...tested].sort()).toEqual(matrix.flatMap(({ place, suite }) => (suite === "writes" ? [place] : [])).sort());
});
