import { randomUUID } from "node:crypto";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mobileCommandResultsSchema, type MobilePersonalCommand } from "@nibloft/shared";
import { validateMobileScope } from "../src/mobile/access/registry.js";
import { pagePermissions, pluginUserStore, teamMembers, teams, users, workspaceOwnership } from "../src/db/schema.js";
import { patchPolicy } from "../src/policy.js";
import * as templates from "../src/templates.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { edit, prefix, uuidAt } from "./mobile-personal-test-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let workspace: string;
let afterColumns: ((url: string) => void) | undefined;
let workspaceReads = 0;
let rowDeletes = 0;
let afterWorkspaces: (() => void) | undefined;

beforeEach(async () => {
  app = await makeApp();
  afterColumns = undefined;
  workspaceReads = 0;
  rowDeletes = 0;
  afterWorkspaces = undefined;
  app.addHook("onRequest", async (req) => {
    if (req.method === "POST" && req.url.endsWith("/rows/delete")) rowDeletes++;
  });
  app.addHook("onSend", async (req, _reply, payload) => {
    if (req.method === "GET" && req.url.endsWith("/properties")) afterColumns?.(req.url);
    if (req.method === "GET" && req.url === "/api/workspaces") {
      workspaceReads++;
      afterWorkspaces?.();
    }
    return payload;
  });
  admin = await setupAdmin(app);
  anon = new Client(app);
  workspace = await admin.personalWorkspace();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

function json(res: LightMyRequestResponse, status = 200) {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
}
const call = (device: TokenPair, route: string, input: unknown) => anon.post(prefix + route, input, bearer(device.access_token));
const get = (device: TokenPair, route: string) => anon.request("GET", prefix + route, undefined, bearer(device.access_token));

async function setup(browser: Client) {
  const database = json(await admin.post("/api/databases", { workspaceId: workspace, title: "Logs" })).database.id as string;
  const when = json(await admin.post(`/api/databases/${database}/properties`, { name: "When", type: "date", config: { includeTime: true } })).property.id;
  if (browser !== admin) json(await admin.put(`/api/pages/${database}/shares`, { userId: await browser.id(), role: "editor" }));
  json(await browser.put("/api/plugins/timer/trackers/work", { name: "Work", databaseId: database, whenProperty: when }));
  const device = await signInDevice(anon, browser);
  const generation = json(await call(device, "/snapshot", { limit: 100 })).cursor.generation as string;
  const rows = async () => (json(await admin.get(`/api/databases/${database}`)).database.rows as unknown[]).length;
  return { database, device, generation, rows };
}

const base = { trackerId: "work", mode: "stopwatch", start: "2026-12-08T09:00", end: "2026-12-08T09:25", focusMs: 25 * 60_000 };
function logCommand(input: Record<string, unknown>, id = uuidAt()) {
  return edit("timer.log", { id, input: input as never }, {}, id) as MobilePersonalCommand;
}
async function send(device: TokenPair, generation: string, command: MobilePersonalCommand, retry = false) {
  return mobileCommandResultsSchema.parse(json(await call(device, "/timer/log", { incarnation: generation, command, ...(retry && { retry: true }) })))
    .outcomes[0]!;
}

it("accepts 2000 comment characters and rejects 2001 on both Timer routes", async () => {
  const { device, generation, rows } = await setup(admin);
  const limit = { ...base, comment: "a".repeat(2000) };
  expect((await send(device, generation, logCommand(limit))).outcome).toBe("applied");
  const over = { ...limit, comment: limit.comment + "a" };
  expect(await send(device, generation, logCommand(over))).toMatchObject({ outcome: "refused", reason: "validation" });
  json(await admin.post("/api/plugins/timer/log", { ...limit, entryId: "browser-within-comment-limit" }));
  json(await admin.post("/api/plugins/timer/log", { ...over, entryId: "browser-over-comment-limit" }), 400);
  expect(await rows()).toBe(2);
});

it("keeps native Timer logs and saved runs in their original workspace when a database moves", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const destination = { accountId: await admin.id(), databaseId: database, workspaceId: workspace };
  const other = json(await admin.post("/api/workspaces", { name: "Other space" })).workspace.id;
  const move = async (workspaceId: string) => json(await admin.post(`/api/pages/${database}/move`, { workspaceId, parentId: null }));
  const runKey = "1765184400000:work";
  const existing = logCommand({ ...base, destination, runKey });
  const receipt = await send(device, generation, existing);
  expect(receipt.outcome).toBe("applied");
  const pending = logCommand({ ...base, destination });

  await move(other);
  const moved = { outcome: "refused", reason: "definition_edited" };
  expect(await send(device, generation, pending)).toMatchObject(moved);
  expect(await send(device, generation, existing)).toMatchObject(moved);
  expect(await send(device, generation, logCommand({ ...base, destination, runKey }))).toMatchObject(moved);
  expect(await send(device, generation, logCommand({ ...base, runKey, destination: { ...destination, workspaceId: other } }))).toMatchObject(moved);
  expect(await send(device, generation, logCommand({ ...base, runKey }))).toMatchObject(moved);
  expect(await rows()).toBe(1);

  await move(workspace);
  expect(await send(device, generation, existing)).toEqual(receipt);
  expect(await send(device, generation, pending, true)).toMatchObject({ outcome: "applied" });
  expect(await rows()).toBe(2);
});

it("refuses a bound native log when its database moves during row preparation", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const destination = { accountId: await admin.id(), databaseId: database, workspaceId: workspace };
  const other = json(await admin.post("/api/workspaces", { name: "Other space" })).workspace.id;
  const templateId = json(await admin.post(`/api/databases/${database}/templates`, {})).template.id;
  json(await admin.put(`/api/databases/${database}/default-template`, { templateId }));
  const copy = templates.copyTree;
  const staging = vi.spyOn(templates, "copyTree").mockImplementationOnce(async (...args) => {
    json(await admin.post(`/api/pages/${database}/move`, { workspaceId: other, parentId: null }));
    return copy(...args);
  });
  const pending = logCommand({ ...base, destination });

  expect(await send(device, generation, pending)).toMatchObject({ outcome: "refused", reason: "definition_edited" });
  expect(staging).toHaveBeenCalledOnce();
  expect(await rows()).toBe(0);
});

