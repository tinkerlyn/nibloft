import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  MOBILE_CLIENT_ID,
  MOBILE_COMMAND_RETENTION_MS,
  mobileCommandBatchSchema,
  mobileCommandResultsSchema,
  mobileCommandRevisionSchema,
  type MobileCommand,
  type MobileCommandOutcome,
  type MobileCommandTarget,
  type MobileStructuredCommand,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { newToken } from "../src/auth/tokens.js";
import { openDb } from "../src/db/index.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

const PATH = "/api/mobile/v1/commands";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let token: TokenPair;
let workspaceId: string;
let incarnation: string;
let now: number;
let webhookServer: Server | undefined;

function uuidAt(time: number) {
  const clock = time.toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
}

function make<T extends MobileCommand["type"]>(
  type: T,
  payload: Extract<MobileCommand, { type: T }>["payload"],
  base: MobileCommand["base"] = {},
  dependsOn: string[] = [],
  id = uuidAt(now),
) {
  return { id, type, payload, base, dependsOn } as Extract<MobileCommand, { type: T }>;
}

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

const send = (commands: MobileCommand[], device = token, generation = incarnation) =>
  anon.post(PATH, { incarnation: generation, commands }, bearer(device.access_token));
const outcomes = async (commands: MobileCommand[], device = token) => mobileCommandResultsSchema.parse(ok(await send(commands, device))).outcomes;
const revise = async (id: string, device = token) =>
  mobileCommandRevisionSchema.parse(ok(await anon.request("GET", `${PATH}/revisions?id=${id}`, undefined, bearer(device.access_token))));
const count = (query: string, ...parameters: string[]) =>
  app.db.$client
    .prepare(query)
    .pluck()
    .get(...parameters);
const commandCount = () => count("SELECT count(*) FROM mobile_command_receipts");
const title = (id: string) => count("SELECT title FROM pages WHERE id = ?", id);
const createPage = (title: string, parentId: string | null = null) =>
  make("page.create", { id: randomUUID(), workspaceId, parentId, title, linkInParent: false });

async function data() {
  const database = ok(await admin.post("/api/databases", { workspaceId, title: "Test database" })).database.id as string;
  const property = async (name: string) => ok(await admin.post(`/api/databases/${database}/properties`, { name, type: "text" })).property.id as string;
  return { database, left: await property("Left"), right: await property("Right") };
}

function cells(target: MobileCommandTarget, databaseId: string, property: string, value: string, id?: string) {
  return make(
    "row.setCells",
    { id: target.id, databaseId, values: { [property]: value } },
    { [`p:${property}`]: target.fields[`p:${property}`]!.revision },
    [],
    id,
  );
}

function auditEffects() {
  app.db.$client.exec(`
    CREATE TEMP TABLE test_command_effects (id TEXT, type TEXT);
    CREATE TEMP TRIGGER test_effects AFTER INSERT ON mobile_command_effects
    BEGIN INSERT INTO test_command_effects VALUES (new.id, json_extract(new.effect, '$.type')); END;
  `);
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  workspaceId = await admin.personalWorkspace();
  token = await signInDevice(anon, admin);
  incarnation = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, bearer(token.access_token))).watermark.incarnation;
  now = Date.now();
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  if (webhookServer) {
    await new Promise<void>((resolve, reject) => webhookServer!.close((error) => (error ? reject(error) : resolve())));
    webhookServer = undefined;
  }
});

