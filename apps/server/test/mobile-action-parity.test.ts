import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mobileActionRevisionSchema, mobileCommandResultsSchema, type MobileActionSource } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { localNow } from "../src/automations.js";
import { openDb } from "../src/db/index.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const COMMANDS = "/api/mobile/v1/commands";
const REVISIONS = "/api/mobile/v1/actions/revisions";

let app: FastifyInstance;
let admin: Client;
let member: Client;
let device: Client;
let token: string;
let memberId: string;
let workspaceId: string;
let source: string;
let sourceRow: string;
let destination: string;
let destTitle: string;
let incarnation: string;
let hook: string;
let webhookServer: Server;
let received: Record<string, unknown>[];

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}
function uuid(issued = Date.now()) {
  const time = issued.toString(16).padStart(12, "0");
  const random = randomBytes(9).toString("hex");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(0, 3)}-8${random.slice(3, 6)}-${random.slice(6)}`;
}
async function revision(src: MobileActionSource) {
  const response = await device.request("GET", `${REVISIONS}?${new URLSearchParams(src)}`, undefined, bearer(token));
  const parsed = mobileActionRevisionSchema.parse(ok(response));
  incarnation = parsed.incarnation;
  return parsed;
}
async function send(commands: unknown[]) {
  return mobileCommandResultsSchema.parse(ok(await device.post(COMMANDS, { incarnation, commands }, bearer(token)))).outcomes;
}
function blockDoc(config: unknown) {
  return { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "b1", config } }] };
}
async function press(pageId: string, now = new Date().toISOString(), type = "button.press") {
  const src = { kind: "block" as const, pageId, blockId: "b1" };
  const rev = await revision(src);
  return { id: uuid(), type, base: {}, dependsOn: [], payload: { source: src, now, form: {}, definitionRevision: rev.revision } };
}
async function automationCommand(type: string, databaseId: string, automationId: string) {
  const rev = await revision({ kind: "automation", databaseId, automationId });
  return { id: uuid(), type, base: {}, dependsOn: [], payload: { databaseId, automationId, definitionRevision: rev.revision } };
}
function rows(databaseId: string, server = app) {
  return server.db.$client.prepare("SELECT title, props FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 ORDER BY title").all(databaseId) as {
    title: string;
    props: string;
  }[];
}
function runs(server = app) {
  return server.db.$client.prepare("SELECT automation_id AS a, error FROM automation_runs ORDER BY created_at").all() as { a: string; error: string | null }[];
}
async function copyServer() {
  const dir = mkdtempSync(join(tmpdir(), "review-s12c-"));
  const file = join(dir, "copy.db");
  await app.db.$client.backup(file);
  const server = await buildApp({ db: openDb(file), config: { ...app.config, dataDir: dir } });
  const web = new Client(server);
  web.cookie = member.cookie;
  return {
    server,
    web,
    async close() {
      await server.close();
      server.db.$client.close();
      removeTestTempDirSync(dir);
    },
  };
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  member = await inviteUser(app, admin, { name: "Alice", email: "alice@example.test", password: "passphrase-alice" });
  memberId = await member.id();
  device = new Client(app);
  token = (await signInDevice(device, member)).access_token;
  workspaceId = await admin.personalWorkspace();
  source = ok(await admin.post("/api/databases", { workspaceId, title: "Source" })).database.id;
  destination = ok(await admin.post("/api/databases", { workspaceId, title: "Destination" })).database.id;
  destTitle = ok(await admin.get(`/api/databases/${destination}`)).database.properties.find((p: { type: string }) => p.type === "title").id;
  sourceRow = ok(await admin.post(`/api/databases/${source}/rows`, { title: "Row" })).row.id;
  for (const id of [source, destination]) ok(await admin.put(`/api/pages/${id}/shares`, { userId: memberId, role: "editor" }));
  received = [];
  webhookServer = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (c: string) => (body += c));
    req.on("end", () => {
      received.push(JSON.parse(body || "{}"));
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
  hook = `http://127.0.0.1:${(webhookServer.address() as AddressInfo).port}/h`;
  ok(await admin.put("/api/admin/settings", { webhookPrivateNetworks: true }));
});

