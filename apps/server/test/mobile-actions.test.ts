import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import * as Y from "yjs";
import {
  mobileActionRevisionSchema,
  mobileCommandBatchSchema,
  mobileCommandResultsSchema,
  type ButtonConfigInput,
  type MobileActionCommand,
  type MobileActionSource,
  type MobileCommandBatch,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { setProsemirrorJSON } from "../src/collab.js";
import { openDb } from "../src/db/index.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { actionHandler } from "../src/mobile/parity/actions/execute.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const COMMANDS = "/api/mobile/v1/commands";
const REVISIONS = "/api/mobile/v1/actions/revisions";
const ACTIONS = ["button.press", "form.submit", "automation.run", "automation.pause", "automation.resume"] as const;
type Action = (typeof ACTIONS)[number];
const RUNS = ACTIONS.slice(0, 3);

let app: FastifyInstance;
let admin: Client;
let member: Client;
let device: Client;
let token: string;
let memberId: string;
let adminId: string;
let database: string;
let destination: string;
let rowId: string;
let note: string;
let title: string;
let formPage: string;
let propertyId: string;
let workspaceId: string;
let incarnation: string;
let hook: string;
let webhookServer: Server | undefined;
let received: { method?: string; key?: string; body: Record<string, unknown> }[];
let webhookStatuses: number[];
let automationIds: Record<string, string>;
let fixtures: Map<Action, MobileActionCommand>;

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function uuid() {
  const time = Date.now().toString(16).padStart(12, "0");
  const random = randomBytes(9).toString("hex");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(0, 3)}-8${random.slice(3, 6)}-${random.slice(6)}`;
}

function formDocument(config: ButtonConfigInput) {
  return { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "form", config } }] };
}

function buttonSettings(): ButtonConfigInput {
  return {
    label: "Press",
    steps: [
      { type: "update_row", values: { [note]: "{{user}} {{today}}" } },
      { type: "add_row", databaseId: destination, values: { [title]: "{{row.Note}}" }, content: "**Created by button**" },
      { type: "webhook", url: hook, body: '{"action":"press","value":"{{row.Note}}"}' },
    ],
  };
}

function formSettings(): ButtonConfigInput {
  return {
    label: "Send",
    form: { fields: [{ id: "answer", label: "Answer", type: "text", required: true }] },
    steps: [
      { type: "add_row", databaseId: destination, values: { [title]: "{{form.Answer}} by {{user}}" } },
      { type: "webhook", url: hook, body: '{"action":"submit","value":"{{form.Answer}}"}' },
    ],
  };
}

function automate(type: Action) {
  return {
    name: type,
    trigger: { type: "row_added" },
    enabled: type === "automation.pause",
    steps:
      type === "automation.run"
        ? [
            { type: "add_row", databaseId: destination, values: { [title]: "Run by {{user}}" } },
            { type: "webhook", url: hook, body: '{"action":"run","value":"{{user}}"}' },
          ]
        : [{ type: "open", url: "/page/nothing" }],
  };
}

async function revision(source: MobileActionSource, access = token) {
  const response = await device.request("GET", `${REVISIONS}?${new URLSearchParams(source)}`, undefined, bearer(access));
  return mobileActionRevisionSchema.parse(ok(response));
}

async function command(type: Action, source?: MobileActionSource): Promise<MobileActionCommand> {
  const target =
    source ??
    (type === "button.press"
      ? { kind: "column", databaseId: database, propertyId, rowId }
      : type === "form.submit"
        ? { kind: "block", pageId: formPage, blockId: "form" }
        : { kind: "automation", databaseId: database, automationId: automationIds[type]! });
  const rev = await revision(target);
  incarnation = rev.incarnation;
  const { revision: definitionRevision } = rev;
  const payload =
    target.kind === "automation"
      ? { databaseId: target.databaseId, automationId: target.automationId, definitionRevision }
      : { source: target, now: new Date().toISOString(), form: { answer: "Yes" }, definitionRevision };
  return { id: uuid(), type, payload, base: {}, dependsOn: [] } as MobileActionCommand;
}

async function send(commands = [...fixtures.values()], client = device, access = token) {
  return mobileCommandResultsSchema.parse(ok(await client.post(COMMANDS, { incarnation, commands }, bearer(access)))).outcomes;
}

function readRows(server = app) {
  return server.db.$client
    .prepare(
      "SELECT title, props, content_text AS content, created_by AS author FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 ORDER BY title",
    )
    .all(destination);
}

function automationState(server = app) {
  return server.db.$client.prepare("SELECT name, enabled, created_by AS author FROM automations WHERE database_id = ? ORDER BY name").all(database);
}

function runs(server = app) {
  return server.db.$client.prepare("SELECT automation_id AS automationId, row_id AS rowId, error FROM automation_runs").all();
}

function count(table: "mobile_command_effects" | "mobile_command_receipts", server = app) {
  return server.db.$client.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
}

async function setupWebhook() {
  received = [];
  webhookStatuses = [];
  webhookServer = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      received.push({ method: req.method, key: req.headers["idempotency-key"] as string | undefined, body: JSON.parse(body) });
      res.writeHead(webhookStatuses.shift() ?? 204).end();
    });
  });
  await new Promise<void>((resolve) => webhookServer!.listen(0, "127.0.0.1", resolve));
  hook = `http://127.0.0.1:${(webhookServer.address() as AddressInfo).port}/action`;
  ok(await admin.put("/api/admin/settings", { webhookPrivateNetworks: true }));
}