it("withholds the applied receipt when the database moves after the log commits", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const destination = { accountId: await admin.id(), databaseId: database, workspaceId: workspace };
  const other = json(await admin.post("/api/workspaces", { name: "Other space" })).workspace.id;
  const move = async (workspaceId: string) => json(await admin.post(`/api/pages/${database}/move`, { workspaceId, parentId: null }));
  const drain = app.automations.drainRowCreations;
  const dispatch = vi.spyOn(app.automations, "drainRowCreations").mockImplementationOnce(async () => {
    await move(other);
    return drain();
  });
  const command = logCommand({ ...base, destination });
  const response = await call(device, "/timer/log", { incarnation: generation, command });
  expect(json(response, 409)).toMatchObject({ error: "definition_edited" });
  expect(dispatch).toHaveBeenCalled();
  expect(await rows()).toBe(1);

  await move(workspace);
  expect(await send(device, generation, command)).toMatchObject({ outcome: "applied" });
  expect(await rows()).toBe(1);
});

it("rejects malformed, cross-account and retargeted native Timer bindings", async () => {
  const original = await setup(admin);
  const { database, device, generation } = original;
  const destination = { accountId: await admin.id(), databaseId: database, workspaceId: workspace };
  const runKey = "1765184400000:work";
  const saved = logCommand({ ...base, destination, runKey });
  expect(await send(device, generation, saved)).toMatchObject({ outcome: "applied" });
  for (const malformed of [null, [], { databaseId: database }, { ...destination, workspaceId: "" }, { ...destination, extra: true }]) {
    const invalid = { ...saved, payload: { ...saved.payload, input: { ...base, destination: malformed } } };
    expect(json(await call(device, "/timer/log", { incarnation: generation, command: invalid }), 400).error).toBe("invalid_input");
  }
  expect(await send(device, generation, logCommand({ ...base, destination: { ...destination, accountId: randomUUID() } }))).toMatchObject({
    outcome: "refused", reason: "no_permission",
  });
  expect(await send(device, generation, logCommand({ ...base, destination, databaseId: randomUUID() }))).toMatchObject({
    outcome: "refused", reason: "definition_edited",
  });

  const newTarget = await setup(admin);
  const stale = { outcome: "refused", reason: "definition_edited" };
  expect(await send(device, generation, saved)).toMatchObject(stale);
  expect(await send(device, generation, logCommand({ ...base, destination, runKey }))).toMatchObject(stale);
  expect(await send(device, generation, logCommand({ ...base, destination }))).toMatchObject(stale);
  expect(await original.rows()).toBe(1);
  expect(await newTarget.rows()).toBe(0);
});

it("blocks native bound receipts and run reuse after team policy or membership changes while personal Timer work continues", async () => {
  const member = await inviteUser(app, admin, { name: "Tracker", email: "bound-tracker@example.test", password: "passphrase" });
  const accountId = await member.id();
  const { database, device, generation, rows } = await setup(member);
  const team = { kind: "team", id: randomUUID() } as const;
  app.db.insert(teams).values({ id: team.id, name: "Timer team" }).run();
  app.db.insert(workspaceOwnership).values({ workspaceId: workspace, teamId: team.id }).run();
  const addMembership = () => app.db.insert(teamMembers).values({ teamId: team.id, userId: accountId, role: "member" }).run();
  addMembership();
  const destination = { accountId, databaseId: database, workspaceId: workspace };
  const runKey = "1765184400000:work";
  const bound = { ...base, destination, runKey };
  const existing = logCommand(bound);
  const receipt = await send(device, generation, existing);
  expect(receipt.outcome).toBe("applied");

  const setAllowlist = (revision: number, pluginAllowlist: string[]) => patchPolicy(app.db, team, revision, { pluginAllowlist }, (id) => app.plugins.isInstalled(id));
  setAllowlist(0, []);
  const denied = { outcome: "refused", reason: "no_permission" };
  const pending = logCommand({ ...base, destination });
  expect(await send(device, generation, pending)).toMatchObject(denied);
  expect(await send(device, generation, existing)).toMatchObject(denied);
  expect(await send(device, generation, logCommand(bound))).toMatchObject(denied);
  expect(await rows()).toBe(1);

  const personal = await member.personalWorkspace();
  const personalDb = json(await member.post("/api/databases", { workspaceId: personal, title: "Personal timer" })).database.id;
  const when = json(await member.post(`/api/databases/${personalDb}/properties`, { name: "When", type: "date", config: { includeTime: true } })).property.id;
  json(await member.put("/api/plugins/timer/trackers/personal", { name: "Personal", databaseId: personalDb, whenProperty: when }));
  const unrelated = logCommand({ ...base, trackerId: "personal", destination: { accountId, databaseId: personalDb, workspaceId: personal } });
  expect(await send(device, generation, unrelated)).toMatchObject({ outcome: "applied" });
  expect(json(await get(device, "/timer/state")).state.rev).toBe(0);

  setAllowlist(1, ["timer"]);
  app.db.delete(teamMembers).where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, accountId))).run();
  expect(await send(device, generation, existing)).toMatchObject(denied);
  expect(await send(device, generation, logCommand(bound))).toMatchObject(denied);
  expect(await send(device, generation, pending, true)).toMatchObject(denied);
  addMembership();
  json(await admin.put(`/api/pages/${database}/shares`, { userId: accountId, role: "editor" }));
  expect(await send(device, generation, existing)).toEqual(receipt);
  expect(await send(device, generation, pending, true)).toMatchObject({ outcome: "applied" });
  expect(await rows()).toBe(2);
});

