import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { tIn } from "../../src/reuse/i18n";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { mobileApiPrefix, ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { describeNotSent } from "../../src/sidebar/notSent";
import { moveFormField, splitOptions } from "../../src/forms/admin/draft";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { markReset, readCatalogState, readFrames } from "../../src/sync/catalog";
import { pendingSyncWork, readOutbox, uuid7 } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const ok = (response) => {
  expect(response.statusCode, response.body).toBeLessThan(300);
  return response.json();
};
const translate = (key, vars) => tIn("en", key, vars);
const fields = [
  { id: "email", label: " Email ", type: "text", required: true },
  { id: "option", label: "Choose", type: "select", required: true, options: ["blue", "green"] },
  { id: "agree", label: "Agreement", type: "checkbox", required: false },
];
const definition = { title: "Registration", fields };

async function fixture({ propertyRevisionDelay = 0 } = {}) {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const root = makeTestTempDir("nibloft-form-authoring-");
  cleanup.push(() => removeTestTempDir(root));
  let catalogue = { profiles: [], accounts: [] };
  const secrets = new Map();
  const posts = [];
  const requests = [];
  let dropReply = false;
  let propertyRevisionsStarted = 0;
  const forbiddenReplays = new Set();
  let now = Date.now();
  const connection = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalogue),
      saveCatalog: async (value) => {
        catalogue = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => secrets.get(key) ?? null,
      write: async (key, value) => {
        secrets.set(key, value);
      },
      remove: async (key) => {
        secrets.delete(key);
      },
    },
    transport: async (request) => {
      const url = new URL(request.url);
      requests.push(url);
      const propertyRevision = url.searchParams.get("kind") === "property";
      if (propertyRevision) propertyRevisionsStarted++;
      if (request.url.endsWith(mobileApiPrefix + "/commands") && JSON.parse(request.body).commands.some(({ id }) => forbiddenReplays.has(id))) {
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      const response = await local.transport(request);
      if (propertyRevisionDelay && propertyRevision) await delay(propertyRevisionDelay);
      if (request.url.endsWith(mobileApiPrefix + "/commands")) {
        posts.push({ ...JSON.parse(request.body), status: response.status, reply: JSON.parse(response.body) });
        if (dropReply) {
          dropReply = false;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "forms-test" }),
  });
  const profile = await connection.connectServer(instance.issuer);
  const replicas = [];
  cleanup.push(async () => {
    for (const account of replicas) await account.replica?.close();
  });
  connection.configureAccountRecovery(async (identity) => {
    const account = replicas.find((value) => value.identity.userId === identity.userId);
    if (!account) return;
    account.ending = true;
    account.engine.freeze();
  });
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, title: "Form sources" }));
  const db = "/api/databases/" + database.id;
  const selection = { databaseId: database.id };
  const button = {
    label: "Collect",
    color: "blue",
    steps: [{ type: "add_row", databaseId: database.id, values: { [database.properties[0].id]: "{{form.Email}}" }, open: false }],
    form: definition,
  };
  const { property: original } = ok(await browser.post(db + "/properties", { name: "Register", type: "button", config: { button } }));
  const { row } = ok(await browser.post(db + "/rows", { title: "Shared row" }));

  async function account(cookie = browser.cookie) {
    const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await connection.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
    const a = { identity, ending: false, replica: undefined };
    replicas.push(a);
    a.open = async () => {
      a.replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open({
        canonicalOrigin: identity.issuer,
        accountId: identity.userId,
        instanceId: identity.instanceId,
      });
      a.engine = SyncEngine.open(a.replica, {
        transport: connectionTransport(connection, identity),
        digest: async (value) => createHash("sha256").update(value).digest(),
        randomBytes,
        now: () => now,
        jitter: () => 0.5,
      });
      a.model = new DatabaseModel(a.replica, {
        accountId: identity.userId,
        sync: a.engine,
        transport: databaseTransport(connection, identity),
        canRead: () => !a.ending,
      });
    };
    await a.open();
    a.ready = async (target = selection) => {
      expect(await a.engine.sync()).toEqual({ phase: "idle" });
      await a.model.follow(target);
      return a.model.refresh(target);
    };
    a.read = () => a.model.readForms(selection);
    a.outbox = () => a.replica.readSnapshot((tx) => readOutbox(tx));
    a.describe = async (item) => {
      const frames = await a.replica.readSnapshot(readFrames);
      const pages = new Map(frames.filter((frame) => frame.type === "page").map((frame) => [frame.id, frame]));
      return describeNotSent(item, { pages, spaces: new Map(), siblings: new Map() }, translate);
    };
    a.post = async (command) => {
      const { watermark } = await a.replica.readSnapshot(readCatalogState);
      const pin = await connection.pinAccount(identity);
      return (
        await pin.request(mobileApiPrefix + "/commands", {
          method: "POST",
          body: { incarnation: watermark.incarnation, commands: [{ id: uuid7(randomBytes(16), Date.now()), base: {}, dependsOn: [], ...command }] },
        })
      ).data;
    };
    return a;
  }

  return {
    browser,
    db,
    selection,
    original,
    row,
    connection,
    account,
    posts,
    requests,
    propertyRevisionsStarted: () => propertyRevisionsStarted,
    offline: (value) => instance.setOffline(value),
    forbidReplay: (id) => forbiddenReplays.add(id),
    jumpClock: (milliseconds) => {
      now += milliseconds;
    },
    loseReply: () => {
      dropReply = true;
    },
    advanceClock: () => {
      now += 1_000;
    },
    member: () => inviteUser(instance.app, browser, { name: "Second", email: "second@example.com", password: "second-user-secret", locale: "en" }),
    server: async (id) => ok(await browser.get(db)).database.properties.find((property) => property.id === id),
    storeConfig: (config) => instance.app.db.$client.prepare("UPDATE database_properties SET config = ? WHERE id = ?").run(JSON.stringify(config), original.id),
    patch: async (patch) => ok(await browser.patch(db + "/properties/" + original.id, patch)),
  };
}