async function grant(role: "full" | "editor" | "commenter" | "viewer" | null) {
  for (const id of [database, destination, formPage]) {
    const response = role ? await admin.put(`/api/pages/${id}/shares`, { userId: memberId, role }) : await admin.delete(`/api/pages/${id}/shares/${memberId}`);
    ok(response);
  }
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  adminId = await admin.id();
  member = await inviteUser(app, admin, { name: "Alice", email: "alice@example.test", password: "passphrase-alice" });
  memberId = await member.id();
  device = new Client(app);
  token = (await signInDevice(device, member)).access_token;
  workspaceId = await admin.personalWorkspace();
  database = ok(await admin.post("/api/databases", { workspaceId, title: "Source" })).database.id;
  destination = ok(await admin.post("/api/databases", { workspaceId, title: "Destination" })).database.id;
  title = ok(await admin.get(`/api/databases/${destination}`)).database.properties.find((p: { type: string }) => p.type === "title").id;
  note = ok(await admin.post(`/api/databases/${database}/properties`, { name: "Note", type: "text" })).property.id;
  rowId = ok(await admin.post(`/api/databases/${database}/rows`, { title: "Source row" })).row.id;
  formPage = await admin.createPage(workspaceId, "Form");
  await grant("editor");
  await setupWebhook();
  propertyId = ok(await admin.post(`/api/databases/${database}/properties`, { name: "Action", type: "button", config: { button: buttonSettings() } })).property
    .id;
  ok(await admin.put(`/api/pages/${formPage}/content`, { content: formDocument(formSettings()) }));
  automationIds = {};
  for (const type of ACTIONS.slice(2)) automationIds[type] = ok(await admin.post(`/api/databases/${database}/automations`, automate(type))).automation.id;
  fixtures = new Map();
  for (const type of ACTIONS) fixtures.set(type, await command(type));
});

afterEach(async () => {
  await app?.close();
  app?.db.$client.close();
  if (webhookServer) {
    await new Promise<void>((resolve, reject) => webhookServer!.close((error) => (error ? reject(error) : resolve())));
    webhookServer = undefined;
  }
});