it("coalesces a bound native log with a browser run from the same destination", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const destination = { accountId: await admin.id(), databaseId: database, workspaceId: workspace };
  const runKey = "1765184400000:work";
  const browser = { ...base, destination, entryId: runKey + ":browser" };
  const { rowId } = json(await admin.post("/api/plugins/timer/log/bound", browser));
  const command = logCommand({ ...base, destination, runKey });
  const receipt = await send(device, generation, command);
  expect(receipt).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: rowId } } } });
  expect(await send(device, generation, command)).toEqual(receipt);
  expect(json(await admin.post("/api/plugins/timer/log/bound", browser))).toEqual({ rowId });
  expect(await rows()).toBe(1);
});

it("keeps legacy run deduplication but requires recorded provenance for a bound reuse", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const destination = { accountId: await admin.id(), databaseId: database, workspaceId: workspace };
  const runKey = "1765184400000:work";
  const legacy = logCommand({ ...base, runKey });
  const receipt = await send(device, generation, legacy);
  expect(receipt.outcome).toBe("applied");
  app.db.run(sql`UPDATE mobile_personal_timer_logs SET workspace_id = NULL, tracker_id = NULL`);

  expect(await send(device, generation, legacy)).toEqual(receipt);
  expect(await send(device, generation, logCommand({ ...base, runKey }))).toMatchObject({ outcome: "applied" });
  expect(await send(device, generation, logCommand({ ...base, runKey, destination }))).toMatchObject({
    outcome: "refused", reason: "definition_edited",
  });
  expect(await rows()).toBe(1);
});