const create = (form = definition, id = randomUUID()) => ({ kind: "create", id, name: "New registration", form });
const edit = (property, form) => ({ kind: "update", id: property.id, form, expected: property });
const update = (f, property, form) => ({
  type: "property.update",
  payload: {
    id: property.id,
    databaseId: f.selection.databaseId,
    config: { ...property.config, button: { ...property.config.button, form } },
  },
});

it("round-trips required flags, choices and field order using the browser property service and preserves button settings", async () => {
  const f = await fixture();
  const a = await f.account();
  expect(await a.ready()).toBe("current");
  const [original] = (await a.read()).properties;
  expect(original).toEqual(f.original);
  const edited = { title: "Edited", fields: moveFormField(fields, 1, -1) };
  edited.fields[0] = { ...edited.fields[0], options: splitOptions(" red, white ,, black ") };
  await a.model.changeForm(f.selection, edit(original, edited));
  expect((await a.read()).properties[0].config.button.form).toMatchObject({
    fields: [
      { id: "option", required: true, options: ["red", "white", "black"] },
      { id: "email", required: true, label: "Email" },
      { id: "agree", required: false },
    ],
  });
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect(f.posts[0].commands[0]).toMatchObject({ type: "property.update", base: { property: expect.any(String) } });
  const { property: web } = ok(
    await f.browser.post(f.db + "/properties", {
      name: "Browser equivalent",
      type: "button",
      config: { button: { ...original.config.button, form: edited } },
    }),
  );
  expect((await f.server(original.id)).config).toEqual(web.config);
  expect((await a.read()).properties[0].config).toEqual(web.config);
  expect(await a.model.refresh(f.selection)).toBe("current");
  expect(await a.outbox()).toEqual([]);
  expect((await a.read()).properties[0].config).toEqual(web.config);
});

it("persists the latest queued create through reopening SQLite and covering receipts", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const draft = create();
  f.offline(true);
  await a.model.changeForm(f.selection, draft);
  const saved = (await a.read()).properties.find(({ id }) => id === draft.id);
  const next = { ...definition, title: "Before reopening" };
  await a.model.changeForm(f.selection, edit(saved, next));
  expect(await f.server(draft.id)).toBeUndefined();
  await a.replica.close();
  await a.open();
  expect((await a.read()).properties.find(({ id }) => id === draft.id).config.button.form.title).toBe(next.title);
  const queued = await a.outbox();
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({
    state: "queued",
    command: {
      type: "property.create",
      payload: {
        config: { button: { form: { title: next.title } } },
      },
    },
  });
  f.offline(false);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.server(draft.id)).config.button.form.title).toBe(next.title);
  expect(await a.model.refresh(f.selection)).toBe("current");
  expect(await a.outbox()).toEqual([]);
});

it.each([false, true])("queues another offline form edit after unpinned reconciliation and restart (lost reply=%s)", async (lost) => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  f.offline(true);
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "First offline edit" }));
  await a.replica.close();
  await a.open();
  f.offline(false);
  if (lost) f.loseReply();
  expect(await a.engine.sync()).toMatchObject({ phase: lost ? "retry" : "idle" });
  if (lost) f.forbidReplay(f.posts[0].commands[0].id);
  ok(await f.browser.post(f.db + "/properties", { name: "Unrelated", type: "formula", config: { expression: "1" } }));
  f.requests.length = 0;
  await a.model.refreshFollowed();
  expect(await a.outbox()).toEqual([]);
  expect(f.requests.filter((url) => url.searchParams.get("kind") === "property").map((url) => url.searchParams.get("id"))).toEqual([f.original.id]);
  f.requests.length = 0;
  await a.model.refreshFollowed();
  expect(f.requests).toEqual([]);
  f.offline(true);
  await a.replica.close();
  await a.open();
  const [saved] = (await a.read()).properties;
  expect(saved.config.button.form.title).toBe("First offline edit");
  await a.model.changeForm(f.selection, edit(saved, { ...definition, title: "Second offline edit" }));
  expect(await a.outbox()).toMatchObject([{ state: "queued", command: { type: "property.update", base: { property: expect.any(String) } } }]);
  f.offline(false);
  f.advanceClock();
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.server(f.original.id)).config.button.form.title).toBe("Second offline edit");
});