it("keeps the original row, journal, automation run, webhook and live notification after a dropped reply and token refresh", async () => {
  const { database, left } = await data();
  auditEffects();
  const hooks: { path: string | undefined; key: string | undefined }[] = [];
  webhookServer = createServer((req, res) => {
    hooks.push({ path: req.url, key: req.headers["idempotency-key"] as string | undefined });
    req.resume();
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => webhookServer!.listen(0, "127.0.0.1", resolve));
  const port = (webhookServer.address() as AddressInfo).port;
  ok(await admin.put("/api/admin/settings", { webhookPrivateNetworks: true, pageTypes: { whiteboard: true } }));
  for (const [path, trigger] of [
    ["create", { type: "row_added" }],
    ["edit", { type: "property_changed", propertyId: left }],
  ] as const) {
    ok(
      await admin.post(`/api/databases/${database}/automations`, {
        trigger,
        steps: [{ type: "webhook", url: `http://127.0.0.1:${port}/${path}` }],
      }),
    );
  }
  app.liveEvents.flush();
  const write = vi.fn(() => true);
  const stream = app.liveEvents.connect(await admin.id(), { write, end: vi.fn() } as unknown as ServerResponse);
  const create = make("row.create", { id: randomUUID(), databaseId: database, pageType: "whiteboard", title: "Offline", values: { [left]: "initial" } });
  // Make this row a catalog destination so the catalog includes its frame. The sync_changes journal is independent.
  app.db.$client.prepare("UPDATE users SET capture_target = ? WHERE id = ?").run(JSON.stringify({ pageId: create.payload.id }), await admin.id());
  app.liveEvents.flush();
  write.mockClear();
  const first = await outcomes([create]); // Simulate transport losing this successful response.
  app.liveEvents.flush();
  const refresh = ok(
    await anon.post("/api/oauth/token", {
      grant_type: "refresh_token",
      client_id: MOBILE_CLIENT_ID,
      refresh_token: token.refresh_token,
      refresh_request_id: newToken(),
    }),
  ) as TokenPair;
  expect(await outcomes([create], refresh)).toEqual(first);
  app.liveEvents.flush();
  expect(write.mock.calls).toEqual([[`data: ${JSON.stringify({ type: "page", pageId: database })}\n\n`]]);
  stream.disconnect();
  expect(count("SELECT count(*) FROM pages WHERE id = ?", create.payload.id)).toBe(1);
  expect(count("SELECT count(*) FROM mobile_catalog_changes WHERE entity_id = ?", create.payload.id)).toBe(1);
  expect(count("SELECT count(*) FROM sync_changes WHERE entity = 'page' AND entity_id = ?", create.payload.id)).toBe(1);
  expect(count("SELECT count(*) FROM test_command_effects WHERE type = 'row_created'")).toBe(1);
  expect(count("SELECT count(*) FROM automation_runs WHERE row_id = ?", create.payload.id)).toBe(1);
  expect(hooks).toEqual([{ path: "/create", key: expect.stringMatching(/^mobile-command:/) }]);

  const edit = cells(await revise(create.payload.id, refresh), database, left, "changed");
  const edited = await outcomes([edit], refresh);
  expect(edited[0]).toMatchObject({ outcome: "applied" });
  expect(await outcomes([edit], refresh)).toEqual(edited);
  expect(count("SELECT count(*) FROM test_command_effects WHERE type = 'row_edited'")).toBe(1);
  expect(count("SELECT count(*) FROM automation_runs WHERE row_id = ?", create.payload.id)).toBe(2);
  expect(hooks).toEqual([
    { path: "/create", key: expect.stringMatching(/^mobile-command:/) },
    { path: "/edit", key: expect.stringMatching(/^mobile-command:/) },
  ]);
  expect(hooks[0]!.key).not.toBe(hooks[1]!.key);
});

it("accepts only one transaction for simultaneous first delivery on two SQLite connections", async () => {
  const { database, left } = await data();
  const watched = ok(
    await admin.post(`/api/databases/${database}/automations`, {
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [left]: "Ran once" } }],
    }),
  ).automation.id as string;
  const dir = mkdtempSync(join(tmpdir(), "nibloft-command-writers-"));
  const file = join(dir, "race.db");
  const gate = new SharedArrayBuffer(4);
  const create = make("row.create", { id: randomUUID(), databaseId: database, values: {} });
  const batch = mobileCommandBatchSchema.parse({ incarnation, commands: [create] });
  await app.db.$client.backup(file);
  const workers: Worker[] = [];
  const ready: Promise<unknown>[] = [];
  const replies: Promise<{ applied: boolean; result: { outcomes: MobileCommandOutcome[] } }>[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const worker = new Worker(new URL("./mobile-commands-worker.ts", import.meta.url), {
        execArgv: ["--import", "tsx"],
        workerData: { file, gate, batch, secret: app.config.appSecret, access: token.access_token },
      });
      workers.push(worker);
      ready.push(
        new Promise((resolve, reject) => {
          worker.once("error", reject);
          worker.once("message", resolve);
        }),
      );
      replies.push(
        new Promise((resolve, reject) => {
          worker.on("message", (message) => {
            if (message !== "ready") resolve(message);
          });
          worker.once("error", reject);
        }),
      );
    }
    const results = Promise.all(replies);
    void results.catch(() => {});
    expect(await Promise.all(ready)).toEqual(["ready", "ready"]);
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0);
    const [a, b] = await results;
    expect([a!.applied, b!.applied].sort()).toEqual([false, true]);
    expect(a!.result).toEqual(b!.result);
    const inspect = openDb(file);
    const restarted = await buildApp({ db: inspect, config: { ...app.config, dataDir: dir } });
    try {
      expect(inspect.$client.prepare("SELECT count(*) FROM pages WHERE id = ?").pluck().get(create.payload.id)).toBe(1);
      expect(inspect.$client.prepare("SELECT count(*) FROM sync_changes WHERE entity_id = ?").pluck().get(create.payload.id)).toBe(1);
      expect(inspect.$client.prepare("SELECT count(*) FROM mobile_command_receipts").pluck().get()).toBe(1);
      expect(inspect.$client.prepare("SELECT count(*) FROM mobile_command_effects WHERE json_extract(effect, '$.type') = 'row_created'").pluck().get()).toBe(1);
      const write = vi.fn(() => true);
      const stream = restarted.liveEvents.connect(await admin.id(), { write, end: vi.fn() } as unknown as ServerResponse);
      const client = new Client(restarted);
      const replay = () => client.post(PATH, batch, bearer(token.access_token));
      const [replayA, replayB] = await Promise.all([replay(), replay()]);
      expect(ok(replayA)).toEqual(a!.result);
      expect(ok(replayB)).toEqual(a!.result);
      await vi.waitFor(() => {
        const runs = inspect.$client.prepare("SELECT error FROM automation_runs WHERE automation_id = ?").pluck().all(watched);
        expect(runs).toEqual([null]);
      });
      restarted.liveEvents.flush();
      expect(write.mock.calls).toEqual([[`data: ${JSON.stringify({ type: "page", pageId: database })}\n\n`]]);
      stream.disconnect();
    } finally {
      await restarted.close();
      inspect.$client.close();
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    removeTestTempDirSync(dir);
  }
}, 30_000);

