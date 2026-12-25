import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { fixture as downloads, hash } from "../downloads/fixtures";
import { cells, fixture, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const starter = (workspaceId) => ({ workspaceId, id: randomUUID(), locale: "it", templateId: "builtin:meeting" });
const active = () => true;
const submissions = (f) => f.calls.map(({ request }) => request.commands.map(({ id }) => id));

async function mixedQueue() {
  const { f, engine, replica, credentials, db, route, model, selection, row, kinds } = await cells(cleanup);
  const number = kinds.number[0].id;
  const text = ok(await f.browser.post(db + "/properties", { type: "text", name: "Notes" })).property.id;
  const workspaceId = ok(await f.browser.post("/api/workspaces", { name: "Shared" })).workspace.id;
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(selection)).toBe("current");
  const gallery = (await engine.readSidebarSnapshot()).gallery;
  const card = starter(workspaceId);
  const edit = (values) => model.setCells(selection, row.id, values);
  const browser = async (values) => ok(await f.browser.patch(route, { values }));
  const read = async () => ok(await f.browser.get(route)).row.values;
  f.instance.setOffline(true);
  f.skew(30_000);
  return { f, engine, replica, credentials, gallery, card, edit, browser, read, number, text };
}

it("recovers a frozen partial cell receipt across a downgrade while the isolated gallery POST progresses", async () => {
  const { f, engine, replica, credentials, gallery, card, edit, browser, read, number, text } = await mixedQueue();
  const first = await edit({ [number]: 7, [text]: "first" });
  const create = await engine.queueGallery(card, gallery, active);
  const dependent = await edit({ [number]: 8, [text]: "second" });
  f.instance.setOffline(false);
  await browser({ [number]: 7 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const original = f.calls[0];
  expect(original.request.commands).toMatchObject([{ id: first, payload: { exactBases: true, values: { [text]: "first" } } }]);
  expect(original.request.commands[0].payload.values).toEqual({ [text]: "first" });
  const frozen = () => replica.read("SELECT wire_command, base_values, effect FROM sync_outbox WHERE id = ?", [first]);
  const saved = await frozen();
  await browser({ [number]: 9 });
  f.advertiseExactBases(false);
  f.skew(60_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(submissions(f)).toEqual([[first], [first], [create]]);
  expect(f.calls[1].response).toMatchObject({ error: "invalid_input" });
  expect(await frozen()).toEqual(saved);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: first }, reason: "exact_cell_bases_unavailable" }]);
  expect((await engine.readSidebarSnapshot()).gallery.status.openId).toBe(card.id);
  await expect(engine.queueGallery(starter(card.workspaceId), gallery, active)).rejects.toThrow();
  await expect(engine.resubmitNotSent(first)).rejects.toMatchObject({ code: "update_server" });
  await replica.close();

  f.advertiseExactBases(true);
  const reopened = await f.open(credentials);
  await reopened.engine.refreshSpaceCatalog(true);
  expect(await reopened.engine.resubmitNotSent(first)).toBe(first);
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1)).toEqual(original);
  expect(submissions(f)).toEqual([[first], [first], [create], [first]]);
  expect(await reopened.engine.readNotSent()).toMatchObject([{ command: { id: dependent }, reason: "conflicted" }]);
  expect(await read()).toMatchObject({ [number]: 9, [text]: "first" });
}, 60_000);

