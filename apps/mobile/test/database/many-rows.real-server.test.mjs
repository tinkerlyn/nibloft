// The same values for many rows from the iPad, against the real server: offline, with rows that are refused, with an answer that is
// lost, in order with the other edits of the same rows, and with a server that doesn't know the command yet.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { readSidebarSnapshot } from "../../src/sync/view";
import { collectDatabaseFailures } from "../../src/database/notSent";
import { tIn } from "../../src/reuse/i18n";
import { indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const idle = { phase: "idle" };
const t = (key, values) => tIn("en", key, values);

async function world(many = 6) {
  const f = await fixture(cleanup);
  const { browser, instance } = f;
  const space = await browser.personalWorkspace();
  const tasks = ok(await browser.post("/api/databases", { workspaceId: space, parentId: null, title: "Tasks" })).database.id;
  const column = async (name, type, config = {}) => ok(await browser.post(`/api/databases/${tasks}/properties`, { name, type, config })).property.id;
  const option = (name, group) => ({ id: name, name: name[0].toUpperCase() + name.slice(1), color: "gray", group });
  const col = {
    status: await column("Status", "status", { options: [option("todo", "todo"), option("doing", "in_progress"), option("done", "done")] }),
    who: await column("Assignee", "person"),
    note: await column("Note", "text"),
    labels: await column("Labels", "multi_select", { options: [{ id: "l", name: "L", color: "gray" }] }),
  };
  ok(await browser.put(`/api/databases/${tasks}/properties/${col.who}/meaning`, { single: true }));
  const sqlite = instance.app.db.$client;
  const me = await browser.id();
  const insert = sqlite.prepare("INSERT INTO pages (id, kind, workspace_id, parent_id, title, props, position, created_by) VALUES (?, 'row', ?, ?, ?, ?, ?, ?)");
  const ids = Array.from({ length: many }, (_, at) => {
    const id = randomUUID();
    insert.run(id, space, tasks, `Task ${at}`, JSON.stringify({ [col.status]: "todo" }), at + 1, me);
    return id;
  });
  const device = await f.open(await f.connect());
  const { engine, model, replica } = device;
  let later = 0;
  const selection = { databaseId: tasks };
  expect(await engine.sync()).toEqual(idle);
  await follow(model, selection);
  const stored = (id, property = col.status) => JSON.parse(sqlite.prepare("SELECT props FROM pages WHERE id = ?").pluck().get(id))[property] ?? null;
  return {
    f, browser, sqlite, tasks, col, ids, selection, me, ...device, stored,
    db: `/api/databases/${tasks}`,
    lock: (id, locked = true) => browser.patch(`/api/pages/${id}`, { locked }),
    offline: (value) => instance.setOffline(value),
    /** As the app does by itself: on with what is left, and again a little later after a lost answer. */
    async sync() {
      for (let round = 0; round < 4 && (await engine.sync()).phase === "retry"; round++) f.skew((later += 5_000));
      expect(await engine.sync()).toEqual(idle);
      await model.refresh(selection);
    },
    async shown(property = col.status) {
      const view = model.openView(selection);
      try {
        return Object.fromEntries((await view.read(0, 200)).rows.map(({ row }) => [row.id, row.values[property] ?? null]));
      } finally {
        view.close();
      }
    },
    queue: () => replica.read("SELECT id, state, reason, receipt_visible AS visible FROM sync_outbox ORDER BY sequence"),
    async unsent() {
      const held = await engine.readNotSent();
      const details = await collectDatabaseFailures(model, held);
      const catalog = indexCatalog((await readSidebarSnapshot(replica)).tree);
      return held.map((record) => describeNotSent(details.get(record.command.id) ?? record, catalog, t, { locale: "en", dateOrder: "dmy" }));
    },
    lines: () => sqlite.prepare("SELECT count(*) FROM row_changes WHERE kind = 1").pluck().get(),
  };
}
const each = (ids, value) => Object.fromEntries(ids.map((id) => [id, value]));

describe("offline", () => {
  it("gives 50 rows a new status as one entry, and after syncing names the refused ones, which have their old status", async () => {
    const w = await world(53);
    const [first, second, gone, ...rest] = w.ids.slice(0, 50);
    w.offline(true);
    const before = w.f.calls.length;
    const change = await w.model.setManyCells(w.selection, w.ids.slice(0, 50), { [w.col.status]: "done" });
    expect(change.rows).toBe(50);
    expect(await w.model.readLeftRows(change.id)).toBeUndefined();
    expect(await w.shown()).toEqual({ ...each(w.ids, "todo"), ...each(w.ids.slice(0, 50), "done") });
    expect(await w.queue()).toMatchObject([{ state: "queued" }]);
    expect(await w.unsent()).toEqual([]);
    // Meanwhile, elsewhere.
    for (const id of [first, second]) ok(await w.lock(id));
    ok(await w.browser.delete(`/api/pages/${gone}`));
    w.offline(false);

    await w.engine.sync();
    expect(w.f.calls.slice(before).map(({ request }) => request.commands.map(({ type }) => type))).toEqual([["rows.setCells"]]);
    // Also before the copy has the answer: nothing goes back that took it, and the others show what the server has.
    const after = { ...each(w.ids, "todo"), ...each(rest, "done") };
    delete after[gone];
    expect(await w.shown()).toMatchObject(after);
    await w.sync();
    expect(await w.shown()).toEqual(after);
    expect([first, second, ...rest].map((id) => w.stored(id))).toEqual(["todo", "todo", ...rest.map(() => "done")]);
    expect(await w.model.readLeftRows(change.id)).toEqual({ refused: [first, second], missing: 1 });
    const [said, ...others] = await w.unsent();
    expect(others).toEqual([]);
    expect(said).toMatchObject({ title: "Tasks", label: "Status in 50 rows", intent: expect.stringContaining("Done"), canRetry: true });
    expect(said.message).toBe(
      ["3 rows were left as they were:", "", "This page is locked: unlock it to change it.", "Task 0", "Task 1", "", "No longer here, or no longer open to you", "1 row"].join("\n"),
    );

    // Unlocked, and once more: only for those two, as a change of its own.
    for (const id of [first, second]) ok(await w.lock(id, false));
    await w.sync();
    const [held] = await w.engine.readNotSent();
    await w.engine.resubmitNotSent(held.command.id);
    expect(await w.unsent()).toEqual([]);
    await w.sync();
    const { commands } = w.f.calls.at(-1).request;
    expect(commands[0].payload.ids).toEqual([first, second]);
    expect(commands[0].id).not.toBe(held.command.id);
    expect([first, second].map((id) => w.stored(id))).toEqual(["done", "done"]);
    await w.sync();
    expect(await w.queue()).toEqual([]);
  });

  it("takes 500 rows, whose answer is short also when every one is refused, and no more than that", async () => {
    const w = await world(501);
    w.offline(true);
    await expect(w.model.setManyCells(w.selection, w.ids, { [w.col.status]: "done" })).rejects.toThrow("Too many rows");
    const ids = w.ids.slice(0, 500);
    expect(await w.model.setManyCells(w.selection, ids, { [w.col.status]: "done" })).toMatchObject({ rows: 500 });
    w.sqlite.prepare(`UPDATE pages SET locked = 1 WHERE id IN (${ids.map(() => "?").join()})`).run(...ids);
    w.offline(false);
    await w.engine.sync();
    const { request, response } = w.f.calls.at(-1);
    expect([request, response].map((body) => JSON.stringify(body).length)).toEqual([expect.toSatisfy((size) => size < 25_000), expect.toSatisfy((size) => size < 25_000)]);
    await w.sync();
    const [said] = await w.unsent();
    expect(said.message).toMatch(/^500 rows were left as they were:/);
    expect(said.message).toMatch(/and 480 more$/);
    expect(w.stored(ids[499])).toBe("todo");
  });

  it("lets go of what was refused, and the rows that took it still have it", async () => {
    const w = await world(3);
    w.offline(true);
    await w.model.setManyCells(w.selection, w.ids, { [w.col.status]: "done" });
    ok(await w.lock(w.ids[0]));
    w.offline(false);
    await w.engine.sync();
    const [held] = await w.engine.readNotSent();
    expect(await w.engine.discardNotSent(held.command.id)).toBe(true);
    expect(await w.engine.readNotSent()).toEqual([]);
    expect(Object.values(await w.shown())).toEqual(["todo", "done", "done"]);
    await w.sync();
    await w.sync();
    expect([Object.values(await w.shown()), await w.queue()]).toEqual([["todo", "done", "done"], []]);
  });
});

describe("once and no more", () => {
  it.each(["the answer", "the request"])("changes nothing twice when %s is lost, also in rows that were changed since", async (what) => {
    const w = await world(4);
    w.offline(true);
    const { id } = await w.model.setManyCells(w.selection, w.ids, { [w.col.status]: "done" });
    w.offline(false);
    if (what === "the answer") w.f.dropReply();
    else w.f.dropRequest();
    await w.engine.sync();
    expect(await w.queue()).toMatchObject([{ id, state: "sent" }]);
    expect(Object.values(await w.shown())).toEqual(each4("done"));
    const lines = w.lines();
    if (what === "the answer") {
      expect(w.ids.map((row) => w.stored(row))).toEqual(each4("done"));
      // Somebody changes one of them before it is sent again.
      ok(await w.browser.patch(`${w.db}/rows/${w.ids[0]}`, { values: { [w.col.status]: "doing" } }));
    }
    await w.sync();
    await w.sync();
    expect(w.f.calls.map(({ request }) => request.commands.map((command) => command.id)).flat()).toEqual(what === "the answer" ? [id, id] : [id]);
    expect(w.ids.map((row) => w.stored(row))).toEqual(what === "the answer" ? ["doing", "done", "done", "done"] : each4("done"));
    expect(w.lines() - lines).toBe(what === "the answer" ? 1 : 4);
    expect([await w.queue(), await w.unsent()]).toEqual([[], []]);
    expect(Object.values(await w.shown())).toEqual(w.ids.map((row) => w.stored(row)));
  });
});
const each4 = (value) => [value, value, value, value];

describe("with the other edits of these rows", () => {
  it("goes after what was done before it and before what was done after it", async () => {
    const w = await world(4);
    const [a, b, c, d] = w.ids;
    const { status, note } = w.col;
    w.offline(true);
    await w.model.setCells(w.selection, a, { [status]: "doing" });
    await w.model.setManyCells(w.selection, [a, b, c], { [status]: "done" });
    await w.model.setCells(w.selection, b, { [status]: "doing" });
    await w.model.setCells(w.selection, c, { [note]: "after" });
    await w.model.setManyCells(w.selection, [c, d], { [status]: "doing" });
    const wanted = { [a]: "done", [b]: "doing", [c]: "doing", [d]: "doing" };
    expect(await w.shown()).toEqual(wanted);
    w.offline(false);
    await w.sync();
    await w.sync();
    expect(await w.unsent()).toEqual([]);
    expect(w.ids.map((id) => w.stored(id))).toEqual(Object.values(wanted));
    expect(w.stored(c, note)).toBe("after");
    expect([await w.shown(), await w.queue()]).toEqual([wanted, []]);
  });

  it("takes a later edit of one row though that row was refused before, and asks about one that somebody else changed", async () => {
    const w = await world(3);
    const { status } = w.col;
    w.offline(true);
    await w.model.setManyCells(w.selection, w.ids, { [status]: "done" });
    await w.model.setCells(w.selection, w.ids[0], { [status]: "doing" });
    await w.model.setCells(w.selection, w.ids[1], { [status]: "doing" });
    // The first is locked while the change of many arrives, and open again for the edit of it alone.
    ok(await w.lock(w.ids[0]));
    w.offline(false);
    w.f.onReply(async () => {
      ok(await w.lock(w.ids[0], false));
      ok(await w.browser.patch(`${w.db}/rows/${w.ids[1]}`, { values: { [status]: null } }));
    });
    await w.sync();
    await w.sync();
    expect(w.ids.map((id) => w.stored(id))).toEqual(["doing", null, "done"]);
    expect((await w.engine.readNotSent()).map(({ command, reason }) => [command.type, reason])).toEqual([
      ["rows.setCells", "rows_refused"],
      ["row.setCells", "conflicted"],
    ]);
  });

  it("gives a row that was made offline its value too", async () => {
    const w = await world(2);
    const id = randomUUID();
    w.offline(true);
    await w.model.createRow(w.selection, { id, title: "Made here", values: { [w.col.status]: "todo" } });
    expect(await w.model.setManyCells(w.selection, [...w.ids, id], { [w.col.status]: "done" })).toMatchObject({ rows: 3 });
    await w.model.setCells(w.selection, id, { [w.col.status]: "doing" });
    expect((await w.shown())[id]).toBe("doing");
    w.offline(false);
    await w.sync();
    await w.sync();
    await w.sync();
    expect([await w.unsent(), [...w.ids, id].map((row) => w.stored(row))]).toEqual([[], ["done", "done", "doing"]]);
  });
});

describe("with a server that doesn't know it", () => {
  const older = async (path, _body, url, w) => {
    if (!url.endsWith("/api/mobile/discovery")) return;
    const body = JSON.parse((await w.f.instance.app.inject({ url: "/api/mobile/discovery" })).body);
    delete body.operations.commands.manyRows;
    return { status: 200, headers: { etag: '"older"', "content-type": "application/json" }, body: JSON.stringify(body) };
  };

  it("isn't offered, and what waits says so once and goes out when the server can", async () => {
    const w = await world(3);
    w.offline(true);
    await w.model.setManyCells(w.selection, w.ids, { [w.col.status]: "done" });
    w.offline(false);
    w.f.intercept((path, body, url) => older(path, body, url, w));
    await w.credentials?.client.refreshDiscovery?.();
    const sent = w.f.calls.length;
    await w.transport.revalidateCellSupport();
    expect(w.model.supportsManyRows()).toBe(false);
    for (let round = 0; round < 3; round++) await w.sync();
    expect(w.f.calls).toHaveLength(sent);
    expect(Object.values(await w.shown())).toEqual(["todo", "todo", "todo"]);
    expect(await w.unsent()).toMatchObject([{ message: t("mobileDatabase.manyRowsOlderServer"), canRetry: true }]);
    await expect(w.model.setManyCells(w.selection, w.ids, { [w.col.status]: "done" })).rejects.toMatchObject({ label: "mobileDatabase.manyRowsOlderServer" });

    w.f.intercept();
    await w.transport.revalidateCellSupport();
    expect(w.model.supportsManyRows()).toBe(true);
    const [held] = await w.engine.readNotSent();
    await w.engine.resubmitNotSent(held.command.id);
    await w.sync();
    expect(w.ids.map((id) => w.stored(id))).toEqual(["done", "done", "done"]);
  });
});

describe("what it takes", () => {
  it("only rows that can be changed, and only columns with one value", async () => {
    const w = await world(3);
    // The iPad knows the lock of a row that is in its sidebar. Of any other, only the server does.
    ok(await w.browser.put(`/api/favorites/${w.ids[0]}`));
    ok(await w.lock(w.ids[0]));
    await w.sync();
    expect(await w.model.setManyCells(w.selection, [...w.ids, randomUUID()], { [w.col.status]: "done", [w.col.who]: [w.me] })).toMatchObject({ rows: 2 });
    await expect(w.model.setManyCells(w.selection, [w.ids[0]], { [w.col.status]: "done" })).rejects.toMatchObject({ label: "mobileDatabase.readOnly" });
    for (const values of [{ [w.col.labels]: ["l"] }, { title: "Same" }, { [w.col.status]: "gone" }, { [w.col.who]: [randomUUID()] }])
      await expect(w.model.setManyCells(w.selection, w.ids, values), JSON.stringify(values)).rejects.toThrow();
    await w.sync();
    expect(w.ids.map((id) => [w.stored(id), w.stored(id, w.col.who)])).toEqual([["todo", null], ["done", [w.me]], ["done", [w.me]]]);
  });
});