it.each(["account", "team"] as const)("blocks Timer logs and their saved results under the destination %s policy", async (kind) => {
  const member = await inviteUser(app, admin, { name: "Tracker", email: "tracker@example.test", password: "passphrase" });
  const owner = { kind, id: kind === "account" ? await admin.id() : randomUUID() };
  if (kind === "team") {
    app.db.insert(teams).values({ id: owner.id, name: "Timer team" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: workspace, teamId: owner.id }).run();
  }
  const { database, device, generation, rows } = await setup(member);
  const root = "/api/plugins/timer";
  const existing = logCommand({ ...base, runKey: "1765184400000:work" });
  const receipt = await send(device, generation, existing);
  expect(receipt.outcome).toBe("applied");
  const browserReplay = { ...base, entryId: "1765184400000:work:browser" };
  const oldRow = json(await member.post(root + "/log", browserReplay));

  patchPolicy(app.db, owner, 0, { features: { plugins: false } });
  expect(json(await get(device, "/timer/state")).state.rev).toBe(0);
  expect((await get(device, `/timer/databases/${database}/columns`)).statusCode).toBe(404);
  expect(await send(device, generation, existing)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(await send(device, generation, logCommand({ ...base, runKey: "1765184400000:work" }))).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(json(await member.post(root + "/log", browserReplay), 403)).toMatchObject({ error: "plugins_off" });
  expect(json(await member.post(root + "/log", { ...base, entryId: "new-browser" }), 404)).toMatchObject({ error: "timer_missing" });
  const fresh = logCommand(base);
  expect(await send(device, generation, fresh)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(await rows()).toBe(1);

  patchPolicy(app.db, owner, 1, { features: { plugins: null } });
  expect(await send(device, generation, existing)).toEqual(receipt);
  expect(json(await member.post(root + "/log", browserReplay))).toEqual(oldRow);
  expect(await send(device, generation, fresh, true)).toMatchObject({ outcome: "applied" });
  expect(await rows()).toBe(2);
});

it("rechecks the destination owner's policy after staging a Timer log template", async () => {
  const member = await inviteUser(app, admin, { name: "Recorder", email: "recorder@example.test", password: "passphrase" });
  const { database, device, generation, rows } = await setup(member);
  const path = `/api/databases/${database}`;
  const templateId = json(await admin.post(path + "/templates", {})).template.id;
  json(await admin.put(path + "/default-template", { templateId }));
  const owner = { kind: "account", id: await admin.id() } as const;
  const copy = templates.copyTree;
  vi.spyOn(templates, "copyTree").mockImplementationOnce((...args) => {
    patchPolicy(app.db, owner, 0, { features: { plugins: false } });
    return copy(...args);
  });
  const command = logCommand(base);
  expect(await send(device, generation, command)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(await rows()).toBe(0);
  patchPolicy(app.db, owner, 1, { features: { plugins: null } });
  expect(await send(device, generation, command, true)).toMatchObject({ outcome: "applied" });
  expect(await rows()).toBe(1);
});

it.each(["browser", "device"] as const)("checks a %s tracking response again if the account switch changes during an internal request", async (client) => {
  const { database, device } = await setup(admin);
  const scope = { kind: "account", id: await admin.id() } as const;
  afterColumns = () => patchPolicy(app.db, scope, 0, { features: { plugins: false } });
  const suffix = `/databases/${database}/columns`;
  const read = () => (client === "browser" ? admin.get("/api/plugins/timer" + suffix) : get(device, "/timer" + suffix));
  const denied = await read();
  expect(json(denied, 403)).toMatchObject({ error: "plugins_off" });
  expect(denied.headers["cache-control"]).toBe("private, no-store");
  afterColumns = undefined;
  patchPolicy(app.db, scope, 1, { features: { plugins: null } });
  expect(json(await read()).title).toBe("Logs");
});

it("reports reuse only when stored review fields differ", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const add = async (name: string, type: string) =>
    json(await admin.post(`/api/databases/${database}/properties`, { name, type })).property.id as string;
  const durationProperty = await add("Minutes", "number");
  const project = await add("Project", "text");
  const { trackers: [tracker] } = json(await admin.get("/api/plugins/timer/trackers"));
  json(await admin.put("/api/plugins/timer/trackers/work", {
    ...tracker, durationProperty, commentProperty: "title", pickers: [{ propertyId: project }],
  }));
  const runKey = "1765184400000:work";
  const saved = { ...base, comment: "Original", fields: { [project]: "Work" } };
  const { rowId } = json(await admin.post("/api/plugins/timer/log", { ...saved, entryId: runKey + ":tab" }));
  const identical = await send(device, generation, logCommand({ ...saved, runKey }));
  expect(identical).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: rowId } } } });
  expect(identical.outcome === "applied" && identical.target.fields.reused).toBeUndefined();
  for (const edited of [
    { start: "2026-12-08T08:59" }, { end: "2026-12-08T09:26" }, { focusMs: base.focusMs - 60_000 },
    { comment: "Edited" }, { fields: { [project]: "Edited" } },
  ]) {
    const command = logCommand({ ...saved, runKey, ...edited });
    const outcome = await send(device, generation, command);
    expect(outcome).toMatchObject({ outcome: "applied", target: { fields: {
      rowId: { value: rowId }, databaseId: { value: database }, reused: { value: true },
    } } });
    expect(await send(device, generation, command)).toEqual(outcome);
  }
  expect(await rows()).toBe(1);
});

it("compares optional pickers with the row template defaults and respects an explicit clear", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const path = `/api/databases/${database}`;
  const picker = json(await admin.post(path + "/properties", { name: "Project", type: "text" })).property.id;
  const { trackers: [tracker] } = json(await admin.get("/api/plugins/timer/trackers"));
  json(await admin.put("/api/plugins/timer/trackers/work", { ...tracker, pickers: [{ propertyId: picker }] }));
  const templateId = json(await admin.post(path + "/templates", {})).template.id;
  json(await admin.patch(path + "/rows/" + templateId, { values: { [picker]: "Inbox" } }));
  json(await admin.put(path + "/default-template", { templateId }));
  const runKey = "1765184400000:work";
  const { rowId } = json(await admin.post("/api/plugins/timer/log", { ...base, entryId: runKey + ":tab" }));
  const expected = { outcome: "applied", target: { fields: { rowId: { value: rowId } } } };
  const same = await send(device, generation, logCommand({ ...base, runKey }));
  expect(same).toMatchObject(expected);
  expect(same.outcome === "applied" && same.target.fields.reused).toBeUndefined();
  expect(await send(device, generation, logCommand({ ...base, runKey, fields: { [picker]: "" } }))).toMatchObject({
    outcome: "applied", target: { fields: { rowId: { value: rowId }, reused: { value: true } } },
  });
  expect(await rows()).toBe(1);
});