it("replays every action after a lost reply and keeps the originally resolved inputs, notifications and deliveries", async () => {
  const press = fixtures.get("button.press") as Extract<MobileActionCommand, { type: "button.press" }>;
  const live = vi.spyOn(app.liveEvents, "rowCreated");
  await device.post(COMMANDS, { incarnation, commands: [...fixtures.values()] }, bearer(token));
  expect(readRows()).toHaveLength(3);
  expect(live).toHaveBeenCalledTimes(3);
  expect(received.map(({ body }) => body)).toEqual([
    { action: "press", value: `Alice ${press.payload.now.slice(0, 10)}` },
    { action: "submit", value: "Yes" },
    { action: "run", value: "Alice" },
  ]);
  expect(new Set(received.map(({ key }) => key)).size).toBe(3);
  expect(received.every(({ method, key }) => method === "POST" && /^[a-f0-9]{64}:\d+:\d+$/.test(key ?? ""))).toBe(true);
  expect(runs()).toEqual([{ automationId: automationIds["automation.run"], rowId: null, error: null }]);
  expect(automationState()).toEqual([
    { name: "automation.pause", enabled: 0, author: adminId },
    { name: "automation.resume", enabled: 1, author: memberId },
    { name: "automation.run", enabled: 0, author: adminId },
  ]);
  const receipts = app.db.$client.prepare("SELECT command_id, outcome FROM mobile_command_receipts").all() as {
    command_id: string;
    outcome: string;
  }[];
  expect(receipts).toHaveLength(5);
  expect(app.db.$client.prepare("SELECT name FROM pragma_table_info('mobile_command_receipts')").pluck().all()).not.toContain("action_inputs");
  app.db.$client.prepare("UPDATE users SET name = 'Different' WHERE id = ?").run(memberId);
  await grant("viewer");
  const replay = await send();
  expect(replay).toEqual(ACTIONS.map((type) => JSON.parse(receipts.find((item) => item.command_id === fixtures.get(type)!.id)!.outcome)));
  expect(replay.every((outcome) => outcome.outcome === "applied")).toBe(true);
  expect(readRows()).toHaveLength(3);
  expect(received).toHaveLength(3);
  expect(live).toHaveBeenCalledTimes(3);
  expect(runs()).toHaveLength(1);
});

it("accepts concurrent first delivery of all five actions from independent SQLite workers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-action-race-"));
  const file = join(dir, "race.db");
  const gate = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  let server: FastifyInstance | undefined;
  try {
    await app.db.$client.backup(file);
    const batch = mobileCommandBatchSchema.parse({ incarnation, commands: [...fixtures.values()] });
    const racers = Array.from({ length: 3 }, () => {
      const worker = new Worker(new URL("./mobile-commands-worker.ts", import.meta.url), {
        execArgv: ["--import", "tsx"],
        workerData: { file, gate, batch, access: token, secret: app.config.appSecret, appUrl: app.config.appUrl },
      });
      workers.push(worker);
      return {
        ready: new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        }),
        result: new Promise<{ applied: boolean; result: unknown }>((resolve, reject) => {
          worker.on("message", (value) => {
            if (value !== "ready") resolve(value);
          });
          worker.once("error", reject);
        }),
      };
    });
    const results = Promise.all(racers.map((racer) => racer.result));
    void results.catch(() => {});
    await Promise.all(racers.map((racer) => racer.ready));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    const replies = await results;
    expect(replies.filter(({ applied }) => applied)).toHaveLength(1);
    for (const { result } of replies) {
      expect(result).toEqual(replies[0]!.result);
      expect(mobileCommandResultsSchema.parse(result).outcomes.map(({ outcome }) => outcome)).toEqual(Array(5).fill("applied"));
    }
    server = await buildApp({ db: openDb(file), config: { ...app.config, dataDir: dir } });
    const live = vi.spyOn(server.liveEvents, "rowCreated");
    expect(count("mobile_command_receipts", server)).toBe(5);
    expect(count("mobile_command_effects", server)).toBe(3);
    await server.ready();
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(readRows(server)).toHaveLength(3);
    expect(live).toHaveBeenCalledTimes(3);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    await server?.close();
    server?.db.$client.close();
    removeTestTempDirSync(dir);
  }
}, 30_000);

it.each(["edited", "reverted edit", "deleted"] as const)("refuses every action after a %s definition, with no writes or effects", async (change) => {
  const prop = `/api/databases/${database}/properties/${propertyId}`;
  if (change === "deleted") ok(await admin.delete(prop));
  else {
    ok(await admin.patch(prop, { config: { button: { ...buttonSettings(), label: "Changed" } } }));
    if (change === "reverted edit") ok(await admin.patch(prop, { config: { button: buttonSettings() } }));
  }
  const doc = `/api/pages/${formPage}/content`;
  ok(
    await admin.put(doc, {
      content: change === "deleted" ? { type: "doc", content: [{ type: "paragraph" }] } : formDocument({ ...formSettings(), label: "Changed" }),
    }),
  );
  if (change === "reverted edit") ok(await admin.put(doc, { content: formDocument(formSettings()) }));
  for (const type of ACTIONS.slice(2)) {
    const path = `/api/automations/${automationIds[type]}`;
    if (change === "deleted") ok(await admin.delete(path));
    else {
      ok(await admin.put(path, { ...automate(type), name: "Changed" }));
      if (change === "reverted edit") ok(await admin.put(path, automate(type)));
    }
  }
  const before = automationState();
  const reason = change === "deleted" ? "definition_deleted" : "definition_edited";
  const refused = await send();
  expect(refused).toEqual(ACTIONS.map((type) => ({ id: fixtures.get(type)!.id, outcome: "refused", reason, message: expect.any(String) })));
  expect(await send()).toEqual(refused);
  expect(readRows()).toEqual([]);
  expect(automationState()).toEqual(before);
  expect(runs()).toEqual([]);
  expect(received).toEqual([]);
  expect(count("mobile_command_effects")).toBe(0);
});

