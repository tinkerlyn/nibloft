import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mobileCommandResultsSchema, type DatabaseData, type DatabaseRow } from "@nibloft/shared";
import type { KeyImportPreview } from "@nibloft/shared/row-keys";
import { rowKeyText } from "@nibloft/shared/row-keys";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { newOperation } from "../src/change-context.js";
import { openDb, type Db, type DbLike } from "../src/db/index.js";
import { itemKeys } from "../src/db/schema.js";
import { recordChanges } from "../src/row-changes.js";
import { insertRow } from "../src/row-creation.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** New rows that are to have a certain key (WEB-7), so that somebody who comes from another tracker keeps the old numbers. */

let app: FastifyInstance;
let boris: Client;
let space: string;
let items: string;
let projects: string;
/** The columns: ID and project of the items, key of the projects. */
let ref: string;
let project: string;
let key: string;
let web: string;
let mobile: string;

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const newDatabase = async (title: string) => ok(await boris.post("/api/databases", { workspaceId: space, parentId: null, title })).database.id as string;
const column = async (name: string, type: string, config = {}, id = items, twoWay = false) =>
  ok(await boris.post(url("/properties", id), { name, type, config, twoWay })).property as { id: string; config: Record<string, any> };
const post = (body: Record<string, unknown>, who = boris, id = items) => who.post(url("/rows", id), body);
const add = async (values: Record<string, unknown> = {}, id = items) => ok(await post({ values }, boris, id)).row as DatabaseRow;
const wish = (wished: string | number, values: Record<string, unknown> = { [project]: [web] }, who = boris) => post({ values, keys: { Ref: wished } }, who);
const made = async (wished: string | number, values?: Record<string, unknown>) => ok(await wish(wished, values)).row as DatabaseRow;
const edit = (id: string, values: Record<string, unknown>, database = items) => boris.patch(url(`/rows/${id}`, database), { values });
const trash = async (id: string) => ok(await boris.delete(`/api/pages/${id}`));
const purge = async (id: string) => (await trash(id), ok(await boris.delete(`/api/pages/${id}/permanent`)));
const load = async (id = items) => ok(await boris.get(url("", id))).database as DatabaseData;
/** What the rows of a database show in "Ref", in the order they stand. */
const texts = async (id = items) => {
  const { rows, properties } = await load(id);
  const own = properties.find((p) => p.name === "Ref")!;
  return rows.map((row) => rowKeyText(own.config, row.values[own.id], row.keys?.[own.id]));
};
const switchOn = async (extra: Record<string, unknown> = {}, numberBy = {}) =>
  ok(await boris.put(url(`/properties/${ref}/meaning`), { numberBy: { relationPropertyId: project, keyPropertyId: key, ...numberBy }, ...extra }));
const raw = () => app.db.$client;
/** Everything the numbering has stored, and how many rows there are. */
const state = () => [
  raw().prepare("SELECT * FROM item_keys ORDER BY property_id, key").all(),
  raw().prepare("SELECT * FROM id_counters ORDER BY property_id, prefix").all(),
  raw().prepare("SELECT count(*) FROM pages").pluck().get(),
  raw().prepare("SELECT count(*) FROM row_changes").pluck().get(),
];
const counterOf = (prefix: string) => raw().prepare("SELECT next FROM id_counters WHERE property_id = ? AND prefix = ?").pluck().get(ref, prefix);
const importCsv = (csv: string, extra: Record<string, unknown> = { keepKeys: true }, who = boris, id = items) => who.post(url("/import", id), { csv, ...extra });
const previewCsv = async (csv: string) => ok<KeyImportPreview>(await boris.post(url("/import/keys"), { csv }));
const refusal = (res: LightMyRequestResponse) => {
  expect(res.statusCode, res.body).toBe(409);
  const { error, problems } = res.json();
  expect(error).toBe("keys_refused");
  return (problems as { key: string; problem: string; line?: number }[]).map(({ key, problem, line }) => (line ? `${line} ${key} ${problem}` : `${key} ${problem}`));
};

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  items = await newDatabase("Items");
  projects = await newDatabase("Projects");
  key = (await column("Key", "text", {}, projects)).id;
  ref = (await column("Ref", "unique_id", { prefix: "TASK" })).id;
  project = (await column("Project", "relation", { databaseId: projects }, items, true)).id;
  const titled = async (title: string, value: string) => ok(await post({ title, values: { [key]: value } }, boris, projects)).row.id as string;
  web = await titled("Website", "WEB");
  mobile = await titled("App", "APP");
});
afterEach(() => app.close());