it.each(["cancel", "offline", "permanent"])("bounds revision recovery after %s at publication, even across a restart", async (failure) => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "Saved" }));
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const stop = a.replica.subscribe(({ changes }) => {
    if (failure === "cancel" && changes.some(({ table }) => table === "database_frames")) a.model.cancelRefresh(f.selection);
  });
  const fail = () => vi.spyOn(a.engine, "propertyRevisionReader").mockRejectedValue(new ConnectionError("offline"));
  const reader = failure === "cancel" ? vi.spyOn(a.engine, "propertyRevisionReader") : fail();
  await a.model.refreshFollowed();
  stop();
  expect(reader).toHaveBeenCalledTimes(failure === "cancel" ? 0 : 1);
  expect(await a.outbox()).toEqual([]);
  await a.replica.close();
  await a.open();
  f.requests.length = 0;
  const retry = failure === "permanent" ? fail() : vi.spyOn(a.engine, "propertyRevisionReader");
  await a.model.refreshFollowed();
  expect(retry).toHaveBeenCalledOnce();
  expect(f.requests.some(({ pathname }) => pathname.includes("/database/"))).toBe(false);
  f.requests.length = 0;
  await a.model.refreshFollowed();
  expect(retry).toHaveBeenCalledOnce();
  expect(f.requests).toEqual([]);
  f.offline(true);
  const [saved] = (await a.read()).properties;
  const second = a.model.changeForm(f.selection, edit(saved, { ...definition, title: "Next" }));
  if (failure === "permanent") await expect(second).rejects.toThrow("mobileForm.refresh");
  else {
    await second;
    expect(await a.outbox()).toMatchObject([{ state: "queued" }]);
  }
});

it("discards a matching property proof if grants are revoked during unpinned capture", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "Saved" }));
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const open = a.engine.propertyRevisionReader.bind(a.engine);
  const revoke = vi.fn(() => a.replica.write((tx) => markReset(tx, "grants_changed")));
  vi.spyOn(a.engine, "propertyRevisionReader").mockImplementation(async (...args) => {
    const read = await open(...args);
    return async (...target) => {
      const proof = await read(...target);
      await revoke();
      return proof;
    };
  });
  await a.model.refreshFollowed();
  expect(revoke).toHaveBeenCalledOnce();
  expect(await a.replica.read("SELECT state FROM database_selections")).toEqual([{ state: null }]);
  expect(await a.read()).toBeUndefined();
  f.requests.length = 0;
  await a.model.refreshFollowed();
  expect(f.requests).toEqual([]);
});

it("recovers a lost reply using projection coverage and preserves the dependent edit", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const draft = create();
  await a.model.changeForm(f.selection, draft);
  f.loseReply();
  expect(await a.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const wireId = f.posts[0].commands[0].id;
  f.forbidReplay(wireId);
  const saved = (await a.read()).properties.find(({ id }) => id === draft.id);
  await a.model.changeForm(f.selection, edit(saved, { ...definition, title: "After lost reply" }));
  expect(await a.model.refresh(f.selection)).toBe("current");
  expect(await a.outbox()).toMatchObject([{ state: "queued", command: { type: "property.update" } }]);
  expect(await a.replica.read("SELECT wire_id FROM sync_command_proofs WHERE id = ?", [wireId])).toEqual([{ wire_id: wireId }]);
  f.advanceClock();
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.server(draft.id)).config.button.form.title).toBe("After lost reply");
  expect(f.posts).toHaveLength(2);
});