it.each(["multi_select", "person", "relation"])("compares %s picker values independently of order", async (type) => {
  const { database, device, generation, rows } = await setup(admin);
  const options = [{ id: "a", name: "A", color: "gray" }, { id: "b", name: "B", color: "gray" }];
  let config: object = { options };
  let ids = options.map(({ id }) => id);
  if (type === "person") {
    const member = await inviteUser(app, admin, { name: "Project member", email: "picker-member@example.test", password: "passphrase" });
    ids = [await admin.id(), await member.id()];
    config = {};
  }
  if (type === "relation") {
    const related = json(await admin.post("/api/databases", { workspaceId: workspace, title: "Projects" })).database.id;
    ids = [];
    for (const title of ["A", "B"]) ids.push(json(await admin.post(`/api/databases/${related}/rows`, { title })).row.id);
    config = { databaseId: related };
  }
  const picker = json(await admin.post(`/api/databases/${database}/properties`, { name: "Picker", type, config })).property.id;
  const { trackers: [tracker] } = json(await admin.get("/api/plugins/timer/trackers"));
  json(await admin.put("/api/plugins/timer/trackers/work", { ...tracker, pickers: [{ propertyId: picker }] }));
  const runKey = "1765184400000:work";
  const { rowId } = json(await admin.post("/api/plugins/timer/log", { ...base, entryId: runKey + ":tab", fields: { [picker]: ids } }));
  const outcome = await send(device, generation, logCommand({ ...base, runKey, fields: { [picker]: [...ids].reverse() } }));
  expect(outcome).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: rowId } } } });
  expect(outcome.outcome === "applied" && outcome.target.fields.reused).toBeUndefined();
  expect(await rows()).toBe(1);
});

it("reports a trashed saved Timer row in the receipt without replacing it (N8)", async () => {
  const { database, device, generation, rows } = await setup(admin);
  const runKey = "1765184400000:work";
  const { rowId } = json(await admin.post("/api/plugins/timer/log", { ...base, entryId: runKey + ":tab" }));
  json(await admin.post(`/api/databases/${database}/rows/delete`, { ids: [rowId] }));
  const command = logCommand({ ...base, runKey, comment: "Keep my reviewed values" });
  const outcome = await send(device, generation, command);
  expect(outcome).toMatchObject({ outcome: "applied", target: { fields: {
    rowId: { value: rowId }, databaseId: { value: database }, reused: { value: true }, trashed: { value: true },
  } } });
  expect(await send(device, generation, command)).toEqual(outcome);
  expect(await rows()).toBe(0);
});

it.each(["known run", "aliased legacy row", "other tracker"])("ignores an unrelated Timer hint with a %s (N3/N4)", async (caseName) => {
  const { device, generation, rows } = await setup(admin);
  const runA = "1765184400000:work";
  const original = logCommand({ ...base, runKey: runA });
  const first = await send(device, generation, original);
  if (first.outcome !== "applied") throw new Error("Fixture log refused");
  const rowId = first.target.fields.rowId?.value;
  app.db.run(sql`DELETE FROM mobile_personal_timer_logs WHERE id = ${"run:" + runA}`);
  if (caseName !== "known run") {
    const where = and(eq(pluginUserStore.pluginId, "timer"), eq(pluginUserStore.userId, await admin.id()), eq(pluginUserStore.key, "logged"));
    const history = app.db.select().from(pluginUserStore).where(where).get()!;
    const old = JSON.parse(history.value).map(({ runKey: _runKey, ...entry }: Record<string, unknown>) => entry);
    app.db.update(pluginUserStore).set({ value: JSON.stringify(old) }).where(where).run();
  }
  if (caseName === "aliased legacy row") {
    const renewal = await send(device, generation, logCommand({ ...base, runKey: runA, previousEntryId: original.id }));
    expect(renewal).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: rowId } } } });
  }
  const trackerId = caseName === "other tracker" ? "another" : "work";
  if (trackerId === "another") {
    const { trackers: [tracker] } = json(await admin.get("/api/plugins/timer/trackers"));
    json(await admin.put("/api/plugins/timer/trackers/another", { ...tracker, id: trackerId, name: "Another" }));
  }
  const other = await send(device, generation, logCommand({
    ...base, trackerId, runKey: "1765188000000:" + trackerId, previousEntryId: original.id,
    start: "2026-12-08T10:00", end: "2026-12-08T10:25",
  }));
  expect(other.outcome).toBe("applied");
  expect(other.outcome === "applied" && other.target.fields.rowId?.value).not.toBe(rowId);
  expect(await rows()).toBe(2);
});

it("two browser tabs with different write suffixes for the same run create one row", async () => {
  const { rows } = await setup(admin);
  const a = json(await admin.post("/api/plugins/timer/log", { ...base, entryId: "1765184400000:work:tab-a" })).rowId;
  const b = json(await admin.post("/api/plugins/timer/log", { ...base, entryId: "1765184400000:work:tab-b" })).rowId;
  expect(b).toBe(a);
  expect(await rows()).toBe(1);
});

it("a browser log and an iPad log of the same run create one row in either order", async () => {
  const { device, generation, rows } = await setup(admin);
  const web = json(await admin.post("/api/plugins/timer/log", { ...base, entryId: "1765184400000:work:tab-a" })).rowId;
  const outcome = await send(device, generation, logCommand({ ...base, runKey: "1765184400000:work" }));
  expect(outcome).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: web } } } });
  const second = await send(device, generation, logCommand({ ...base, runKey: "1765184500000:work" }));
  expect(second.outcome).toBe("applied");
  const again = json(await admin.post("/api/plugins/timer/log", { ...base, entryId: "1765184500000:work:tab-b" })).rowId;
  expect(second.outcome === "applied" && second.target.fields.rowId?.value).toBe(again);
  expect(await rows()).toBe(2);
});