it("uses canonical JSON for identity and refuses a changed payload under the same ID", async () => {
  const create = createPage("Original");
  const [first] = await outcomes([create]);
  const { id, title, ...rest } = create.payload;
  expect(await outcomes([{ ...create, payload: { title, ...rest, id } }])).toEqual([first]);
  expect(await outcomes([{ ...create, payload: { ...create.payload, title: "Changed" } }])).toMatchObject([{ outcome: "refused", reason: "id_reused" }]);
  expect(titleOf(create)).toBe("Original");
  expect(commandCount()).toBe(1);
});

const titleOf = ({ payload }: { payload: { id: string } }) => title(payload.id);

it("merges disjoint cells and reports the winning same-cell value using the field clock rule", async () => {
  const { database, left, right } = await data();
  const row = ok(await admin.post(`/api/databases/${database}/rows`, { title: "Shared" })).row.id as string;
  const other = await signInDevice(anon, admin);
  const a = await revise(row);
  const b = await revise(row, other);
  const older = uuidAt(now - 1000);
  const newer = uuidAt(now + 100);
  const leftEdit = cells(a, database, left, "A", newer);
  const rightEdit = cells(b, database, right, "B", older);
  expect(await outcomes([leftEdit])).toMatchObject([{ outcome: "applied" }]);
  expect(await outcomes([rightEdit], other)).toMatchObject([{ outcome: "applied" }]);

  for (const id of [older, newer]) {
    const lost = cells(b, database, left, "Losing value", uuidAt(parseInt(id.slice(0, 8) + id.slice(9, 13), 16)));
    const [first] = await outcomes([lost], other);
    expect(first).toMatchObject({ outcome: "conflicted", current: { id: row, fields: { [`p:${left}`]: { value: "A" } } } });
    expect(await outcomes([lost], other)).toEqual([first]);
  }

  expect(await outcomes([cells(b, database, left, "Latest", uuidAt(now + 200))], other)).toMatchObject([{ outcome: "applied" }]);
  const updated = ok(await admin.get(`/api/databases/${database}/rows/${row}`)).row;
  expect(updated.values).toMatchObject({ [left]: "Latest", [right]: "B" });
  const simultaneousTitle = createPage("Before");
  await outcomes([simultaneousTitle]);
  const currentA = await revise(simultaneousTitle.payload.id);
  const currentB = await revise(simultaneousTitle.payload.id, other);
  const rename = (target: MobileCommandTarget, title: string) =>
    make("page.rename", { id: target.id, title }, { title: target.fields.title!.revision }, [], uuidAt(now + 300));
  expect(await outcomes([rename(currentA, "Winner")])).toMatchObject([{ outcome: "applied" }]);
  expect(await outcomes([rename(currentB, "Loser")], other)).toMatchObject([{ outcome: "conflicted", current: { fields: { title: { value: "Winner" } } } }]);
});