it("retains a conflicting draft in Changes not sent across reopening the replica", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const planned = { ...definition, title: "Offline draft" };
  await a.model.changeForm(f.selection, edit(f.original, planned));
  await f.patch({ config: { button: { ...f.original.config.button, label: "Web button label", form: { ...definition, title: "Web update" } } } });
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.server(f.original.id)).config.button.form.title).toBe("Web update");
  expect((await a.read()).properties[0].config.button.form.title).toBe(f.original.config.button.form.title);
  expect(await a.replica.read(pendingSyncWork.query)).toHaveLength(1);
  await a.model.refresh(f.selection);
  await a.replica.close();
  await a.open();
  await a.engine.refreshSpaceCatalog(true);
  const held = await a.engine.readNotSent();
  expect(held).toMatchObject([{ reason: "conflicted", values: { property: { intent: { config: { button: { form: { title: planned.title } } } } } } }]);
  const described = await a.describe(held[0]);
  expect(described).toMatchObject({ title: "Form sources", canRetry: true });
  expect(JSON.parse(described.copyText)).toMatchObject({ title: planned.title, fields: [{ label: "Email" }, fields[1], fields[2]] });
  expect((await a.read()).properties[0].config.button.form.title).toBe("Web update");
  await a.model.replacePropertyFailure(held[0]);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.server(f.original.id)).config.button).toMatchObject({
    label: "Web button label",
    steps: f.original.config.button.steps,
    form: { title: "Offline draft" },
  });
  expect(await a.engine.readNotSent()).toEqual([]);
});

it("keeps a refused offline draft when the database locks before delivery", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "Keep me" }));
  const [{ command }] = await a.outbox();
  ok(await f.browser.patch("/api/pages/" + f.selection.databaseId, { locked: true }));
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect(f.posts).toHaveLength(0);
  const [held] = await a.engine.readNotSent();
  expect(held.reason).toBe("access_changed");
  expect(await a.describe(held)).toMatchObject({ message: translate("error.pageLocked"), intent: expect.stringContaining("Keep me") });
  const reply = await a.post({ ...update(f, f.original, { ...definition, title: "Keep me" }), base: command.base });
  expect(reply.outcomes).toMatchObject([{ outcome: "refused", reason: "locked" }]);
  expect(await a.read()).toBeUndefined();
  await expect(a.model.changeForm(f.selection, create())).rejects.toThrow("mobileForm.unavailable");
  expect((await f.server(f.original.id)).config).toEqual(f.original.config);
});

it("refuses an invalid draft locally with the browser wording and independently on both server routes", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const invalid = { ...definition, fields: [{ ...fields[0], label: "  " }] };
  const patch = update(f, f.original, invalid);
  const browser = await f.browser.patch(f.db + "/properties/" + f.original.id, { config: patch.payload.config });
  expect(browser.statusCode).toBe(400);
  await expect(a.model.changeForm(f.selection, edit(f.original, invalid))).rejects.toSatisfy((error) => error.messageFor(translate) === browser.json().message);
  expect(await a.outbox()).toEqual([]);
  await expect(a.post(patch)).rejects.toMatchObject({ details: { status: 400, serverCode: "invalid_input" } });
  expect((await f.server(f.original.id)).config).toEqual(f.original.config);
});

it("keeps a browser-valid definition that exceeds the device command budget out of the outbox", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const large = {
    title: "Large browser form",
    fields: Array.from({ length: 30 }, (_, index) => ({
      id: String(index),
      label: "Choice " + (index + 1),
      type: "select",
      required: false,
      options: Array.from({ length: 100 }, (_, option) => String(option).padStart(100, "x")),
    })),
  };
  await expect(a.model.changeForm(f.selection, edit(f.original, large))).rejects.toThrow("exceeds the server's request limit");
  expect(await a.outbox()).toEqual([]);
  const { property } = await f.patch({ config: { button: { ...f.original.config.button, form: large } } });
  expect(property.config.button.form).toEqual(large);
});

it.each(["viewer", "row-only"])("rejects local and direct command writes by a %s account", async (role) => {
  const f = await fixture();
  const user = await f.member();
  const page = role === "viewer" ? f.selection.databaseId : f.row.id;
  ok(await f.browser.put("/api/pages/" + page + "/shares", { userId: await user.id(), role: role === "viewer" ? "viewer" : "editor" }));
  const a = await f.account(user.cookie);
  const scope = role === "viewer" ? f.selection : { ...f.selection, rowId: f.row.id };
  expect(await a.ready(scope)).toBe("current");
  expect(await a.model.readForms(scope)).toBeUndefined();
  await expect(a.model.changeForm(scope, create())).rejects.toThrow("mobileForm.unavailable");
  const reply = await a.post(update(f, f.original, { ...definition, title: "Forbidden" }));
  expect(reply.outcomes).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
  expect((await f.server(f.original.id)).config).toEqual(f.original.config);
});

it("keeps cached forms and queued edits with the first account after sign-out", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const draft = create({ ...definition, title: "First account only" });
  await a.model.changeForm(f.selection, draft);
  const user = await f.member();
  ok(await f.browser.put("/api/pages/" + f.selection.databaseId + "/shares", { userId: await user.id(), role: "editor" }));
  await f.connection.signOut(a.identity);
  expect(await a.read()).toBeUndefined();
  const b = await f.account(user.cookie);
  expect(await b.ready()).toBe("current");
  expect((await b.read()).properties.map(({ id }) => id)).toEqual([f.original.id]);
  expect(await b.outbox()).toEqual([]);
  expect(await b.engine.readNotSent()).toEqual([]);
  expect(await f.server(draft.id)).toBeUndefined();
  expect((await a.outbox())[0].command.payload.config.button.form.title).toBe("First account only");
});