describe("one row", () => {
  it("can be created with the wished key WEB-7; a second one with the same key is refused", async () => {
    await switchOn();
    const row = await made("WEB-7");
    expect([row.keys?.[ref], row.values[ref]]).toEqual(["WEB-7", 7]);
    const before = state();
    const again = await wish("WEB-7");
    expect(refusal(again)).toEqual(["WEB-7 taken"]);
    expect(again.json().message).toContain("WEB-7");
    expect(state()).toEqual(before);
    // The counter is behind it.
    await add({ [project]: [web] });
    expect(await texts()).toEqual(["WEB-7", "WEB-8"]);
  });

  it("with next number 101: three items are 101 to 103, the next is 104, WEB-7 still works and 105 follows", async () => {
    for (let i = 0; i < 3; i++) await add({ [project]: [web] });
    await switchOn({ next: { [web]: 101 } });
    await add({ [project]: [web] });
    expect(await texts()).toEqual(["WEB-101", "WEB-102", "WEB-103", "WEB-104"]);
    await made("WEB-7");
    await add({ [project]: [web] });
    expect((await texts()).slice(4)).toEqual(["WEB-7", "WEB-105"]);
    const lower = await boris.put(url(`/properties/${ref}/meaning`), { next: { [web]: 50 } });
    expect([lower.statusCode, lower.json().error]).toEqual([400, "next_number_low"]);
    expect(counterOf("WEB")).toBe(106);
  });

  it("gets its key in any case and by the column's id or name, stored in capitals", async () => {
    await switchOn({}, { prefix: "GEN" });
    for (const [keys, values, text] of [
      [{ [ref]: " web-7 " }, { [project]: [web] }, "WEB-7"],
      [{ ref: "App-7" }, { [project]: [mobile] }, "APP-7"],
      // Without a project: the prefix of the rows without one.
      [{ Ref: "gen-3" }, {}, "GEN-3"],
    ] as const)
      expect(ok(await post({ keys, values })).row.keys[ref]).toBe(text);
  });

  it("is refused a key that isn't one, or not one of its project", async () => {
    await switchOn();
    const nameless = await add({}, projects);
    const before = state();
    for (const [wished, values, problem] of [
      ["APP-7", { [project]: [web] }, "project"],
      ["OLD-7", { [project]: [web] }, "project"],
      ["WEB-7", {}, "project"],
      ["WEB-7", { [project]: [nameless.id] }, "project"],
      ...["7", 7, "WEB", "WEB-", "WEB-0", "WEB-07", "WEB--7", "WEB-1.5", "WEB-7x", `WEB-${10 ** 12}`].map((text) => [text, { [project]: [web] }, "format"] as const),
    ] as const)
      expect(refusal(await wish(wished, values)), String(wished)).toEqual([`${wished} ${problem}`.toUpperCase().replace(/[A-Z]+$/, problem)]);
    expect(state()).toEqual(before);
    for (const [keys, error] of [
      [{ Nothing: "WEB-1" }, "unknown_property"],
      [{ Project: "WEB-1" }, "not_an_id_column"],
      [{ Ref: "WEB-1", [ref]: "WEB-2" }, "not_an_id_column"],
      [{ Ref: null }, "invalid_input"],
      [["WEB-1"], "invalid_input"],
    ] as const) {
      const res = await post({ keys, values: { [project]: [web] } });
      expect([res.statusCode, res.json().error]).toEqual([400, error]);
    }
    expect(state()).toEqual(before);
    ok(await boris.delete(url(`/properties/${project}`)));
    expect(refusal(await wish("WEB-7", {}))).toEqual(["WEB-7 paused"]);
  });

  it("in a column that counts all rows together: the number, with or without the prefix", async () => {
    for (const [wished, number] of [
      [7, 7],
      ["9", 9],
      ["task-3", 3],
    ] as const)
      expect((await made(wished, {})).values[ref]).toBe(number);
    expect((await add()).values[ref]).toBe(10);
    for (const [wished, problem] of [
      ["TASK-7", "taken"],
      [10, "taken"],
      ["WEB-8", "format"],
      ["-8", "format"],
      [1.5, "format"],
    ] as const)
      expect(refusal(await wish(wished, {}))).toEqual([`${wished} ${problem}`]);
    expect(await texts()).toEqual(["TASK-7", "TASK-9", "TASK-3", "TASK-10"]);
  });

  it("gets the same answer for a key in use, an old one, one in the trash and one deleted for good", async () => {
    await switchOn();
    await made("WEB-1");
    ok(await edit((await made("WEB-2")).id, { [project]: [mobile] }));
    await trash((await made("WEB-3")).id);
    await purge((await made("WEB-4")).id);
    const answers = [];
    for (const n of [1, 2, 3, 4]) {
      const { statusCode, body } = await wish(`WEB-${n}`);
      answers.push([statusCode, body.replaceAll(`WEB-${n}`, "KEY")]);
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(JSON.parse(answers[0]![1] as string)).toEqual({
      error: "keys_refused",
      message: "La clé « KEY » a déjà été utilisée.",
      problems: [{ key: "KEY", problem: "taken", column: "Ref" }],
    });
  });

  /** Refused as a wish for one row, in a file and by the check of the file; nothing changes. */
  const takenEverywhere = async (wished: string, values: Record<string, unknown> = {}, projectName = "") => {
    const before = state();
    const csv = `Name,Ref,Project\nNew,${wished},${projectName}`;
    expect(refusal(await wish(wished, values))).toEqual([`${wished} taken`]);
    expect(refusal(await importCsv(csv))).toEqual([`2 ${wished} taken`]);
    expect((await previewCsv(csv)).problems.map((p) => `${p.key} ${p.problem}`)).toEqual([`${wished} taken`]);
    expect(state()).toEqual(before);
  };
  const switchOff = async () => ok(await boris.put(url(`/properties/${ref}/meaning`), { numberBy: null }));

  it("isn't given one from the time each project counted for itself, once the column counts all rows together", async () => {
    const task = ok(await post({ title: "Tasks", values: { [key]: "TASK" } }, boris, projects)).row.id as string;
    await switchOn();
    const moved = await add({ [project]: [task] });
    await add({ [project]: [web] });
    ok(await edit(moved.id, { [project]: [web] }));
    expect(await texts()).toEqual(["WEB-2", "WEB-1"]);
    await switchOff();
    expect(await texts()).toEqual(["TASK-2", "TASK-3"]);
    await takenEverywhere("TASK-1");
    // TASK-9 was a key as well, of a row deleted for good, and no row has the number 9.
    await switchOn();
    await purge((await made("TASK-9", { [project]: [task] })).id);
    await switchOff();
    await takenEverywhere("TASK-9");
    await takenEverywhere("9");
    // The same with the prefix of another project, which the column gets later.
    await switchOn();
    await purge((await made("WEB-101")).id);
    await switchOff();
    ok(await boris.patch(url(`/properties/${ref}`), { config: { prefix: "WEB" } }));
    await takenEverywhere("WEB-101");
    expect((await made("WEB-102", {})).values[ref]).toBe(102);
  });

  it.each([true, false])("isn't given one from the time the column counted all rows together (a project has its prefix: %s)", async (has) => {
    await add();
    await purge((await made("TASK-5", {})).id);
    const task = has ? (ok(await post({ title: "Tasks", values: { [key]: "TASK" } }, boris, projects)).row.id as string) : undefined;
    await switchOn({}, has ? {} : { prefix: "TASK" });
    const values = task ? { [project]: [task] } : {};
    await takenEverywhere("TASK-1", values, task && "Tasks");
    await takenEverywhere("TASK-5", values, task && "Tasks");
    // Other prefixes have nothing to do with these numbers.
    expect((await made("WEB-5")).keys![ref]).toBe("WEB-5");
    expect((await made("TASK-50", values)).keys![ref]).toBe("TASK-50");
    // And back: what a row had in between stays taken too.
    await switchOff();
    await takenEverywhere("TASK-50");
  });

  it("never lowers the counter, whatever is wished", async () => {
    await switchOn();
    let last = 1;
    for (const n of [5, 3, 20, 19, 1, 21, 4]) {
      await made(`WEB-${n}`);
      const next = counterOf("WEB") as number;
      expect(next).toBe(Math.max(last, n + 1));
      last = next;
    }
    expect(counterOf("APP")).toBe(1);
  });

  it("in every way a request can make one: a template with the project, a notebook, the same request twice", async () => {
    await switchOn();
    const template = ok(await boris.post(url("/templates"))).template.id;
    ok(await edit(template, { [project]: [web] }));
    const change = () => raw().prepare("SELECT kind, source, actor_id IS NOT NULL AS person, count(*) AS lines FROM row_changes WHERE row_id = ?");
    const templated = ok(await post({ templateId: template, keys: { Ref: "WEB-7" } })).row;
    expect(templated.keys[ref]).toBe("WEB-7");
    ok(await boris.put("/api/admin/settings", { pageTypes: { notebook: true } }));
    const notebook = ok(await post({ pageType: "notebook", values: { [project]: [web] }, keys: { Ref: "WEB-8" } })).row;
    expect(notebook.keys[ref]).toBe("WEB-8");
    const once = () => boris.request("POST", url("/rows"), { values: { [project]: [web] }, keys: { Ref: "WEB-9" } }, { "idempotency-key": "import-9" });
    const first = ok(await once(), 201).row;
    expect(ok(await once()).row.id).toBe(first.id);
    // One line in the change record for each: made, by this person. The key has none of its own.
    for (const { id } of [templated, notebook, first]) expect(change().get(id)).toMatchObject({ kind: 0, person: 1, lines: 1 });
    await add({ [project]: [web] });
    expect(await texts()).toEqual(["WEB-7", "WEB-8", "WEB-9", "WEB-10"]);
  });
});

describe("who may wish", () => {
  it("only somebody with full access to the whole database, before anything is looked up", async () => {
    await switchOn();
    await made("WEB-1");
    const person = async (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `password-${name}` });
    const share = async (page: string, who: Client, role: string) => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));
    const [editor, viewer, stranger, manager] = [await person("editor"), await person("viewer"), await person("stranger"), await person("manager")];
    for (const id of [items, projects]) for (const [who, role] of [[editor, "editor"], [viewer, "viewer"], [manager, "full"]] as const) await share(id, who, role);
    const before = state();
    const csv = "Name,Project,Ref\nA,Website,WEB-1";
    // Whether the key is free, used or no key at all.
    for (const wished of ["WEB-1", "WEB-2", "nonsense"]) {
      const res = await wish(wished, { [project]: [web] }, editor);
      expect([res.statusCode, res.json()]).toEqual([403, { error: "keys_need_full", message: expect.not.stringContaining("WEB") }]);
      for (const who of [viewer, stranger]) expect((await wish(wished, { [project]: [web] }, who)).statusCode).toBe(404);
    }
    for (const route of ["/import", "/import/keys"]) {
      expect((await editor.post(url(route), { csv, keepKeys: true })).json().error).toBe("keys_need_full");
      for (const who of [viewer, stranger]) expect((await who.post(url(route), { csv, keepKeys: true })).statusCode).toBe(404);
    }
    expect(state()).toEqual(before);
    // They import as before, without the keys of the file.
    expect(ok(await importCsv(csv, {}, editor))).toEqual({ imported: 1, createdColumns: [], ignoredColumns: ["Ref"] });
    expect(ok(await wish("WEB-9", { [project]: [web] }, manager)).row.keys[ref]).toBe("WEB-9");
  });

  it("nobody with a part of it, a single row with full access or the items of a project", async () => {
    await switchOn();
    const row = await made("WEB-1");
    usePartialDatabases();
    try {
      const guest = await inviteUser(app, boris, { name: "Guest", email: "guest@example.com", password: "password-guest" });
      for (const page of [row.id, web]) ok(await boris.put(`/api/pages/${page}/shares`, { userId: await guest.id(), role: "full" }));
      for (const wished of ["WEB-1", "WEB-2"]) expect((await wish(wished, { [project]: [web] }, guest)).statusCode).toBe(404);
      expect((await guest.post(url("/import/keys"), { csv: "Name,Ref\nA,WEB-1" })).statusCode).toBe(404);
    } finally {
      usePartialDatabases();
    }
  });

  it("a token as far as its person may, and an agent over MCP", async () => {
    await switchOn();
    const camille = await inviteUser(app, boris, { name: "Camille", email: "camille@example.com", password: "password-camille" });
    ok(await boris.put(`/api/workspaces/${space}/members`, { userId: await camille.id(), role: "viewer" }));
    for (const id of [items, projects]) ok(await boris.put(`/api/pages/${id}/shares`, { userId: await camille.id(), role: "editor" }));
    const token = async (who: Client, workspace: string, readOnly = false) =>
      ok(await who.post("/api/tokens", { name: "Agent", workspaceIds: [workspace], readOnly, expiresInDays: null })).token as string;
    const anon = new Client(app);
    const body = { values: { Project: [web] }, keys: { Ref: "WEB-7" } };
    const send = (value: string) => anon.request("POST", url("/rows"), body, { authorization: `Bearer ${value}` });
    expect((await send(await token(boris, space, true))).json().error).toBe("token_read_only");
    expect((await send(await token(camille, space))).json().error).toBe("keys_need_full");
    const full = await token(boris, space);
    expect(ok(await send(full)).row.keys[ref]).toBe("WEB-7");
    expect(refusal(await send(full))).toEqual(["WEB-7 taken"]);

    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const agent = new McpClient({ name: "test", version: "1.0.0" });
    await agent.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${full}` } } }));
    try {
      const call = async (keys?: Record<string, unknown>) => {
        const res = (await agent.callTool({ name: "add_database_row", arguments: { databaseId: items, values: { Project: [web] }, ...(keys && { keys }) } })) as any;
        return [!!res.isError, res.content[0].text as string] as const;
      };
      expect((await call({ Ref: "WEB-12" }))[0]).toBe(false);
      expect(await call({ Ref: "WEB-12" })).toEqual([true, expect.stringContaining("WEB-12")]);
      expect((await call())[0]).toBe(false);
    } finally {
      await agent.close();
    }
    expect(await texts()).toEqual(["WEB-7", "WEB-12", "WEB-13"]);
  });

  it("an iPad sends none, and its import leaves the column out as before", async () => {
    await switchOn();
    const anon = new Client(app);
    const headers = bearer((await signInDevice(anon, boris)).access_token);
    const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark;
    const [clock, entropy] = [Date.now().toString(16).padStart(12, "0"), randomBytes(9).toString("hex")];
    const id = `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
    const payload = { id: randomUUID(), databaseId: items, title: "Offline", values: { [project]: [web] } };
    const send = (extra: object) =>
      anon.post("/api/mobile/v1/commands", { incarnation, commands: [{ id, type: "row.create", base: {}, dependsOn: [], payload: { ...payload, ...extra } }] }, headers);
    const refused = await send({ keys: { [ref]: "WEB-7" } });
    expect(refused.statusCode === 400 || mobileCommandResultsSchema.parse(refused.json()).outcomes[0]!.outcome !== "applied").toBe(true);
    expect(await texts()).toEqual([]);
    expect(mobileCommandResultsSchema.parse(ok(await send({}))).outcomes).toMatchObject([{ outcome: "applied" }]);
    expect(await texts()).toEqual(["WEB-1"]);
  });
});