it("applies child before parent input in dependency order, including a revision from a dependency", async () => {
  const parent = createPage("Parent");
  const child = createPage("Child", parent.payload.id);
  child.dependsOn = [parent.id];
  const rename = make("page.rename", { id: child.payload.id, title: "Renamed" }, { title: { commandId: child.id } }, [child.id]);
  expect(await outcomes([rename, child, parent])).toMatchObject([
    { id: rename.id, outcome: "applied" },
    { id: child.id, outcome: "applied" },
    { id: parent.id, outcome: "applied" },
  ]);
  expect(titleOf(child)).toBe("Renamed");
  expect(count("SELECT parent_id FROM pages WHERE id = ?", child.payload.id)).toBe(parent.payload.id);

  const other = ok(await admin.post("/api/workspaces", { name: "Other space" })).workspace.id;
  const base = await revise(parent.payload.id);
  const move = make("page.move", { id: parent.payload.id, workspaceId: other, parentId: null, index: 0 }, { location: base.fields.location!.revision });
  const [moved] = await outcomes([move]);
  expect(moved).toMatchObject({ outcome: "applied", target: { fields: { location: { value: { workspaceId: other, parentId: null, position: 0 } } } } });
  expect(count("SELECT workspace_id FROM pages WHERE id = ?", child.payload.id)).toBe(other);
});

it("blocks a failed, missing or cyclic dependency and resumes when the missing command arrives", async () => {
  const parent = createPage("Arrived later");
  const child = createPage("Blocked", parent.payload.id);
  child.dependsOn = [parent.id];
  const first = [{ id: child.id, outcome: "blocked", reason: "dependency_missing", dependencyId: parent.id }];
  expect(await outcomes([child])).toEqual(first);
  expect(await outcomes([child])).toEqual(first);
  expect(await outcomes([{ ...child, payload: { ...child.payload, title: "Changed while blocked" } }])).toMatchObject([
    { outcome: "refused", reason: "id_reused" },
  ]);
  expect(await outcomes([parent])).toMatchObject([{ outcome: "applied" }]);
  expect(await outcomes([child])).toMatchObject([{ outcome: "applied" }]);

  const bad = createPage("Refused");
  bad.payload.workspaceId = randomUUID();
  const blocked = createPage("Dependent");
  blocked.dependsOn = [bad.id];
  expect(await outcomes([blocked, bad])).toMatchObject([
    { outcome: "blocked", reason: "dependency_failed", dependencyId: bad.id },
    { outcome: "refused", reason: "no_permission" },
  ]);
  const x = createPage("Cycle A");
  const y = createPage("Cycle B");
  x.dependsOn = [y.id];
  y.dependsOn = [x.id];
  expect(await outcomes([x, y])).toMatchObject([
    { outcome: "blocked", reason: "dependency_cycle", dependencyId: y.id },
    { outcome: "blocked", reason: "dependency_cycle", dependencyId: x.id },
  ]);
  for (const command of [blocked, x, y]) expect(titleOf(command)).toBeUndefined();
});