it.each([false, true])("a second form edit after a lost reply cannot overwrite the browser edit (restart=%s)", async (restart) => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const [base] = (await a.read()).properties;
  await a.model.changeForm(f.selection, edit(base, { ...definition, title: "iPad first" }));
  f.loseReply();
  expect(await a.engine.sync()).toMatchObject({ phase: "retry" });
  expect((await f.server(f.original.id)).config.button.form.title).toBe("iPad first");
  const browserForm = {
    ...definition,
    title: "Browser between",
    fields: [...definition.fields, { id: "web", label: "Web only", type: "text", required: false }],
  };
  await f.patch({ config: { button: { ...f.original.config.button, form: browserForm } } });
  if (restart) {
    await a.replica.close();
    await a.open();
  }
  const [projected] = (await a.read()).properties;
  expect(projected.config.button.form.title).toBe("iPad first");
  await a.model.changeForm(f.selection, edit(projected, { ...projected.config.button.form, title: "iPad second" }));
  f.advanceClock();
  await a.engine.sync();
  const server = (await f.server(f.original.id)).config.button.form;
  const held = await a.engine.readNotSent();
  expect(server.title).toBe("Browser between");
  expect(server.fields.map(({ id }) => id)).toContain("web");
  expect(held.map(({ reason }) => reason)).toContain("conflicted");
});

it("round-trips every browser field and step type without rewriting untouched settings", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const titleId = (await f.server(f.original.id)) && (await f.browser.get(f.db)).json().database.properties[0].id;
  const rich = {
    label: "Every option",
    color: "purple",
    steps: [
      { type: "add_row", databaseId: f.selection.databaseId, values: { [titleId]: "{{form.Name}}" }, content: "# {{today}}", open: true },
      { type: "update_row", values: { [titleId]: "{{now}}" } },
      { type: "create_page", parentId: null, templateId: null, title: "{{form.Name}}", content: "body", open: false },
      { type: "open", url: "https://example.com/{{form.Name}}" },
      { type: "webhook", url: "https://example.com/hook", body: '{"a":1}' },
    ],
    form: {
      title: "Everything",
      fields: [
        { id: "a1", label: "Name", type: "text", required: true },
        { id: "a2", label: "Long", type: "long_text", required: false },
        { id: "a3", label: "Count", type: "number", required: true },
        { id: "a4", label: "When", type: "date", required: false },
        { id: "a5", label: "Pick", type: "select", required: true, options: ["ä", "b c", "d"] },
        { id: "a6", label: "Ok", type: "checkbox", required: false },
        { id: "a7", label: "Who", type: "person", required: false },
      ],
    },
  };
  const { property } = ok(await f.browser.post(f.db + "/properties", { name: "Rich", type: "button", config: { button: rich } }));
  const before = await f.server(property.id);
  await a.model.refresh(f.selection);
  const local = (await a.read()).properties.find(({ id }) => id === property.id);
  expect(local.config).toEqual(before.config);
  await a.model.changeForm(f.selection, edit(local, { ...local.config.button.form, title: "Changed on iPad" }));
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const after = await f.server(property.id);
  const strip = (p) => JSON.stringify({ ...p, config: { ...p.config, button: { ...p.config.button, form: { ...p.config.button.form, title: "" } } } });
  expect(strip(after)).toBe(strip(before));
  expect(after.config.button.form.title).toBe("Changed on iPad");
});

it("names the database and button and summarizes a held form", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const { property: second } = ok(
    await f.browser.post(f.db + "/properties", {
      name: "Second button",
      type: "button",
      config: { button: { ...f.original.config.button, form: { title: "", fields } } },
    }),
  );
  await a.model.refresh(f.selection);
  const local = (await a.read()).properties.find(({ id }) => id === second.id);
  await a.model.changeForm(f.selection, edit(local, { title: "", fields: fields.slice(0, 2) }));
  ok(
    await f.browser.patch(f.db + "/properties/" + second.id, {
      config: { button: { ...f.original.config.button, form: { title: "", fields: fields.slice(1) } } },
    }),
  );
  await a.engine.sync();
  const [held] = await a.engine.readNotSent();
  const described = await a.describe(held);
  expect(described).toMatchObject({
    title: "Form sources",
    label: "Second button",
    intent: expect.stringContaining("Choose"),
    current: expect.stringContaining("Agreement"),
    copyLabel: "mobileForm.copy",
  });
  expect(described.current).not.toContain('"config"');
});