describe("a CSV file", () => {
  it("keeps its keys; rows without one get the numbers after them", async () => {
    await switchOn();
    await add({ [project]: [web] });
    const csv = "Name,Project,Ref\nA,Website,WEB-7\nB,Website,\nC,App,app-3\nD,Website,WEB-5\nE,,\nF,App,";
    expect(await previewCsv(csv)).toEqual({ columns: ["Ref"], kept: 3, without: 3, problems: [] });
    expect(ok(await importCsv(csv))).toEqual({ imported: 6, createdColumns: [], ignoredColumns: [], keptKeys: 3 });
    expect(await texts()).toEqual(["WEB-1", "WEB-7", "WEB-8", "APP-3", "WEB-5", "", "APP-4"]);
    await add({ [project]: [web] });
    expect((await texts()).at(-1)).toBe("WEB-9");
    // The import is one operation of this person, with one line for each row it made.
    const lines = raw()
      .prepare("SELECT hex(operation) AS operation, kind, source, count(*) AS lines FROM row_changes WHERE executor = 'import' AND database_id = ? GROUP BY 1, 2, 3")
      .all(items);
    expect(lines).toMatchObject([{ kind: 0, lines: 6 }]);
  });

  it("with one key that can't be had creates nothing, and lists all of them with their lines", async () => {
    await switchOn();
    await made("WEB-1");
    const tags = (await column("Tags", "multi_select")).id;
    const before = state();
    const csv = [
      "Name,Project,Ref,Tags,New",
      "A,Website,WEB-2,one,x",
      "B,Website,WEB-1,,",
      "",
      '"C\nin two lines",App,WEB-3,,',
      "D,Website,web-2,,",
      "E,,WEB-4,,",
      "F,Website,12,,",
    ].join("\n");
    const problems = ["3 WEB-1 taken", "5 WEB-3 project", "6 WEB-2 twice", "7 WEB-4 project", "8 12 format"];
    const refused = await importCsv(csv);
    expect(refusal(refused)).toEqual(problems);
    expect(refused.json().message).toBe("Ligne 3 : La clé « WEB-1 » a déjà été utilisée. 4 autres clés sont inutilisables. Rien n'a été importé.");
    expect((await previewCsv(csv)).problems.map((p) => `${p.line} ${p.key} ${p.problem}`)).toEqual(problems);
    expect(state()).toEqual(before);
    const { properties } = await load();
    expect(properties.some((p) => p.name === "New")).toBe(false);
    expect(properties.find((p) => p.id === tags)!.config.options ?? []).toEqual([]);
    // Without keeping the keys, the same file goes in.
    expect(ok(await importCsv(csv, {}))).toMatchObject({ imported: 6, ignoredColumns: ["Ref"] });
    expect(await texts()).toEqual(["WEB-1", "WEB-2", "WEB-3", "APP-1", "WEB-4", "", "WEB-5"]);
  });

  it("that begins with its keys: the title is another column", async () => {
    await switchOn({}, { prefix: "GEN" });
    await column("Status", "text");
    const csv = "Ref,Status,Project,Summary\nWEB-7,Open,Website,Login\nWEB-8,Done,Website,Menu";
    expect(await previewCsv(csv)).toEqual({ columns: ["Ref"], kept: 2, without: 0, problems: [] });
    expect(ok(await importCsv(csv))).toEqual({ imported: 2, createdColumns: [], ignoredColumns: [], keptKeys: 2 });
    // New keys were chosen: those of the file are skipped, and no title either.
    expect(ok(await importCsv(csv, { keepKeys: false }))).toEqual({ imported: 2, createdColumns: [], ignoredColumns: ["Ref"] });
    // Only columns the database has: the first that holds no keys.
    expect(ok(await importCsv("Ref,Status\nGEN-20,Late"))).toMatchObject({ keptKeys: 1 });
    // A file with nothing else.
    expect(ok(await importCsv("Ref\nWEB-30"))).toMatchObject({ keptKeys: 0 });
    // Nobody asked, as by the iPad: the first column is the title, as its own preview says.
    expect(ok(await importCsv(csv, {}))).toEqual({ imported: 2, createdColumns: ["Summary"], ignoredColumns: [] });
    const titles = (await load()).rows.map((row) => row.title);
    expect(titles).toEqual(["Login", "Menu", "Login", "Menu", "Late", "WEB-30", "WEB-7", "WEB-8"]);
    expect(await texts()).toEqual(["WEB-7", "WEB-8", "WEB-9", "WEB-10", "GEN-20", "GEN-21", "WEB-11", "WEB-12"]);
  });

  it("for a column that counts all rows together", async () => {
    expect(ok(await importCsv("Name;Ref\nA;TASK-7\nB;\nC;3"))).toMatchObject({ imported: 3, keptKeys: 2 });
    expect(await texts()).toEqual(["TASK-7", "TASK-8", "TASK-3"]);
  });

  it("with rows linked to each other: the ones that are there are numbered after the keys of the file", async () => {
    ok(await boris.put(url("/structure"), { subItems: true }));
    const parent = (await load()).properties.find((p) => p.config.role === "parent")!;
    const row = ok(await post({ title: "Above" })).row as DatabaseRow;
    // As after an import that stopped: a row without its number.
    raw().prepare("DELETE FROM item_keys WHERE page_id = ?").run(row.id);
    raw().prepare("UPDATE pages SET props = '{}' WHERE id = ?").run(row.id);
    ok(await importCsv(`Name,${parent.name},Ref\nA,Above,TASK-2\nB,Above,TASK-3`));
    expect(await texts()).toEqual(["TASK-4", "TASK-2", "TASK-3"]);
  });

  it("of projects names the line of a key that can't be used", async () => {
    await switchOn();
    const before = state();
    for (const [csv, line, error] of [
      ["Name,Key\nNew,NEW\nSecond,web", 3, "project_key_taken"],
      ["Name,Key\nNew,NEW\n\nThird,No key", 4, "project_key_format"],
      ["Name,Key\nNew,NEW\nSame,new", 2, "project_key_taken"],
    ] as const) {
      const res = await importCsv(csv, {}, boris, projects);
      expect([res.statusCode, res.json().error, res.json().message]).toEqual([400, error, expect.stringMatching(new RegExp(`^Ligne ${line} : .* Rien n'a été importé\\.$`))]);
    }
    expect(state()).toEqual(before);
  });

  it("exported here and imported into a copy without its rows shows the same keys", async () => {
    await switchOn({}, { prefix: "GEN" });
    for (const values of [{ [project]: [web] }, {}, { [project]: [mobile] }]) await add(values);
    const csv = (await boris.get(url("/export"))).body;
    expect(refusal(await importCsv(csv))).toEqual(["2 WEB-1 taken", "3 GEN-1 taken", "4 APP-1 taken"]);
    const copy = await newDatabase("Copy");
    const own = (await column("Ref", "unique_id", {}, copy)).id;
    const relation = (await column("Project", "relation", { databaseId: projects }, copy)).id;
    ok(await boris.put(url(`/properties/${own}/meaning`, copy), { numberBy: { relationPropertyId: relation, keyPropertyId: key, prefix: "GEN" } }));
    ok(await importCsv(csv, { keepKeys: true }, boris, copy));
    expect(await texts(copy)).toEqual(["WEB-1", "GEN-1", "APP-1"]);
  });
});