it.each(["commenter", "viewer", null] as const)("uses the current %s grant for all five actions", async (role) => {
  await grant(role);
  const before = automationState();
  expect(await send()).toMatchObject(ACTIONS.map(() => ({ outcome: "refused", reason: "no_permission" })));
  expect(automationState()).toEqual(before);
  expect(readRows()).toEqual([]);
  expect(runs()).toEqual([]);
  expect(received).toEqual([]);
});

it("preserves editor access after a full grant is lowered to editor, as on the web", async () => {
  await grant("full");
  for (const type of ACTIONS) fixtures.set(type, await command(type));
  await grant("editor");
  expect((await send()).map(({ outcome }) => outcome)).toEqual(Array(5).fill("applied"));
});

it("refuses every action when its source is trashed", async () => {
  const before = automationState();
  for (const id of [formPage, database]) ok(await admin.delete(`/api/pages/${id}`));
  expect(await send()).toMatchObject(ACTIONS.map(() => ({ outcome: "refused", reason: "target_trashed" })));
  expect(automationState()).toEqual(before);
  expect(readRows()).toEqual([]);
  expect(runs()).toEqual([]);
  expect(received).toEqual([]);
});

it("rolls back earlier writes and webhook intents when a later destination is trashed or denies access", async () => {
  const config = buttonSettings();
  config.steps = [
    { type: "add_row", databaseId: destination, values: { [title]: "Rollback" } },
    { type: "create_page", parentId: formPage, title: "Blocked destination" },
    { type: "webhook", url: hook },
  ];
  ok(await admin.patch(`/api/databases/${database}/properties/${propertyId}`, { config: { button: config } }));
  const trashed = await command("button.press");
  ok(await admin.delete(`/api/pages/${formPage}`));
  expect(await send([trashed])).toMatchObject([{ outcome: "refused", reason: "target_trashed" }]);
  const denied = await command("button.press");
  ok(await admin.post(`/api/pages/${formPage}/restore`));
  ok(await admin.delete(`/api/pages/${formPage}/shares/${memberId}`));
  expect(await send([denied])).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
  expect(readRows()).toEqual([]);
  expect(received).toEqual([]);
  expect(count("mobile_command_effects")).toBe(0);
});