it("replaces the newest of two offline form edits after a conflict", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  f.offline(true);
  const [base] = (await a.read()).properties;
  await a.model.changeForm(f.selection, edit(base, { ...definition, title: "Offline one" }));
  const [first] = (await a.read()).properties;
  await a.model.changeForm(f.selection, edit(first, { ...definition, title: "Offline two (newest)" }));
  expect(await a.outbox()).toHaveLength(1);
  f.offline(false);
  await f.patch({ config: { button: { ...f.original.config.button, form: { ...definition, title: "Browser" } } } });
  await a.engine.sync();
  const held = await a.engine.readNotSent();
  expect(held).toHaveLength(1);
  const newest = held.find((h) => h.command.payload.config.button.form.title === "Offline two (newest)");
  expect(newest).toBeDefined();
  expect((await a.describe(newest)).canRetry).toBe(true);
  await a.model.replacePropertyFailure(newest);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.server(f.original.id)).config.button.form.title).toBe("Offline two (newest)");
});

it("Replace keeps a browser rename of the button", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "iPad" }));
  await f.patch({ name: "Renamed in browser", config: { button: { ...f.original.config.button, form: { ...definition, title: "Web" } } } });
  await a.engine.sync();
  expect(f.posts.at(-1).commands[0].payload).not.toHaveProperty("name");
  await a.model.refresh(f.selection);
  const [held] = await a.engine.readNotSent();
  await a.model.replacePropertyFailure(held);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const server = await f.server(f.original.id);
  expect(f.posts.at(-1).commands[0].payload).not.toHaveProperty("name");
  expect(server.name).toBe("Renamed in browser");
  expect(server.config.button.form.title).toBe("iPad");
});

it.each(process.env.NIBLOFT_FORM_MEASUREMENT_FILE ? [0, 90] : [5])(
  "measures when 60 property definitions become readable during a refresh (extra RTT %s ms)",
  async (simulatedLatency) => {
    const f = await fixture({ propertyRevisionDelay: simulatedLatency });
    for (let index = 1; index < 60; index++) {
      ok(await f.browser.post(f.db + "/properties", { name: "Formula " + index, type: "formula", config: { expression: "1" } }));
    }
    const a = await f.account();
    expect(await a.engine.sync()).toEqual({ phase: "idle" });
    await a.model.follow(f.selection);
    const start = performance.now();
    let firstStore;
    const unsubscribe = a.replica.subscribe(({ changes }) => {
      if (firstStore === undefined && changes.some(({ table }) => table === "database_frames")) {
        firstStore = { elapsed: performance.now() - start, revisionReads: f.propertyRevisionsStarted() };
      }
    });
    try {
      expect(await a.model.refresh(f.selection)).toBe("current");
      expect(firstStore?.revisionReads).toBe(0);
      const recorded = (await a.replica.read("SELECT json_extract(state, '$.propertyRevisions') AS revisions FROM database_selections"))[0];
      expect(Object.keys(JSON.parse(recorded.revisions))).toHaveLength(60);
      if (process.env.NIBLOFT_FORM_MEASUREMENT_FILE) {
        appendFileSync(
          process.env.NIBLOFT_FORM_MEASUREMENT_FILE,
          JSON.stringify({
            simulatedLatency,
            publishedMs: Math.round(firstStore.elapsed),
            revisionsReadyMs: Math.round(performance.now() - start),
          }) + "\n",
        );
      }
    } finally {
      unsubscribe();
    }
  },
);

it("keeps all four levels of opaque settings byte for byte on both Save and Replace", async () => {
  const f = await fixture();
  const a = await f.account();
  const config = {
    futureProperty: { layout: [1, { enabled: false }] },
    ...f.original.config,
    button: {
      ...f.original.config.button,
      futureButton: { blocks: ["x", "y"] },
      form: {
        ...f.original.config.button.form,
        description: { text: "future form description" },
        fields: f.original.config.button.form.fields.map((field) => ({
          ...field,
          condition: { field: "another", test: ["a", 9] },
        })),
      },
    },
  };
  f.storeConfig(config);
  await a.ready();
  const [base] = (await a.read()).properties;
  await a.model.changeForm(f.selection, edit(base, { ...definition, title: "Save" }));
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const withTitle = (original, title) => ({ ...original, button: { ...original.button, form: { ...original.button.form, title } } });
  expect(JSON.stringify(f.posts[0].commands[0].payload.config)).toBe(JSON.stringify(withTitle(config, "Save")));
  expect(JSON.stringify((await f.server(f.original.id)).config)).toBe(JSON.stringify(withTitle(config, "Save")));
  await a.model.refresh(f.selection);
  const [saved] = (await a.read()).properties;
  await a.model.changeForm(f.selection, edit(saved, { ...definition, title: "Replace" }));
  const newer = withTitle(config, "Web");
  newer.button.futureButton.blocks.push("newer");
  newer.button.form.fields[0].condition.test.push("newer");
  f.storeConfig(newer);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const [held] = await a.engine.readNotSent();
  await a.model.replacePropertyFailure(held);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect(JSON.stringify((await f.server(f.original.id)).config)).toBe(JSON.stringify(withTitle(newer, "Replace")));
});