it.each(["revoked grant", "trashed", "deleted", "locked", "left space", "guests disabled"] as const)(
  "checks a live %s transition before replay",
  async (change) => {
    let source = workspaceId;
    if (change === "left space") source = ok(await admin.post("/api/workspaces", { name: "Leaving" })).workspace.id;
    const id = await admin.createPage(source, "Before");
    let device = token;
    let member: Client | undefined;
    if (change === "revoked grant" || change === "left space") {
      member = await inviteUser(app, admin, { email: "member@example.test", password: "pass-for-member", name: "Member" });
      const userId = await member.id();
      if (change === "revoked grant") ok(await admin.put(`/api/pages/${id}/shares`, { userId, role: "editor" }));
      else app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')").run(source, userId);
      device = await signInDevice(anon, member);
    } else if (change === "guests disabled") {
      const invited = ok(await admin.post(`/api/pages/${id}/guests`, { email: "guest@example.test", role: "editor" }));
      const guest = new Client(app);
      ok(
        await guest.post(`/api/invitations/${invited.url.split("/invite/")[1]}/accept`, {
          email: "guest@example.test",
          name: "Guest",
          password: "long-guest-password",
        }),
      );
      device = await signInDevice(anon, guest);
    }
    const base = await revise(id, device);
    const rename = make("page.rename", { id, title: "After" }, { title: base.fields.title!.revision });
    switch (change) {
      case "revoked grant":
        ok(await admin.delete(`/api/pages/${id}/shares/${await member!.id()}`));
        break;
      case "trashed":
      case "deleted":
        ok(await admin.delete(`/api/pages/${id}`));
        if (change === "deleted") ok(await admin.delete(`/api/pages/${id}/permanent`));
        break;
      case "locked":
        ok(await admin.patch(`/api/pages/${id}`, { locked: true }));
        break;
      case "left space":
        ok(await member!.delete(`/api/workspaces/${source}/members/${await member!.id()}`));
        break;
      case "guests disabled":
        ok(await admin.put("/api/admin/settings", { allowGuests: false }));
        break;
    }
    const journal = count("SELECT count(*) FROM mobile_catalog_changes");
    if (change === "guests disabled") {
      expect(ok(await send([rename], device), 401)).toMatchObject({ error: "session_revoked" });
      expect(commandCount()).toBe(0);
    } else {
      const reason = {
        "revoked grant": "no_permission",
        trashed: "target_trashed",
        deleted: "target_deleted",
        locked: "locked",
        "left space": "no_permission",
      }[change];
      expect(await outcomes([rename], device)).toMatchObject([{ outcome: "refused", reason }]);
      expect(commandCount()).toBe(1);
    }
    expect(title(id)).toBe(change === "deleted" ? undefined : "Before");
    expect(count("SELECT count(*) FROM mobile_catalog_changes")).toBe(journal);
    expect(count("SELECT count(*) FROM mobile_command_effects")).toBe(0);
  },
);

it("rejects a previous restore generation before writes or receipt lookup", async () => {
  const created = createPage("Saved before restore");
  const pending = createPage("Queued before restore");
  await outcomes([created]);
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(randomBytes(16).toString("hex"));
  expect(ok(await send([created, pending]), 409)).toMatchObject({ error: "commands_reset", reason: "incarnation_changed" });
  expect(commandCount()).toBe(1);
  expect(titleOf(pending)).toBeUndefined();
});

it("purges expired receipts and refuses their UUIDs even if the clock rolls back", async () => {
  const create = createPage("Original");
  await outcomes([create]);
  const after = now + MOBILE_COMMAND_RETENTION_MS + 1;
  createCommandStore(app.db, app.config.appSecret).expire(after);
  expect(commandCount()).toBe(0);
  // Remove the page to ensure a collision check cannot account for replay safety.
  app.db.$client.prepare("DELETE FROM pages WHERE id = ?").run(create.payload.id);
  expect(await outcomes([create])).toMatchObject([{ outcome: "refused", reason: "expired" }]);
  expect(commandCount()).toBe(0);
  expect(titleOf(create)).toBeUndefined();
});