afterEach(async () => {
  await app?.close();
  app?.db.$client.close();
  await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
});

async function buttonPage(config: unknown, existing?: string) {
  const pageId = existing ?? (await admin.createPage(workspaceId, "Buttons"));
  if (!existing) ok(await admin.put(`/api/pages/${pageId}/shares`, { userId: memberId, role: "editor" }));
  ok(await admin.put(`/api/pages/${pageId}/content`, { content: blockDoc(config) }));
  return pageId;
}

it.each([
  ["button.press", "page"],
  ["button.press", "row"],
  ["form.submit", "page"],
  ["form.submit", "row"],
])("R1 runs %s on a locked source %s on web and device", async (type, where) => {
  const pageId = await buttonPage(
    {
      label: "Add",
      form: type === "form.submit" ? { fields: [{ type: "text", id: "answer", label: "Answer" }] } : null,
      steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "From button" } }],
    },
    where === "row" ? sourceRow : undefined,
  );
  const cmd = await press(pageId, undefined, type);
  ok(await admin.patch(`/api/pages/${pageId}`, { locked: true }));
  const copy = await copyServer();
  try {
    ok(await copy.web.post("/api/buttons/run", { source: cmd.payload.source, now: cmd.payload.now.slice(0, 16), form: {} }));
    expect(await send([cmd])).toMatchObject([{ outcome: "applied" }]);
    expect(rows(destination)).toEqual(rows(destination, copy.server));
    expect(rows(destination)).toHaveLength(1);
  } finally {
    await copy.close();
  }
});

it("R2 allows triggered runs, manual runs, pause and resume on a locked database", async () => {
  const a = ok(
    await admin.post(`/api/databases/${source}/automations`, {
      name: "A",
      trigger: { type: "row_added" },
      enabled: true,
      steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "From automation" } }],
    }),
  ).automation.id;
  const pause = await automationCommand("automation.pause", source, a);
  const resume = await automationCommand("automation.resume", source, a);
  const run = await automationCommand("automation.run", source, a);
  ok(await admin.patch(`/api/pages/${source}`, { locked: true }));
  const copy = await copyServer();
  try {
    ok(await copy.web.post(`/api/databases/${source}/rows`, { title: "Trigger while locked" }));
    expect(rows(destination, copy.server)).toHaveLength(1);
    expect(ok(await copy.web.post(`/api/automations/${a}/enabled`, { enabled: false })).automation.enabled).toBe(false);
    expect(ok(await copy.web.post(`/api/automations/${a}/enabled`, { enabled: true })).automation.enabled).toBe(true);
    ok(await copy.web.post(`/api/automations/${a}/run`));
    ok(await member.post(`/api/databases/${source}/rows`, { title: "Trigger while locked" }));
    expect(await send([pause, resume, run])).toMatchObject([
      { outcome: "applied", action: { enabled: false } },
      { outcome: "applied", action: { enabled: true } },
      { outcome: "applied" },
    ]);
    expect(rows(destination)).toEqual(rows(destination, copy.server));
    expect(rows(destination)).toHaveLength(2);
  } finally {
    await copy.close();
  }
});

it("R3 applies queued pause, resume and run with one revision and replays all three receipts", async () => {
  const original = {
    name: "A",
    trigger: { type: "row_added" },
    enabled: true,
    steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "Manual run" } }],
  };
  const id = ok(await admin.post(`/api/databases/${source}/automations`, original)).automation.id;
  const pause = await automationCommand("automation.pause", source, id);
  const resume = { ...pause, id: uuid(), type: "automation.resume" };
  const run = { ...pause, id: uuid(), type: "automation.run" };
  const out = await send([pause, resume, run]);
  expect(out).toMatchObject([{ outcome: "applied", action: { enabled: false } }, { outcome: "applied", action: { enabled: true } }, { outcome: "applied" }]);
  expect(await send([pause, resume, run])).toEqual(out);
  expect(rows(destination)).toHaveLength(1);
  expect(runs()).toHaveLength(1);
  expect(await send([{ ...resume, id: uuid() }])).toMatchObject([{ outcome: "applied", action: { enabled: true } }]);
  ok(await admin.put(`/api/automations/${id}`, { ...original, steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "Edited" } }] }));
  expect(await send([{ ...run, id: uuid() }])).toMatchObject([{ outcome: "refused", reason: "definition_edited" }]);
  expect(await send([pause, resume, run])).toEqual(out);
  expect(rows(destination)).toHaveLength(1);
  const nextPause = await automationCommand("automation.pause", source, id);
  expect(await send([nextPause, { ...nextPause, id: uuid() }])).toMatchObject([
    { outcome: "applied", action: { enabled: false } },
    { outcome: "applied", action: { enabled: false } },
  ]);
});