describe("copies", () => {
  it("a copied row gets a new key, also when its own was wished or the project's rows are copied one by one", async () => {
    await switchOn();
    const rows = [await made("WEB-7"), await made("WEB-3")];
    for (const { id } of rows) ok(await boris.post(url(`/rows/${id}/duplicate`)));
    expect((await texts()).sort()).toEqual(["WEB-3", "WEB-7", "WEB-8", "WEB-9"]);
  });

  it("a copied database keeps its keys and counts on after the highest of each project; old keys stay behind", async () => {
    await switchOn({ next: { [web]: 101 } });
    const moved = await made("WEB-40");
    await made("WEB-7");
    await made("APP-3", { [project]: [mobile] });
    ok(await edit(moved.id, { [project]: [mobile] }));
    const copy = ok(await boris.post(`/api/pages/${items}/duplicate`)).page.id as string;
    expect(await texts(copy)).toEqual(["APP-4", "WEB-7", "APP-3"]);
    const { properties } = await load(copy);
    const [own, relation] = ["Ref", "Project"].map((name) => properties.find((p) => p.name === name)!.id) as [string, string];
    const inCopy = async (values: Record<string, unknown>, keys?: Record<string, string>) =>
      ok(await post({ values: { [relation]: Object.values(values) }, ...(keys && { keys }) }, boris, copy)).row.keys[own];
    expect(await inCopy({ p: web })).toBe("WEB-8");
    expect(await inCopy({ p: mobile })).toBe("APP-5");
    // WEB-40 is an old key in the original only. There it stays used.
    expect(await inCopy({ p: web }, { Ref: "WEB-40" })).toBe("WEB-40");
    expect(refusal(await wish("WEB-40"))).toEqual(["WEB-40 taken"]);
    await add({ [project]: [web] });
    expect((await texts()).at(-1)).toBe("WEB-101");
  });
});