it("rolls back the row, journals and queued effects when inserting the receipt aborts", async () => {
  const { database } = await data();
  auditEffects();
  const create = make("row.create", { id: randomUUID(), databaseId: database, title: "Do not commit", values: {} });
  app.db.$client.exec(`
    CREATE TEMP TRIGGER test_receipt_abort BEFORE INSERT ON mobile_command_receipts
    BEGIN SELECT RAISE(ABORT, 'crash before receipt'); END;
  `);
  expect(ok(await send([create]), 500)).toMatchObject({ error: "internal" });
  expect(titleOf(create)).toBeUndefined();
  expect(count("SELECT count(*) FROM sync_changes WHERE entity_id = ?", create.payload.id)).toBe(0);
  expect(count("SELECT count(*) FROM test_command_effects")).toBe(0);
  expect(commandCount()).toBe(0);
  app.db.$client.exec("DROP TRIGGER test_receipt_abort");
  expect(await outcomes([create])).toMatchObject([{ outcome: "applied" }]);
});

function seededRandom(seed: number) {
  let state = seed >>> 0;
  return (max: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * max);
  };
}

const seedOverride = process.env.NIBLOFT_COMMAND_SEED;
const replaySeeds = seedOverride === undefined ? Array.from({ length: 50 }, (_, index) => index + 1) : [Number(seedOverride)];
if (replaySeeds.some((seed) => !Number.isSafeInteger(seed) || seed < 0)) throw new Error("NIBLOFT_COMMAND_SEED must be a nonnegative integer.");