it("focus-round keys from browser and iPad coalesce, and differ from the session key", async () => {
  const { device, generation, rows } = await setup(admin);
  json(await admin.post("/api/plugins/timer/log", { ...base, mode: "pomodoro", entryId: "1765184400000:work:focus:2:tab-a" }));
  expect((await send(device, generation, logCommand({ ...base, mode: "pomodoro", runKey: "1765184400000:work:focus:2" }))).outcome).toBe("applied");
  expect(await rows()).toBe(1);
});

it("refuses a run key that names another tracker or carries extra parts", async () => {
  const { device, generation, rows } = await setup(admin);
  for (const runKey of ["1765184400000:other", "1765184400000:work:focus:1:extra", "x:work", "1765184400000:work:focus:0"]) {
    expect((await send(device, generation, logCommand({ ...base, runKey }))).outcome).toBe("refused");
  }
  expect(await rows()).toBe(0);
});

it("retry re-evaluates a refused log once access is back and still yields one row with a browser log of the same run", async () => {
  const member = await inviteUser(app, admin, { name: "m", email: "m@example.test", password: "passphrase" });
  const { database, device, generation, rows } = await setup(member);
  const userId = await member.id();
  json(await admin.delete(`/api/pages/${database}/shares/${userId}`));
  const command = logCommand({ ...base, runKey: "1765184400000:work" });
  expect(await send(device, generation, command)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  // Without retry the stored refusal is returned.
  json(await admin.put(`/api/pages/${database}/shares`, { userId, role: "editor" }));
  expect(await send(device, generation, command)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  const web = json(await member.post("/api/plugins/timer/log", { ...base, entryId: "1765184400000:work:tab" })).rowId;
  const retried = await send(device, generation, command, true);
  expect(retried).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: web } } } });
  expect(await send(device, generation, command, true)).toEqual(retried);
  expect(await rows()).toBe(1);
});

it("retry is ignored for other command families and for an applied log", async () => {
  const { device, generation, rows } = await setup(admin);
  const command = logCommand({ ...base, runKey: "1765184400000:work" });
  const first = await send(device, generation, command);
  expect(first.outcome).toBe("applied");
  expect(await send(device, generation, command, true)).toEqual(first);
  expect(await rows()).toBe(1);
  const id = uuidAt();
  const pause = edit("timer.pause", { id, input: { baseRev: 0, runningMs: 0 } }, {}, id);
  const res = await call(device, "/timer/pause", { incarnation: generation, command: pause, retry: true });
  expect(res.statusCode).toBe(400);
});

it("device tracker routes keep browser rights: unshared database, guests and malformed keys", async () => {
  const member = await inviteUser(app, admin, { name: "m2", email: "m2@example.test", password: "passphrase" });
  const { database, device } = await setup(member);
  expect(json(await get(device, "/timer/trackers")).trackers).toHaveLength(1);
  expect((await get(device, "/timer/trackers/work/history")).statusCode).toBe(200);
  json(await admin.delete(`/api/pages/${database}/shares/${await member.id()}`));
  expect((await get(device, "/timer/trackers/work/history")).statusCode).toBe(404);
  expect((await get(device, "/timer/trackers/work/totals")).statusCode).toBe(404);
  expect((await get(device, `/timer/databases/${database}/columns`)).statusCode).toBe(404);
  expect((await get(device, "/timer/trackers/a.b/history")).statusCode).toBe(400);
  app.db
    .update(users)
    .set({ role: "guest" })
    .where(eq(users.id, await member.id()))
    .run();
  const guestTemplate = await call(device, "/timer/templates/study", { workspaceId: workspace });
  expect([403, 404]).toContain(guestTemplate.statusCode);
  const spaces = await get(device, "/timer/template-spaces");
  if (spaces.statusCode === 200) expect(spaces.json().workspaces).toEqual([]);
});

it("requires the enabled Timer service for each device tracker route", async () => {
  const { database, device } = await setup(admin);
  const routes = [
    ["GET", "/trackers"],
    ["PUT", "/trackers/work"],
    ["DELETE", "/trackers/work"],
    ["GET", "/databases"],
    ["GET", `/databases/${database}/columns`],
    ["POST", `/databases/${database}/columns`],
    ["GET", `/context/${database}`],
    ["GET", "/trackers/work/options/property"],
    ["POST", "/trackers/work/options/property"],
    ["GET", "/trackers/work/totals"],
    ["GET", "/trackers/work/history"],
    ["DELETE", "/log/row"],
    ["GET", "/template-spaces"],
    ["POST", "/templates/study"],
  ] as const;
  const assertUnavailable = async () => {
    for (const [method, suffix] of routes) {
      const response = await anon.request(method, prefix + "/timer" + suffix, undefined, bearer(device.access_token));
      expect(response.statusCode, method + " " + suffix + " " + response.body).toBe(404);
    }
  };

  // Keep the plugin routes registered so the HTTP guard is tested independently of plugin routing.
  const unregistered = vi.spyOn(app.plugins, "mobileTimer").mockReturnValue(undefined);
  await assertUnavailable();
  unregistered.mockRestore();
  json(await admin.patch("/api/admin/plugins/timer", { enabled: false }));
  await assertUnavailable();
});