it("R4 chained automations: web and device give the same rows and runs; replay adds nothing", async () => {
  const third = ok(await admin.post("/api/databases", { workspaceId, title: "Third" })).database.id;
  const thirdTitle = ok(await admin.get(`/api/databases/${third}`)).database.properties.find((p: { type: string }) => p.type === "title").id;
  ok(await admin.put(`/api/pages/${third}/shares`, { userId: memberId, role: "editor" }));
  // A on destination: row added -> add a row to Third + rename the row. B on Third: row added -> add a row to Third (loop).
  const A = ok(
    await admin.post(`/api/databases/${destination}/automations`, {
      name: "A",
      trigger: { type: "row_added" },
      steps: [
        { type: "update_row", values: { [destTitle]: "A saw {{row.title}} as {{user}}" } },
        { type: "add_row", databaseId: third, values: { [thirdTitle]: "from A" } },
        { type: "webhook", url: hook, body: '{"by":"A","user":"{{user}}"}' },
      ],
    }),
  ).automation.id;
  const B = ok(
    await admin.post(`/api/databases/${third}/automations`, {
      name: "B",
      trigger: { type: "row_added" },
      steps: [
        { type: "webhook", url: hook },
        { type: "add_row", databaseId: third, values: { [thirdTitle]: "from B" } },
      ],
    }),
  ).automation.id;
  const pageId = await buttonPage({ label: "Go", steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "pressed" } }] });
  const cmd = await press(pageId);
  const copy = await copyServer();
  try {
    expect((await revision(cmd.payload.source)).availability).toBe("queueable");
    const webResult = ok(await copy.web.post("/api/buttons/run", { source: cmd.payload.source, now: cmd.payload.now.slice(0, 16), form: {} }));
    await copy.server.automations.idle();
    const webRows = { dest: rows(destination, copy.server).map((r) => r.title), third: rows(third, copy.server).map((r) => r.title) };
    const webRuns = runs(copy.server).map((r) => [r.a === A ? "A" : r.a === B ? "B" : r.a, r.error]);
    const webHooks = received.splice(0);
    const out = await send([cmd]);
    expect(out[0]!.outcome).toBe("applied");
    expect(out[0]).toMatchObject({ action: { created: [{ title: "A saw pressed as Boris" }] } });
    expect(webResult.created[0].title).toBe("A saw pressed as Boris");
    const mobileRows = { dest: rows(destination).map((r) => r.title), third: rows(third).map((r) => r.title) };
    const mobileRuns = runs().map((r) => [r.a === A ? "A" : r.a === B ? "B" : r.a, r.error]);
    expect(mobileRows).toEqual(webRows);
    expect(mobileRuns).toEqual(webRuns);
    expect(received).toEqual(webHooks);
    expect(await send([cmd])).toEqual(out);
    expect(runs()).toHaveLength(mobileRuns.length);
    expect(received).toHaveLength(webHooks.length);
  } finally {
    await copy.close();
  }
});