it("isolates a gallery rollback from a browser race and waits for its receipt before dispatching a dependent", async () => {
  const { f, engine, gallery, card, edit, browser, read, number, text } = await mixedQueue();
  const create = await engine.queueGallery(card, gallery, active);
  const values = { [number]: 7, [text]: "mine" };
  const cell = await edit(values);
  const page = (dependsOn) =>
    engine.enqueue({
      type: "page.create",
      payload: { id: randomUUID(), workspaceId: card.workspaceId, title: "Notes", parentId: null, linkInParent: false },
      base: {},
      dependsOn,
    });
  const dependent = await page([create]);
  const independent = await page([]);
  const db = f.instance.app.db.$client;
  db.exec(`CREATE TEMP TRIGGER fail_gallery AFTER INSERT ON mobile_command_receipts
    WHEN NEW.command_id = '${create}' BEGIN SELECT RAISE(ABORT, 'rollback'); END`);
  f.instance.setOffline(false);
  await browser({ [number]: 7 });
  f.onReply(() => f.beforeSend(() => browser({ [text]: "browser" })));
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
  expect(submissions(f)).toEqual([[create], [cell, independent]]);
  expect(f.calls[1].request.commands[0].payload).toMatchObject({ exactBases: true, values: { [text]: "mine" } });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: cell, payload: { values } }, reason: "conflicted" }]);
  expect(await read()).toMatchObject({ [number]: 7, [text]: "browser" });
  const root = () => db.prepare("SELECT id FROM pages WHERE id = ?").all(card.id);
  expect(root()).toEqual([]);
  db.exec("DROP TRIGGER fail_gallery");
  f.skew(65_000);
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(root()).toEqual([{ id: card.id }]);
  expect((await engine.readSidebarSnapshot()).gallery.status.openId).toBeUndefined();
  f.skew(100_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(submissions(f)).toEqual([[create], [cell, independent], [create], [create], [dependent]]);
  expect(f.calls[2].request).toEqual(f.calls[0].request);
  expect(f.calls[3]).toEqual(f.calls[2]);
  expect((await engine.readSidebarSnapshot()).gallery.status.openId).toBe(card.id);
  expect(await read()).toMatchObject({ [number]: 7, [text]: "browser" });
}, 60_000);

it.each([false, true])(
  "keeps offline gallery confirmation and Open passive while honoring an existing space pin (%s)",
  async (pinned) => {
    const f = await fixture(cleanup);
    const { client, identity } = await f.connect();
    const root = makeTestTempDir("nibloft-gallery-downloads-");
    cleanup.push(() => removeTestTempDir(root));
    const d = await downloads(root, { accountId: identity.userId, at: Date.now() });
    cleanup.push(d.close);
    const engine = SyncEngine.open(d.replica, {
      transport: connectionTransport(client, identity),
      digest: async (value) => Buffer.from(hash(Buffer.from(value)), "hex"),
      randomBytes,
    });
    const space = ok(await f.browser.post("/api/workspaces", { name: "Meeting notes" })).workspace.id;
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (pinned) await d.queue.pin({ kind: "space", id: space }, true);
    await d.queue.settled();
    const card = starter(space);
    f.instance.setOffline(true);
    await engine.queueGallery(card, (await engine.readSidebarSnapshot()).gallery, active);
    await d.queue.settled();
    expect((await engine.readSidebarSnapshot()).gallery.status).toMatchObject({ state: "queued", command: { payload: card } });
    expect(f.calls).toHaveLength(0);
    expect(d.calls).toEqual({ bodies: [], chunks: [], manifests: [], changes: [] });
    f.instance.setOffline(false);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await d.queue.settled();
    const { openId } = (await engine.readSidebarSnapshot()).gallery.status;
    expect(openId).toBe(card.id);
    if (pinned) expect(d.calls.bodies).toContain(openId);
    else expect(d.calls).toEqual({ bodies: [], chunks: [], manifests: [], changes: [] });
    const transfers = structuredClone(d.calls);
    const pane = d.queue.openReader(openId);
    await d.queue.recordOpen(openId);
    await d.queue.settled();
    expect(d.calls).toEqual(transfers);
    if (!pinned) {
      expect(await d.queue.readDocument(openId)).toBeNull();
      pane.load();
      await d.queue.settled();
      expect(d.calls.bodies).toEqual([openId]);
      expect(d.calls.manifests).toEqual([openId]);
    }
    expect(await d.queue.readDocument(openId)).toBeTruthy();
    expect(d.queue.getSnapshot().pins.map(({ kind, id }) => ({ kind, id }))).toEqual(pinned ? [{ kind: "space", id: space }] : []);
    pane.close();
  },
  60_000,
);