it("binds a definition revision to its source and device without disclosing stale content after access is removed", async () => {
  const press = fixtures.get("button.press")!;
  const form = fixtures.get("form.submit")!;
  const foreignDevice = (await signInDevice(device, member)).access_token;
  expect(await send([press], device, foreignDevice)).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  const swapped = { ...form, id: uuid(), payload: { ...form.payload, definitionRevision: press.payload.definitionRevision } } as MobileActionCommand;
  expect(await send([swapped])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  const withBase = { ...press, id: uuid(), base: { extras: press.payload.definitionRevision } };
  expect(await send([withBase])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  await grant(null);
  ok(await admin.put(`/api/pages/${formPage}/content`, { content: formDocument({ ...formSettings(), label: "Private change" }) }));
  const result = await send([form]);
  expect(result).toEqual([{ id: form.id, outcome: "refused", reason: "no_permission", message: expect.any(String) }]);
  expect(JSON.stringify(result)).not.toContain("Private change");
});

it("detects an unsaved form edit and reports a removed form as deleted, while unrelated page edits keep the revision", async () => {
  const form = fixtures.get("form.submit") as Extract<MobileActionCommand, { type: "form.submit" }>;
  const { source, definitionRevision } = form.payload;
  const doc = formDocument(formSettings());
  ok(await admin.put(`/api/pages/${formPage}/content`, { content: { ...doc, content: [...doc.content, { type: "paragraph" }] } }));
  expect((await revision(source)).revision).toBe(definitionRevision);
  const live = new Y.Doc();
  const storage = vi.spyOn(app.collab.documents, "get");
  try {
    setProsemirrorJSON(live, formDocument({ ...formSettings(), label: "Unsaved" }));
    storage.mockReturnValue(live as unknown as NonNullable<ReturnType<typeof app.collab.documents.get>>);
    expect(await send([form])).toMatchObject([{ outcome: "refused", reason: "definition_edited" }]);
    setProsemirrorJSON(live, { type: "doc", content: [] });
    expect(await send([{ ...form, id: uuid() }])).toMatchObject([{ outcome: "refused", reason: "definition_deleted" }]);
  } finally {
    storage.mockRestore();
    live.destroy();
  }
  ok(await admin.put(`/api/pages/${formPage}/content`, { content: formDocument({ ...formSettings(), form: null }) }));
  expect(await send([{ ...form, id: uuid() }])).toMatchObject([{ outcome: "refused", reason: "definition_deleted" }]);
  expect(received).toEqual([]);
});

it("issues a new revision after the last block button is removed and restored", async () => {
  const form = fixtures.get("form.submit") as Extract<MobileActionCommand, { type: "form.submit" }>;
  const page = `/api/pages/${formPage}/content`;
  ok(await admin.put(page, { content: { type: "doc", content: [{ type: "paragraph" }] } }));
  ok(await admin.put(page, { content: formDocument(formSettings()) }));
  expect((await revision(form.payload.source)).revision).not.toBe(form.payload.definitionRevision);
  expect(await send([form])).toMatchObject([{ outcome: "refused", reason: "definition_edited" }]);
});

it("refuses writes to a locked row and allows row inserts into a locked database", async () => {
  const automationId = automationIds["automation.run"];
  ok(
    await admin.put(`/api/automations/${automationId}`, {
      trigger: { type: "row_added" },
      enabled: false,
      steps: [{ type: "update_row", values: { [note]: "Must not write" } }],
    }),
  );
  const run = (await command("automation.run")) as Extract<MobileActionCommand, { type: "automation.run" }>;
  ok(await admin.patch(`/api/pages/${rowId}`, { locked: true }));
  expect(await send([fixtures.get("button.press")!])).toMatchObject([{ outcome: "refused", reason: "locked" }]);
  expect(await send([{ ...run, payload: { ...run.payload, rowId } }])).toMatchObject([{ outcome: "refused", reason: "locked" }]);
  expect((await member.post(`/api/automations/${automationId}/run`, { rowId })).statusCode).toBe(423);
  const show = fixtures.get("form.submit")!;
  ok(await admin.patch(`/api/pages/${destination}`, { locked: true }));
  expect(await send([show])).toMatchObject([{ outcome: "applied" }]);
  expect(readRows()).toHaveLength(1);
});

it("refuses template file copies as online-only before any queued write or webhook can escape", async () => {
  const template = ok(await admin.post(`/api/databases/${destination}/templates`)).template.id;
  ok(await admin.put(`/api/databases/${destination}/default-template`, { templateId: template }));
  const { source } = (fixtures.get("button.press") as Extract<MobileActionCommand, { type: "button.press" }>).payload;
  expect((await revision(source)).availability).toBe("online_only");
  const { source: form } = (fixtures.get("form.submit") as Extract<MobileActionCommand, { type: "form.submit" }>).payload;
  expect((await revision(form)).availability).toBe("online_only");
  expect((await revision({ kind: "automation", databaseId: database, automationId: automationIds["automation.run"]! })).availability).toBe("online_only");
  expect(await send()).toMatchObject([
    ...RUNS.map(() => ({ outcome: "refused", reason: "online_only" })),
    { outcome: "applied", action: { enabled: false } },
    { outcome: "applied", action: { enabled: true } },
  ]);
  expect(readRows()).toEqual([]);
  expect(runs()).toEqual([]);
  expect(received).toEqual([]);
  expect(JSON.parse(app.db.$client.prepare("SELECT props FROM pages WHERE id = ?").pluck().get(rowId) as string)).toEqual({});
});

it("uses the same row writes, triggers, webhook payloads and automation controls as the web", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-action-parity-"));
  const file = join(dir, "web.db");
  let webServer: FastifyInstance | undefined;
  try {
    // The following button step must see the row-added automation's mutation.
    const config = buttonSettings();
    config.steps![2] = { type: "webhook", url: hook, body: '{"action":"press","value":"{{created.title}}"}' };
    ok(await admin.patch(`/api/databases/${database}/properties/${propertyId}`, { config: { button: config } }));
    fixtures.set("button.press", await command("button.press"));
    ok(
      await admin.post(`/api/databases/${destination}/automations`, {
        trigger: { type: "row_added" },
        steps: [
          { type: "update_row", values: { [title]: "Reviewed {{row.title}}" } },
          { type: "webhook", url: hook, body: '{"action":"row event","value":"{{row.title}}"}' },
        ],
      }),
    );
    await app.db.$client.backup(file);
    webServer = await buildApp({ db: openDb(file), config: { ...app.config, dataDir: dir } });
    const web = new Client(webServer);
    web.cookie = member.cookie;
    for (const type of ["button.press", "form.submit"] as const) {
      const { payload } = fixtures.get(type) as Extract<MobileActionCommand, { type: typeof type }>;
      ok(await web.post("/api/buttons/run", { source: payload.source, now: payload.now.slice(0, 16), form: payload.form }));
    }
    ok(await web.post(`/api/automations/${automationIds["automation.run"]}/run`));
    ok(await web.post(`/api/automations/${automationIds["automation.pause"]}/enabled`, { enabled: false }));
    ok(await web.post(`/api/automations/${automationIds["automation.resume"]}/enabled`, { enabled: true }));
    const events = received.splice(0).map(({ method, body }) => ({ method, body }));
    expect(events.map(({ body }) => body.action)).toEqual(["row event", "press", "row event", "submit", "run"]);
    const press = fixtures.get("button.press") as Extract<MobileActionCommand, { type: "button.press" }>;
    expect(events[1]!.body.value).toBe(`Reviewed Alice ${press.payload.now.slice(0, 10)}`);
    expect((await send()).every(({ outcome }) => outcome === "applied")).toBe(true);
    expect(received.map(({ method, body }) => ({ method, body }))).toEqual(events);
    expect(readRows()).toEqual(readRows(webServer));
    expect(automationState()).toEqual(automationState(webServer));
    expect(runs().filter((run) => (run as { rowId: string | null }).rowId === null)).toEqual(
      runs(webServer).filter((run) => (run as { rowId: string | null }).rowId === null),
    );
  } finally {
    await webServer?.close();
    webServer?.db.$client.close();
    removeTestTempDirSync(dir);
  }
});

it("puts nothing of a related row the person can't read into a queued web request or a cell", async () => {
  const clients = ok(await admin.post("/api/databases", { workspaceId, title: "Clients" })).database.id;
  const [seen, hidden] = await Promise.all(
    ["Seen client", "Hidden client"].map(async (name) => ok(await admin.post(`/api/databases/${clients}/rows`, { title: name })).row.id as string),
  );
  const relation = ok(await admin.post(`/api/databases/${database}/properties`, { name: "Client", type: "relation", config: { databaseId: clients } })).property.id;
  ok(await admin.patch(`/api/databases/${database}/rows/${rowId}`, { values: { [relation]: [seen, hidden] } }));
  ok(await admin.put(`/api/pages/${seen}/shares`, { userId: memberId, role: "viewer" }));
  const steps = [
    { type: "add_row", databaseId: destination, values: { [title]: "For {{row.Client}}" } },
    { type: "webhook", url: hook },
  ];
  ok(await admin.patch(`/api/databases/${database}/properties/${propertyId}`, { config: { button: { label: "Press", steps } } }));
  expect(await send([await command("button.press")])).toMatchObject([{ outcome: "applied", action: { created: [{ title: `For ${seen}` }] } }]);
  await vi.waitFor(() => expect(received).toHaveLength(1));
  expect(received[0]!.body).toMatchObject({ row: { id: rowId, values: { Client: seen } } });
  expect(JSON.stringify([received, readRows()])).not.toContain(hidden);
});

it("queues page links and body notifications only after the new page commits", async () => {
  const stored = vi.spyOn(app.collab.storeHooks, "onStored");
  const live = vi.spyOn(app.liveEvents, "pageCreated");
  const config: ButtonConfigInput = {
    ...formSettings(),
    steps: [{ type: "create_page", title: "{{form.Answer}}", content: "Created by {{user}}", open: true }],
  };
  ok(await admin.put(`/api/pages/${formPage}/content`, { content: formDocument(config) }));
  stored.mockClear();
  const submit = await command("form.submit");
  const [outcome] = await send([submit]);
  expect(outcome).toMatchObject({ outcome: "applied", action: { created: [{ title: "Yes" }], open: expect.stringMatching(/^\/page\//) } });
  if (outcome?.outcome !== "applied") throw new Error("The form did not create its page.");
  const childId = outcome.action!.created[0]!.id;
  expect(ok(await member.get(`/api/pages/${childId}/content`)).markdown).toContain("Created by Alice");
  expect(ok(await member.get(`/api/pages/${formPage}/content`)).content.content).toContainEqual(
    expect.objectContaining({ type: "paragraph", content: [expect.objectContaining({ type: "pageLink", attrs: { pageId: childId, title: "Yes" } })] }),
  );
  expect(stored.mock.calls.filter(([pageId]) => pageId === childId)).toHaveLength(1);
  expect(live).toHaveBeenCalledExactlyOnceWith(workspaceId);
  expect(await send([submit])).toEqual([outcome]);
  expect(live).toHaveBeenCalledTimes(1);
});

it("rolls back all five actions when the receipt write fails, then accepts the same batch", async () => {
  const before = automationState();
  const live = vi.spyOn(app.liveEvents, "rowCreated");
  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_action_receipt BEFORE INSERT ON mobile_command_receipts
    WHEN NEW.command_id = '${fixtures.get("automation.resume")!.id}'
    BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;
  `);
  const response = await device.post(COMMANDS, { incarnation, commands: [...fixtures.values()] }, bearer(token));
  expect(response.statusCode).toBe(500);
  expect(readRows()).toEqual([]);
  expect(automationState()).toEqual(before);
  expect(runs()).toEqual([]);
  expect(count("mobile_command_receipts")).toBe(0);
  expect(count("mobile_command_effects")).toBe(0);
  expect(live).not.toHaveBeenCalled();
  expect(received).toEqual([]);
  app.db.$client.exec("DROP TRIGGER fail_action_receipt");
  expect((await send()).map(({ outcome }) => outcome)).toEqual(Array(5).fill("applied"));
});

it("refuses steps that depend on a webhook and stops further webhook sends after a failed delivery", async () => {
  const config = buttonSettings();
  config.steps!.push({ type: "open", url: "/page/result" });
  const path = `/api/databases/${database}/properties/${propertyId}`;
  ok(await admin.patch(path, { config: { button: config } }));
  const blocked = (await command("button.press")) as Extract<MobileActionCommand, { type: "button.press" }>;
  expect((await revision(blocked.payload.source)).availability).toBe("online_only");
  expect(await send([blocked])).toMatchObject([{ outcome: "refused", reason: "online_only" }]);
  expect(readRows()).toEqual([]);
  expect(received).toEqual([]);
  config.steps!.pop();
  config.steps!.push({ type: "webhook", url: hook, body: '{"action":"second"}' });
  ok(await admin.patch(path, { config: { button: config } }));
  webhookStatuses.push(503);
  const press = await command("button.press");
  expect(await send([press])).toMatchObject([{ outcome: "applied" }]);
  expect(await send([press])).toMatchObject([{ outcome: "applied" }]);
  expect(received.map(({ body }) => body.action)).toEqual(["press"]);
  expect(readRows()).toHaveLength(1);
});

it("discards pending deliveries and refuses old action batches after a restore", async () => {
  const batch: MobileCommandBatch = { incarnation, commands: [...fixtures.values()] };
  const principal = deviceCredential(app.db, token).principal!;
  const store = createCommandStore(app.db, app.config.appSecret, actionHandler(app));
  expect(store.execute(batch, () => ({ userId: principal.user.id, sessionId: principal.sessionId })).applied).toBe(true);
  expect(count("mobile_command_effects")).toBe(3);
  const live = vi.spyOn(app.liveEvents, "rowCreated");
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = lower(hex(randomblob(16)))").run();
  const response = await device.post(COMMANDS, batch, bearer(token));
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({ error: "commands_reset", reason: "incarnation_changed" });
  const fresh = await command("automation.run");
  expect(await send([fresh])).toMatchObject([{ outcome: "applied" }]);
  expect(received.map(({ body }) => body.action)).toEqual(["run"]);
  expect(live).toHaveBeenCalledTimes(1);
  expect(count("mobile_command_effects")).toBe(0);
});