it("R5 triggered automation whose author lost access: both web and device pause it and record the same error", async () => {
  const bob = await inviteUser(app, admin, { name: "Bob", email: "bob@example.test", password: "passphrase-bob" });
  const bobId = await bob.id();
  ok(await admin.put(`/api/pages/${destination}/shares`, { userId: bobId, role: "editor" }));
  const auto = ok(
    await bob.post(`/api/databases/${destination}/automations`, {
      name: "Bob's",
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [destTitle]: "touched by {{user}}" } }],
    }),
  ).automation.id;
  ok(await admin.delete(`/api/pages/${destination}/shares/${bobId}`));
  const pageId = await buttonPage({ label: "Go", steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "pressed" } }] });
  const cmd = await press(pageId);
  const copy = await copyServer();
  const state = (server: FastifyInstance) => server.db.$client.prepare("SELECT enabled, created_by AS by FROM automations WHERE id = ?").get(auto);
  try {
    ok(await copy.web.post("/api/buttons/run", { source: cmd.payload.source, now: cmd.payload.now.slice(0, 16), form: {} }));
    await copy.server.automations.drainRowCreations();
    expect(await send([cmd])).toMatchObject([{ outcome: "applied" }]);
    expect(state(app)).toEqual(state(copy.server));
    expect(runs().map((r) => r.error)).toEqual(runs(copy.server).map((r) => r.error));
  } finally {
    await copy.close();
  }
});

it("R6 advertises a triggered online-only step and rechecks changes at commit", async () => {
  const pageId = await buttonPage({ label: "Go", steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "pressed" } }] });
  const cmd = await press(pageId);
  expect((await revision(cmd.payload.source)).availability).toBe("queueable");
  ok(
    await admin.post(`/api/databases/${destination}/automations`, {
      name: "Hook then edit",
      trigger: { type: "row_added" },
      steps: [
        { type: "webhook", url: hook },
        { type: "update_row", values: { [destTitle]: "after hook" } },
      ],
    }),
  );
  expect(await revision(cmd.payload.source)).toMatchObject({ availability: "online_only", revision: cmd.payload.definitionRevision });
  const copy = await copyServer();
  try {
    ok(await copy.web.post("/api/buttons/run", { source: cmd.payload.source, now: cmd.payload.now.slice(0, 16), form: {} }));
    expect(rows(destination, copy.server).map(({ title }) => title)).toEqual(["after hook"]);
    received.length = 0;
    expect(await send([cmd])).toMatchObject([{ outcome: "refused", reason: "online_only" }]);
    expect(rows(destination)).toEqual([]);
    expect(received).toEqual([]);
  } finally {
    await copy.close();
  }
});

it("R6 includes property-change candidates in availability and checks the actual value at commit", async () => {
  const sourceTitle = ok(await admin.get(`/api/databases/${source}`)).database.properties.find((p: { type: string }) => p.type === "title").id;
  ok(
    await admin.post(`/api/databases/${source}/automations`, {
      trigger: { type: "property_changed", propertyId: sourceTitle, to: "Match" },
      steps: [
        { type: "webhook", url: hook },
        { type: "add_row", databaseId: destination },
      ],
    }),
  );
  ok(
    await admin.put(`/api/pages/${sourceRow}/content`, {
      content: blockDoc({
        form: { fields: [{ type: "text", id: "answer", label: "Answer" }] },
        steps: [{ type: "update_row", values: { [sourceTitle]: "{{form.Answer}}" } }],
      }),
    }),
  );
  const action = await press(sourceRow, undefined, "form.submit");
  expect((await revision(action.payload.source)).availability).toBe("online_only");
  expect(await send([{ ...action, payload: { ...action.payload, form: { answer: "Match" } } }])).toMatchObject([{ outcome: "refused", reason: "online_only" }]);
  expect(await send([{ ...action, id: uuid(), payload: { ...action.payload, form: { answer: "Other" } } }])).toMatchObject([{ outcome: "applied" }]);
  expect(rows(source).map(({ title }) => title)).toEqual(["Other"]);
  expect(received).toEqual([]);
});