it("refuses a form edit and Replace when the stored button has a step this version cannot parse", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "Keep draft" }));
  const config = {
    ...f.original.config,
    button: {
      ...f.original.config.button,
      steps: [...f.original.config.button.steps, { type: "future_step" }],
    },
  };
  f.storeConfig(config);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const [held] = await a.engine.readNotSent();
  const postCount = f.posts.length;
  await expect(a.model.replacePropertyFailure(held)).rejects.toThrow("mobileForm.newerButton");
  const [base] = (await a.read()).properties;
  await expect(a.model.changeForm(f.selection, edit(base, { ...definition, title: "Impossible" }))).rejects.toThrow("mobileForm.newerButton");
  expect((await a.outbox()).map(({ id, state }) => ({ id, state }))).toEqual([{ id: held.command.id, state: "not_sent" }]);
  expect(f.posts).toHaveLength(postCount);
  expect(JSON.stringify((await f.server(f.original.id)).config)).toBe(JSON.stringify(config));
});

it("does not allow a device command to introduce unknown property settings", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const proof = await a.model.schemaRevision(f.selection, f.original);
  const draft = update(f, f.original, { ...definition, title: "Future settings" });
  draft.payload.config.unknownExtension = "must not be stored";
  const { outcomes } = await a.post({ ...draft, base: { property: proof.target.fields.property.revision } });
  expect(outcomes[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect((await f.server(f.original.id)).config).toEqual(f.original.config);
});

it("checks the property proof again inside the form write transaction", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const enqueue = a.engine.enqueue.bind(a.engine);
  vi.spyOn(a.engine, "enqueue").mockImplementationOnce(async (...args) => {
    await a.replica.write(function* (tx) {
      yield* tx.run({ table: "database_selections" }, "UPDATE database_selections SET state = json_set(state, ?, 'different signed base')", [
        '$.propertyRevisions."' + f.original.id + '"',
      ]);
    });
    return enqueue(...args);
  });
  await expect(a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "Race" }))).rejects.toThrow("mobileForm.changed");
  expect(await a.outbox()).toEqual([]);
});

it("refuses an update without a base and skips an unchanged form", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, f.original.config.button.form));
  expect(await a.outbox()).toEqual([]);
  await a.replica.write(function* (tx) {
    yield* tx.run({ table: "database_selections" }, "UPDATE database_selections SET state = json_remove(state, '$.propertyRevisions')");
  });
  await expect(a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "No proof" }))).rejects.toThrow("mobileForm.refresh");
  expect(await a.outbox()).toEqual([]);
});

it.each(["session", "generation"])("requires an active %s on a property projection", async (field) => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_catalog" }, "DELETE FROM sync_catalog");
    yield* tx.run({ table: "database_selections" }, `UPDATE database_selections SET ${field} = NULL`);
  });
  expect(await a.read()).toBeUndefined();
  await expect(a.model.changeForm(f.selection, create())).rejects.toThrow("mobileForm.unavailable");
  expect(await a.outbox()).toEqual([]);
});

it("requires the database itself and refuses both read and enqueue on a restored replica", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  Object.defineProperty(a.replica, "restoredFromBackup", { configurable: true, value: true });
  expect(await a.read()).toBeUndefined();
  await expect(a.engine.enqueue({ ...update(f, f.original, definition), base: {}, dependsOn: [] })).rejects.toThrow("Refresh the account before editing.");
  Reflect.deleteProperty(a.replica, "restoredFromBackup");
  await a.replica.write(function* (tx) {
    yield* tx.run({ table: "database_frames" }, "UPDATE database_frames SET body = json_remove(body, '$.database') WHERE kind = 'schema'");
  });
  await expect(a.model.changeForm(f.selection, create())).rejects.toThrow("mobileForm.unavailable");
  expect(await a.outbox()).toEqual([]);
});

it("blocks a 129th column and refuses saving through a different property type", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await expect(
    a.model.saveProperty(
      f.selection,
      f.original.id,
      "formula",
      {
        name: f.original.name,
        type: "formula",
        config: { expression: "1" },
      },
      f.original,
    ),
  ).rejects.toThrow("The property changed.");
  const properties = Array.from({ length: 128 }, (_, index) => ({ id: "p" + index, type: "text", name: String(index), config: {}, position: index }));
  await a.replica.write(function* (tx) {
    yield* tx.run({ table: "database_frames" }, "UPDATE database_frames SET body = json_set(body, '$.properties', json(?)) WHERE kind = 'schema'", [
      JSON.stringify(properties),
    ]);
  });
  expect((await a.read()).canCreate).toBe(false);
  await expect(a.model.changeForm(f.selection, create())).rejects.toThrow("mobileForm.limit");
  expect(await a.outbox()).toEqual([]);
});