it.each(replaySeeds)("matches a two-device replay model (seed %i)", async (seed) => {
  const rand = seededRandom(seed);
  const devices = [token, await signInDevice(anon, admin)];
  const { database, left, right } = await data();
  const sharedRow = ok(await admin.post(`/api/databases/${database}/rows`, { title: "Shared" })).row.id as string;
  // Both edits use the same observed value and timestamp. Arrival order decides the tie.
  const competingAt = Date.now() + 30_000;
  const expiredAt = now - MOBILE_COMMAND_RETENTION_MS - 1000;
  const modelPages = new Map<string, { title: string; parentId: string | null; props: Record<string, string> }>([
    [sharedRow, { title: "Shared", parentId: database, props: {} }],
  ]);
  const commandsByDevice = await Promise.all(
    devices.map(async (device, index) => {
      const parent = createPage(`Parent ${index}`);
      const child = createPage(`Child ${index}`, parent.payload.id);
      child.dependsOn = [parent.id];
      const move = make("page.move", { id: child.payload.id, parentId: null, index: rand(3) }, { location: { commandId: child.id } }, [child.id]);
      const rename = make("page.rename", { id: parent.payload.id, title: `Rename ${rand(1000)}` }, { title: { commandId: parent.id } }, [parent.id]);
      const createRow = make("row.create", { id: randomUUID(), databaseId: database, title: `Row ${index}`, values: {} });
      const set = make(
        "row.setCells",
        {
          id: createRow.payload.id,
          databaseId: database,
          values: { [right]: `Value ${rand(1000)}` },
        },
        { [`p:${right}`]: { commandId: createRow.id } },
        [createRow.id],
      );
      const refuse = createPage("No workspace");
      refuse.payload.workspaceId = randomUUID();
      const blocked = createPage("Blocked after refusal");
      blocked.dependsOn = [refuse.id];
      const expired = { ...createPage("Expired"), id: uuidAt(expiredAt) };
      const competing = cells(await revise(sharedRow, device), database, left, `Device ${index}`, uuidAt(competingAt));
      return [parent, child, move, rename, createRow, set, refuse, blocked, expired, competing] as MobileStructuredCommand[];
    }),
  );

  type ModelOutcome = { outcome: MobileCommandOutcome["outcome"]; reason?: string; dependencyId?: string };
  const expectedReceipts = new Map<string, ModelOutcome>();
  const firstStored = new Map<string, MobileCommandOutcome>();
  const retained = new Set<string>();
  const blockedMissing = (dependencyId: string): ModelOutcome => ({ outcome: "blocked", reason: "dependency_missing", dependencyId });

  async function deliver(batch: MobileCommand[], device: number, dropped: boolean) {
    const byId = new Map(batch.map((entry) => [entry.id, entry]));
    function apply(entry: MobileCommand): ModelOutcome {
      const previous = expectedReceipts.get(entry.id);
      if (previous) return previous;
      const decision = evaluate(entry);
      if (decision.reason !== "expired") retained.add(entry.id);
      if (decision.outcome !== "blocked") expectedReceipts.set(entry.id, decision);
      return decision;
    }

    function evaluate(entry: MobileCommand): ModelOutcome {
      for (const id of entry.dependsOn) {
        const dependency = byId.get(id);
        const prior = expectedReceipts.get(id) ?? (dependency ? apply(dependency) : undefined);
        if (!prior || prior.outcome === "blocked") return blockedMissing(id);
        if (prior.outcome !== "applied") return { outcome: "blocked", reason: "dependency_failed", dependencyId: id };
      }
      switch (entry.type) {
        case "page.create":
          if (entry.payload.title === "Expired") return { outcome: "refused", reason: "expired" };
          if (entry.payload.workspaceId !== workspaceId) return { outcome: "refused", reason: "no_permission" };
          modelPages.set(entry.payload.id, { title: entry.payload.title, parentId: entry.payload.parentId, props: {} });
          break;
        case "page.rename":
          modelPages.get(entry.payload.id)!.title = entry.payload.title;
          break;
        case "page.move":
          modelPages.get(entry.payload.id)!.parentId = entry.payload.parentId;
          break;
        case "row.create":
          modelPages.set(entry.payload.id, { title: entry.payload.title ?? "", parentId: entry.payload.databaseId, props: {} });
          break;
        case "row.setCells": {
          const row = modelPages.get(entry.payload.id)!;
          if (entry.payload.id === sharedRow && left in row.props) return { outcome: "conflicted" };
          Object.assign(row.props, entry.payload.values);
          break;
        }
      }
      return { outcome: "applied" };
    }

    const expected = batch.map(apply);
    const got = await outcomes(batch, devices[device]!);
    for (const [index, response] of got.entries()) {
      expect(response, `seed ${seed}, command ${batch[index]!.type}`).toMatchObject(expected[index]!);
      const first = firstStored.get(response.id);
      if (first) expect(response).toEqual(first);
      if (response.outcome === "applied" || response.outcome === "conflicted" || (response.outcome === "refused" && response.reason !== "expired")) {
        const stored = JSON.parse(count("SELECT outcome FROM mobile_command_receipts WHERE command_id = ?", response.id) as string);
        if (!first) firstStored.set(response.id, dropped ? stored : response);
        expect(stored).toEqual(firstStored.get(response.id));
      }
    }
  }

  for (let iteration = 0; iteration < 16; iteration++) {
    const device = rand(2);
    const queue = commandsByDevice[device]!;
    await deliver(
      Array.from({ length: 1 + rand(4) }, () => queue[rand(queue.length)]!),
      device,
      rand(3) === 0,
    );
  }

  // Eventually deliver every queue in a second order, then retry from scratch.
  for (const [device, queue] of commandsByDevice.entries()) {
    await deliver([...queue].reverse(), device, false);
    await deliver(queue, device, false);
  }
  expect(commandCount()).toBe(retained.size);
  expect([...expectedReceipts.values()].filter((entry) => entry.outcome === "conflicted")).toHaveLength(1);
  for (const entry of commandsByDevice.flat()) {
    if (!modelPages.has(entry.payload.id)) expect(titleOf(entry)).toBeUndefined();
  }
  for (const [id, expected] of modelPages) {
    const row = app.db.$client.prepare("SELECT title, parent_id AS parentId, props FROM pages WHERE id = ?").get(id) as {
      title: string;
      parentId: string | null;
      props: string | null;
    };
    expect({ ...row, props: JSON.parse(row.props ?? "{}") }, `seed ${seed}, page ${id}`).toEqual(expected);
  }
});