it.each([
  ["valid press", -45_000, true],
  ["before the lower bound", -61_000, false],
  ["after the upper bound", 300_000, false],
] as const)("R7 bounds the instant for templates and formulas for %s", async (_label, offset, usesPress) => {
  const pageId = await buttonPage({
    label: "Dates",
    steps: [
      {
        type: "add_row",
        databaseId: destination,
        values: {
          [destTitle]: '{{today}} | {{= formatDate(today(), "YYYY-MM-DD")}} | {{now}} | {{= formatDate(now(), "YYYY-MM-DD HH:mm")}}',
        },
      },
    ],
  });
  const issued = Date.now() - 150_000;
  const pressed = new Date(issued + offset);
  const cmd = await press(pageId, pressed.toISOString());
  cmd.id = uuid(issued);
  const instant = usesPress ? pressed : new Date(issued);
  const moment = instant.toISOString().slice(0, 16);
  const serverMoment = localNow(instant);
  expect(await send([cmd])).toMatchObject([{ outcome: "applied", action: { now: moment } }]);
  expect(rows(destination).map(({ title }) => title)).toEqual([
    `${moment.slice(0, 10)} | ${serverMoment.slice(0, 10)} | ${moment} | ${serverMoment.replace("T", " ")}`,
  ]);
});

it("R8 a triggered automation's failing second step keeps its first step's write on both web and device", async () => {
  ok(
    await admin.post(`/api/databases/${destination}/automations`, {
      name: "Partial",
      trigger: { type: "row_added" },
      steps: [
        { type: "update_row", values: { [destTitle]: "first step ran" } },
        { type: "create_page", parentId: "does-not-exist", title: "x" },
      ],
    }),
  );
  const pageId = await buttonPage({ label: "Go", steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "pressed" } }] });
  const cmd = await press(pageId);
  const copy = await copyServer();
  try {
    ok(await copy.web.post("/api/buttons/run", { source: cmd.payload.source, now: cmd.payload.now.slice(0, 16), form: {} }));
    expect(await send([cmd])).toMatchObject([{ outcome: "applied" }]);
    expect(rows(destination).map((r) => r.title)).toEqual(["first step ran"]);
    expect(rows(destination)).toEqual(rows(destination, copy.server));
    expect(runs()).toEqual(runs(copy.server));
  } finally {
    await copy.close();
  }
});

it("refuses more text than a page takes from the web and from the device, whatever a step repeats", async () => {
  const form = { answer: "x".repeat(10_000) };
  const content = "{{form.Answer}}".repeat(201);
  for (const step of [
    { type: "add_row", databaseId: destination, values: {}, content },
    { type: "create_page", title: "Too long", content },
  ]) {
    const pageId = await buttonPage({ label: "Go", form: { fields: [{ type: "text", id: "answer", label: "Answer" }] }, steps: [step] });
    const cmd = await press(pageId, undefined, "form.submit");
    const web = await admin.post("/api/buttons/run", { source: cmd.payload.source, now: cmd.payload.now.slice(0, 16), form });
    expect(web.statusCode).toBe(400);
    const { message } = web.json();
    expect(message).toContain("2000000");
    expect(await send([{ ...cmd, payload: { ...cmd.payload, form } }])).toMatchObject([{ outcome: "refused", message }]);
  }
  expect(rows(destination)).toEqual([]);
});

it("R9 create_page under a parent the member can only view is refused with no effect", async () => {
  const parent = await admin.createPage(workspaceId, "View-only parent");
  ok(await admin.put(`/api/pages/${parent}/shares`, { userId: memberId, role: "viewer" }));
  const pageId = await buttonPage({ label: "Make", steps: [{ type: "create_page", parentId: parent, title: "Child" }] });
  const cmd = await press(pageId);
  const out = await send([cmd]);
  const children = app.db.$client.prepare("SELECT count(*) FROM pages WHERE parent_id = ?").pluck().get(parent);
  expect(out[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(children).toBe(0);
});

it("R10 and R11 read the button revision and refuse a write to a view-only database", async () => {
  ok(await admin.put(`/api/pages/${destination}/shares`, { userId: memberId, role: "viewer" }));
  const pageId = await buttonPage({ label: "Add", steps: [{ type: "add_row", databaseId: destination, values: { [destTitle]: "x" } }] });
  const cmd = await press(pageId);
  const web = await member.post("/api/buttons/run", { source: cmd.payload.source, now: cmd.payload.now.slice(0, 16), form: {} });
  expect(web.statusCode).toBe(404);
  expect(await send([cmd])).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
  expect(rows(destination)).toEqual([]);
});