describe("two connections to one database", () => {
  let dir: string;
  let one: Db;
  let two: Db;
  let userId: string;
  beforeEach(async () => {
    await switchOn();
    userId = await boris.id();
    dir = makeTestTempDir("nibloft-wished-keys-");
    const file = path.join(dir, "nibloft.db");
    // As a backup of the instance takes it.
    await raw().backup(file);
    one = openDb(file);
    two = openDb(file);
    two.$client.pragma("busy_timeout = 0");
  });
  afterEach(() => {
    one.$client.close();
    two.$client.close();
    removeTestTempDirSync(dir);
  });
  const addRow = (tx: DbLike, keys?: Record<string, string> | "") =>
    recordChanges(tx, newOperation("web", userId), () =>
      insertRow(tx, { id: randomUUID(), databaseId: items, userId, values: { [project]: [web] }, ...(keys && { keys }) }),
    );
  const insert = (on: Pick<Db, "transaction">, during?: () => void, wished: string | undefined = "WEB-7") =>
    on.transaction(
      (tx) => {
        addRow(tx, wished && { Ref: wished });
        during?.();
      },
      { behavior: "immediate" },
    );

  it("never give one key to two rows", () => {
    insert(one, () => expect(() => insert(two)).toThrow(/locked/));
    expect(() => insert(two)).toThrow("already used");
    // One that read before the other wrote can't write any more.
    expect(() =>
      two.transaction((tx) => {
        tx.select().from(itemKeys).all();
        insert(one, undefined, "WEB-8");
        addRow(tx, { Ref: "WEB-8" });
      }),
    ).toThrow(/locked/);
    expect(() => insert(two, undefined, "WEB-8")).toThrow("already used");
    insert(two, undefined, "");
    expect(two.$client.prepare("SELECT key, page_id IS NOT NULL AS held FROM item_keys ORDER BY number").all()).toEqual(
      ["WEB-7", "WEB-8", "WEB-9"].map((key) => ({ key, held: 1 })),
    );
  });

  it("and what is undone leaves nothing reserved", () => {
    expect(() =>
      insert(one, () => {
        throw new Error("undone");
      }),
    ).toThrow("undone");
    insert(one, undefined, "WEB-7");
    insert(one, undefined, "");
    expect(one.$client.prepare("SELECT key FROM item_keys ORDER BY number").pluck().all()).toEqual(["WEB-7", "WEB-8"]);
  });

  it("and a restored instance has every key, old ones and those of rows deleted for good included", async () => {
    ok(await edit((await made("WEB-7")).id, { [project]: [mobile] }));
    await purge((await made("WEB-20")).id);
    const file = path.join(dir, "later.db");
    await raw().backup(file);
    const restored = openDb(file);
    try {
      const all = (client = raw()) => client.prepare("SELECT property_id, key, page_id, current FROM item_keys ORDER BY key").all();
      expect(all(restored.$client)).toEqual(all());
      expect(all()).toHaveLength(3);
      for (const wished of ["WEB-7", "WEB-20", "APP-1"]) expect(() => insert(restored, undefined, wished)).toThrow();
      insert(restored, undefined, "");
      expect(restored.$client.prepare("SELECT key FROM item_keys WHERE current = 1 ORDER BY number DESC").pluck().get()).toBe("WEB-21");
    } finally {
      restored.$client.close();
    }
  });
});