it("holds an edit when its applied prerequisite has no proof", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const initial = create();
  await a.model.changeForm(f.selection, initial);
  f.loseReply();
  expect(await a.engine.sync()).toMatchObject({ phase: "retry" });
  const [parent] = await a.outbox();
  const created = (await a.read()).properties.find(({ id }) => id === initial.id);
  await a.model.changeForm(f.selection, edit(created, { ...definition, title: "Dependent" }));
  await a.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied' WHERE id = ?", [parent.id]);
  });
  f.advanceClock();
  await a.engine.sync();
  const [held] = await a.engine.readNotSent();
  expect(held?.reason).toBe("dependency_failed");
  expect((await a.describe(held)).message).toBe(translate("mobileView.dependencyFailed"));
});

it("requires a fresh proof for Replace and stops new revision reads when frozen", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "Draft" }));
  await f.patch({ config: { button: { ...f.original.config.button, form: { ...definition, title: "Web update" } } } });
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const [held] = await a.engine.readNotSent();
  const proof = vi.spyOn(a.model, "schemaRevision").mockResolvedValueOnce(undefined);
  await expect(a.model.replacePropertyFailure(held)).rejects.toThrow("The property changed again.");
  expect((await a.engine.readNotSent())[0].command.id).toBe(held.command.id);
  proof.mockRestore();
  const read = await a.engine.propertyRevisionReader();
  a.engine.freeze();
  await expect(a.engine.propertyRevisionReader()).rejects.toThrow("Property revisions are unavailable.");
  await expect(read(f.selection.databaseId, f.original.id)).rejects.toMatchObject({ code: "cancelled" });
});

it("offers retry for a clock-skew form edit and sends it after the clock is corrected", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  const skew = 24 * 60 * 60 * 1_000;
  f.jumpClock(skew);
  const draft = create();
  await a.model.changeForm(f.selection, draft);
  expect((await a.read()).properties.some(({ id }) => id === draft.id)).toBe(true);
  await a.engine.sync();
  const [held] = await a.engine.readNotSent();
  expect(held?.reason).toBe("clock_skew");
  expect((await a.read()).properties.some(({ id }) => id === draft.id)).toBe(false);
  expect(await a.describe(held)).toMatchObject({ canRetry: true, message: translate("mobileAccount.checkClock") });
  f.jumpClock(-skew);
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect(await a.engine.readNotSent()).toEqual([]);
  expect((await f.server(draft.id)).config.button.form.title).toBe(definition.title);
});

it("finishes a cancelled foreground form acknowledgment once and still honors a tap during revision-only recovery", async () => {
  const f = await fixture();
  const a = await f.account();
  await a.ready();
  await a.model.changeForm(f.selection, edit(f.original, { ...definition, title: "First" }));
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const pane = new AbortController();
  const stop = a.replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "database_frames")) pane.abort();
  });
  await a.model.loadForViewing(f.selection, pane, () => true);
  stop();
  expect(pane.signal.aborted).toBe(true);
  expect(await a.outbox()).toEqual([]);
  await a.replica.close();
  await a.open();
  f.requests.length = 0;
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const open = a.engine.propertyRevisionReader.bind(a.engine);
  const reader = vi.spyOn(a.engine, "propertyRevisionReader").mockImplementationOnce(async (...args) => {
    started.resolve();
    await resume.promise;
    return open(...args);
  });
  const explicit = vi.spyOn(a.model, "refreshForViewing");
  const pass = a.model.refreshFollowed();
  await started.promise;
  const tap = a.model.loadForViewing(f.selection, new AbortController(), () => true);
  try {
    await vi.waitFor(() => expect(explicit).toHaveBeenCalledOnce());
  } finally {
    resume.resolve();
  }
  await pass;
  expect(await tap).toBe("current");
  expect(reader).toHaveBeenCalledOnce();
  expect(f.requests.filter(({ pathname }) => pathname.includes("/database/"))).toHaveLength(1);
  expect(f.requests.filter((url) => url.searchParams.get("kind") === "property").map((url) => url.searchParams.get("id"))).toEqual([f.original.id]);
  f.requests.length = 0;
  await a.model.refreshFollowed();
  expect(f.requests).toEqual([]);
  f.offline(true);
  const [saved] = (await a.read()).properties;
  await a.model.changeForm(f.selection, edit(saved, { ...definition, title: "Second" }));
  expect(await a.outbox()).toMatchObject([{ state: "queued", command: { base: { property: expect.any(String) } } }]);
}, 60_000);