it("validates a Timer resource key before the browser handler sees it", async () => {
  const { device } = await setup(admin);
  // A well-formed but unknown context is allowed and returns a null match.
  expect(json(await get(device, "/timer/context/unknown"))).toEqual({ match: null });
  for (const key of ["a.b", "a%2Fb", "x".repeat(65)]) {
    expect(json(await get(device, "/timer/context/" + key), 400)).toMatchObject({ error: "invalid_input" });
  }
});

it("uses the entry's database grant when tracker history spans two databases", async () => {
  const member = await inviteUser(app, admin, { name: "history", email: "history@example.test", password: "passphrase" });
  const old = await setup(member);
  const posted = json(await member.post("/api/plugins/timer/log", { ...base, entryId: "1765184400000:work:old" }));
  const current = await setup(member); // Retargets the same tracker, which still owns the old log.
  expect(json(await get(current.device, "/timer/trackers/work/history")).entries).toMatchObject([{ id: posted.rowId }]);
  const userId = await member.id();
  json(await admin.put(`/api/pages/${old.database}/shares`, { userId, role: "viewer" }));
  expect(json(await member.get(`/api/databases/${old.database}/rows/${posted.rowId}`)).row.id).toBe(posted.rowId);
  expect(json(await get(current.device, "/timer/trackers/work/history")).entries).toEqual([]);
});

it("rechecks the tracker database's editor grant after loading columns and before saving", async () => {
  const member = await inviteUser(app, admin, { name: "editor", email: "editor@example.test", password: "passphrase" });
  const { database, device } = await setup(member);
  const userId = await member.id();
  const {
    trackers: [tracker],
  } = json(await get(device, "/timer/trackers"));
  let revoked = false;
  afterColumns = (url) => {
    if (url !== `/api/databases/${database}/properties`) return;
    app.db
      .update(pagePermissions)
      .set({ role: "viewer" })
      .where(and(eq(pagePermissions.pageId, database), eq(pagePermissions.userId, userId)))
      .run();
    revoked = true;
  };
  const res = await anon.request("PUT", prefix + "/timer/trackers/work", { ...tracker, name: "Should not be stored" }, bearer(device.access_token));
  expect(revoked).toBe(true);
  expect(res.statusCode, res.body).toBe(403);
  expect(json(await get(device, "/timer/trackers")).trackers).toMatchObject([{ name: "Work" }]);
});

it("returns no template workspaces for a guest before querying workspaces", async () => {
  const member = await inviteUser(app, admin, { name: "guest", email: "guest@example.test", password: "passphrase" });
  const device = await signInDevice(anon, member);
  expect(json(await get(device, "/timer/template-spaces")).workspaces.length).toBeGreaterThan(0);
  app.db
    .update(users)
    .set({ role: "guest" })
    .where(eq(users.id, await member.id()))
    .run();
  const before = workspaceReads;
  expect(json(await get(device, "/timer/template-spaces"))).toEqual({ workspaces: [] });
  expect(workspaceReads).toBe(before);
});

it("allows ordinary rows and browser and device logs in a locked database", async () => {
  const { database, device, generation, rows } = await setup(admin);
  json(await admin.patch(`/api/pages/${database}`, { locked: true }));
  const ordinary = await admin.post(`/api/databases/${database}/rows`, { title: "Ordinary row" });
  const log = await admin.post("/api/plugins/timer/log", { ...base, entryId: "1765184400000:work:tab" });
  expect(ordinary.statusCode).toBe(200);
  expect(log.statusCode, log.body).toBe(ordinary.statusCode);
  expect(await send(device, generation, logCommand({ ...base, runKey: "1765184500000:work" }))).toMatchObject({ outcome: "applied" });
  expect(await rows()).toBe(3);
});

it("coalesces overlapping browser writes after both have begun staging the default row template", async () => {
  const { database, rows } = await setup(admin);
  const templateId = json(await admin.post(`/api/databases/${database}/templates`, {})).template.id;
  json(await admin.put(`/api/databases/${database}/default-template`, { templateId }));
  const original = templates.copyTree;
  let entered = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(templates, "copyTree").mockImplementation(async (...args) => {
    if (++entered === 2) release();
    await gate;
    return original(...args);
  });
  const results = await Promise.all(
    ["a", "b"].map((suffix) =>
      admin.post("/api/plugins/timer/log", {
        ...base,
        entryId: "1765184400000:work:" + suffix,
      }),
    ),
  );
  expect(entered).toBe(2);
  expect(json(results[0]!).rowId).toBe(json(results[1]!).rowId);
  expect(await rows()).toBe(1);
}, 30_000);

it("rejects a read-only API token on the browser log route (RECHECK S1)", async () => {
  const { rows } = await setup(admin);
  const { token } = json(await admin.post("/api/tokens", { name: "Reader", workspaceIds: [workspace], readOnly: true, expiresInDays: null }));
  const posted = await anon.post("/api/plugins/timer/log", { ...base, entryId: "1765184400000:work:tab" }, bearer(token));
  expect(posted.statusCode).toBeGreaterThanOrEqual(400);
  expect(await rows()).toBe(0);
});

it("coalesces two simultaneous browser logs and an iPad log for the same run (RECHECK S2)", async () => {
  const { device, generation, rows } = await setup(admin);
  const input = { ...base, runKey: "1765184400000:work" };
  const [a, ios, b] = await Promise.all([
    admin.post("/api/plugins/timer/log", { ...base, entryId: input.runKey + ":tab-a" }),
    send(device, generation, logCommand(input)),
    admin.post("/api/plugins/timer/log", { ...base, entryId: input.runKey + ":tab-b" }),
  ]);
  const rowId = json(a).rowId;
  expect(ios).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: rowId } } } });
  expect(json(b).rowId).toBe(rowId);
  expect(await rows()).toBe(1);
});

it("replays the same log command after a lost reply as one row (RECHECK S3)", async () => {
  const { device, generation, rows } = await setup(admin);
  const command = logCommand({ ...base, runKey: "1765184400000:work" });
  const a = await send(device, generation, command);
  expect(a).toMatchObject({ outcome: "applied" });
  expect(await send(device, generation, command)).toEqual(a);
  expect(await rows()).toBe(1);
});

it("refuses a device log for a tracker whose database was trashed", async () => {
  const { database, device, generation } = await setup(admin);
  json(await admin.delete(`/api/pages/${database}`));
  expect(await send(device, generation, logCommand({ ...base, databaseId: database }))).toMatchObject({ outcome: "refused", reason: "target_trashed" });
});

async function loggedThenViewer() {
  const member = await inviteUser(app, admin, { name: "logger", email: "logger@example.test", password: "passphrase" });
  const rig = await setup(member);
  const key = "1765184400000:work";
  const { rowId } = json(await member.post("/api/plugins/timer/log", { ...base, entryId: key + ":first-tab" }));
  json(await admin.put(`/api/pages/${rig.database}/shares`, { userId: await member.id(), role: "viewer" }));
  return { ...rig, member, rowId, key };
}

it("checks editor access again on a different device command for a previously logged run", async () => {
  const { device, generation, database, key, rows } = await loggedThenViewer();
  expect(await send(device, generation, logCommand({ ...base, databaseId: database, runKey: key }))).toMatchObject({
    outcome: "refused",
    reason: "no_permission",
  });
  expect(await rows()).toBe(1);
});

it("checks editor access again before coalescing a browser log with an earlier run", async () => {
  const { member, key, rows } = await loggedThenViewer();
  const response = await member.post("/api/plugins/timer/log", { ...base, entryId: key + ":second-tab" });
  expect(json(response, 404)).toMatchObject({ error: "not_found" });
  expect(await rows()).toBe(1);
});

it("requires editor on the log database before attempting device deletion", async () => {
  const { device, rowId, rows } = await loggedThenViewer();
  const response = await anon.request("DELETE", prefix + "/timer/log/" + rowId + "?trackerId=work", undefined, bearer(device.access_token));
  expect(response.statusCode, response.body).toBe(403);
  expect(rowDeletes).toBe(0);
  expect(await rows()).toBe(1);
});

it("restricts timer keys to account/self scopes on Timer URLs", () => {
  const scope = {
    credentials: "device",
    methods: ["GET"],
    guests: false,
    minimum: "viewer",
    kind: "account",
    target: "self",
    nonResourceParams: { id: "timer" },
  };
  const path = prefix + "/timer/trackers/:id";
  expect(validateMobileScope(path, scope)).toEqual(scope);
  const reason = /Timer resource keys must use the authenticated Timer account handlers/;
  expect(() => validateMobileScope(prefix + "/other/:id", scope)).toThrow(reason);
  expect(() => validateMobileScope(path + "/:person", { ...scope, target: { userParam: "person" } })).toThrow(reason);
  const { target: _target, ...instance } = scope;
  expect(() => validateMobileScope(path, { ...instance, kind: "instance" })).toThrow(reason);
});

it("lists only owner and editor spaces for Timer templates", async () => {
  const member = await inviteUser(app, admin, { name: "template", email: "template@example.test", password: "passphrase" });
  const userId = await member.id();
  const own = await member.personalWorkspace();
  const ids = await Promise.all(
    ["editor", "viewer"].map(async (role) => {
      const {
        workspace: { id },
      } = json(await admin.post("/api/workspaces", { name: "Template " + role }));
      json(await admin.put(`/api/workspaces/${id}/members`, { userId, role }));
      return id;
    }),
  );
  const device = await signInDevice(anon, member);
  const { workspaces } = json(await get(device, "/timer/template-spaces"));
  expect(workspaces.map((space: { id: string }) => space.id)).toEqual(expect.arrayContaining([own, ids[0]]));
  expect(workspaces.map((space: { id: string }) => space.id)).not.toContain(ids[1]);
});

it("rechecks device authorization after a Timer handler's asynchronous read", async () => {
  const device = await signInDevice(anon, admin);
  expect(json(await get(device, "/timer/template-spaces")).workspaces.length).toBeGreaterThan(0);
  let ran = false;
  afterWorkspaces = () => {
    ran = true;
    app.db.$client
      .prepare("UPDATE mobile_device_sessions SET revoked_at = ?, revoke_reason = 'manual' WHERE user_id = (SELECT id FROM users WHERE role = 'admin')")
      .run(Date.now());
  };
  const response = await get(device, "/timer/template-spaces");
  expect(ran).toBe(true);
  expect(json(response, 401)).toMatchObject({ error: "session_revoked" });
});
