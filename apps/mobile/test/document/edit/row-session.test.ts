import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { mobileDatabaseFrameKey } from "../../../src/reuse/database";
import { finishSearchPurges } from "../../../src/search/indexing";
import type { PageFrame } from "../../../src/sync/types";
import { fakeProjection, selection } from "../../database/fixture";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { scanFiles, scanReplica } from "./replica-scan";
import { database, DB, rowFrames, schema } from "./row-fixture";
import { author, paragraphs, world } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** Row `r1` as the catalog lists it itself (a favourite, one of the recents), under its database `DB`. */
const rowFrame = (id = "r1"): PageFrame => ({ ...page(id), kind: "row", parentId: DB }) as PageFrame;
const TYPED = " kvwtypedonipad";

/**
 * An iPad whose catalog lists database `DB` and its row `r1`, whose source projection of `DB` lists `listed`, with a
 * real editing session open on `r1` and text typed into it offline: unsent editor rows. `aside`: the iPad also stores a
 * remote row that no copy can place, " qzxweb" typed into a paragraph the server lost (the README, "Set-aside rows").
 */
async function typedRow(listed: readonly string[], aside = false) {
  const w = await world(cleanup, [database(), rowFrame()]);
  const server = author();
  cleanup.push(async () => server.destroy());
  w.server.web("r1", server.append("alpha"));
  const d = await w.launch();
  const projection = fakeProjection([schema, ...rowFrames(listed)]);
  projection.generation(w.server.generation);
  const model = new DatabaseReplica(d.replica, { ...projection.transport, session: async () => w.catalog.session });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");
  await d.download("r1");
  let a = d.open("r1");
  await d.settle();
  if (aside) {
    const before = w.server.snapshot("r1").update;
    w.server.web("r1", server.append("qzxunsaved"));
    await d.download("r1");
    await d.settle();
    w.server.web("r1", server.extend(1, " qzxweb"));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha", "qzxunsaved qzxweb"]);
    w.fault.changes = w.fault.snapshot = () => refuse(500, "internal");
    w.server.restore("r1", before);
    await d.download("r1");
    a.close();
    await d.settle();
    w.fault.changes = w.fault.snapshot = undefined;
    a = d.open("r1");
    await d.settle();
    expect(a.text()).toEqual(["alpha"]);
  }
  expect(d.sessions.session("r1")?.state).toEqual({ status: "open", readOnly: null });
  d.setOnline(() => false);
  a.type(TYPED);
  await d.settle();
  expect((await d.rows("r1")).length).toBeGreaterThan(0);
  const unsent = async () => (await d.replica.read("SELECT 1 FROM document_updates WHERE page_id = 'r1' AND origin = 'local' AND acknowledged = 0")).length;
  const held = async () => (await d.replica.read<{ database_id: string | null }>("SELECT database_id FROM document_trash WHERE page_id = 'r1'"))[0];
  /** Publishes a source projection batch that no longer lists `r1`. */
  const removeFromProjection = async () => {
    projection.snapshot(DB, [schema, ...rowFrames(listed.filter((id) => id !== "r1"))]);
    projection.next(rowFrames(["r1"]).map((frame) => ({ op: "remove" as const, key: mobileDatabaseFrameKey(frame) })));
    expect(await model.refresh(selection)).toBe("current");
  };
  /** Publishes a source projection batch that lists `r1` again. */
  const returnToProjection = async () => {
    projection.snapshot(DB, [schema, ...rowFrames(listed)]);
    projection.next(rowFrames(["r1"]).map((frame) => ({ op: "upsert" as const, key: mobileDatabaseFrameKey(frame), frame })));
    expect(await model.refresh(selection)).toBe("current");
  };
  return { w, d, a, unsent, held, removeFromProjection, returnToProjection, state: () => d.sessions.session("r1")?.state };
}

describe("an editing session on a database row the catalog stops listing itself", () => {
  it("stays open while its database's projection lists the row: more is typed, and all of it is sent once", async () => {
    const { w, d, a, unsent, held, state } = await typedRow(["r1"]);
    // Dropped from the recents: the catalog still lists its database, whose projection lists the row.
    await d.publish({ frames: [database()] });
    await d.settle();
    expect(state()).toEqual({ status: "open", readOnly: null });
    expect(await held()).toBeUndefined();
    a.type(" and more");
    await d.settle();
    expect(await unsent()).toBeGreaterThan(0);
    d.setOnline(() => true);
    await d.send();
    expect(await unsent()).toBe(0);
    expect(paragraphs(w.server.doc("r1")).join("\n")).toBe("alpha" + TYPED + " and more");
    expect(new Set(w.sent.map(({ id }) => id)).size).toBe(w.sent.length);
  });

  it("ends once its database's projection drops the row too, which holds its unsent rows", async () => {
    const { w, d, unsent, held, removeFromProjection, state } = await typedRow(["r1"]);
    await d.publish({ frames: [database()] });
    await d.settle();
    expect(state()).toEqual({ status: "open", readOnly: null });
    await removeFromProjection();
    await d.settle();
    expect(state()).toEqual({ status: "ended" });
    expect(await held()).toEqual({ database_id: DB });
    expect(await unsent()).toBeGreaterThan(0);
    d.setOnline(() => true);
    await d.send();
    expect(w.sent).toEqual([]);
  });

  it("ends when its database's projection does not list the row: the row is held, and nothing is sent", async () => {
    const { w, d, unsent, held, state } = await typedRow([]);
    await d.publish({ frames: [database()] });
    await d.settle();
    expect(state()).toEqual({ status: "ended" });
    expect(await held()).toEqual({ database_id: DB });
    expect(await unsent()).toBeGreaterThan(0);
    d.setOnline(() => true);
    await d.send();
    expect(w.sent).toEqual([]);
    expect(paragraphs(w.server.doc("r1")).join("\n")).toBe("alpha");
  });

  it("holds only its unsent rows when it also has a stored row that no copy can place, and sends them once when it is back", async () => {
    const { w, d, held, removeFromProjection, returnToProjection } = await typedRow(["r1"], true);
    const origins = async () => (await d.allRows("r1")).map(({ origin, acknowledged }) => `${origin}:${acknowledged}`);
    expect(await origins()).toEqual(["remote:1", "local:0"]);
    await d.publish({ frames: [database()] });
    await removeFromProjection();
    await d.settle();
    expect(await held()).toEqual({ database_id: DB });
    expect(await origins()).toEqual(["local:0"]);
    await finishSearchPurges(d.replica);
    expect(await scanReplica(d.replica, ["qzx"])).toEqual([]);
    expect(await scanFiles(d.replica, w.root, ["qzx"])).toEqual([]);
    d.setOnline(() => true);
    await d.publish({ frames: [database()] });
    await returnToProjection();
    await d.publish({ frames: [database()] });
    await d.download("r1");
    await d.settle();
    expect(await held()).toBeUndefined();
    await d.send();
    await d.send();
    expect(paragraphs(w.server.doc("r1")).join("\n")).toBe("alpha" + TYPED);
    expect(w.sent).toHaveLength(1);
    expect(await d.allRows("r1")).toEqual([expect.objectContaining({ origin: "local", acknowledged: 1 })]);
  });
});

/** An iPad whose catalog lists database `DB` alone, with a role in it: row `r1` is there through the database's projection. */
async function unlistedRow(role: "full" | "editor" | "commenter" | "viewer") {
  const w = await world(cleanup, [{ ...database(), role }]);
  const server = author();
  cleanup.push(async () => server.destroy());
  w.server.web("r1", server.append("alpha"));
  const d = await w.launch();
  const projection = fakeProjection([{ ...schema, role } as typeof schema, ...rowFrames(["r1"])]);
  projection.generation(w.server.generation);
  const model = new DatabaseReplica(d.replica, { ...projection.transport, session: async () => w.catalog.session });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");
  await d.download("r1");
  const pane = d.open("r1");
  await d.settle();
  /** Publishes a batch of the projection that no longer lists the row. */
  const remove = async () => {
    projection.snapshot(DB, [schema]);
    projection.next(rowFrames(["r1"]).map((frame) => ({ op: "remove" as const, key: mobileDatabaseFrameKey(frame) })));
    expect(await model.refresh(selection)).toBe("current");
  };
  return { w, d, server, pane, remove, state: () => d.sessions.session("r1")?.state };
}

describe("the text of a database row that the catalog never listed", () => {
  it.each(["full", "editor"] as const)("is written by an %s of the database: offline text is kept, sent once and unchanged, and theirs arrives", async (role) => {
    const { w, d, server, pane, state } = await unlistedRow(role);
    expect(state()).toEqual({ status: "open", readOnly: null });
    d.setOnline(() => false);
    pane.type(TYPED);
    await d.settle();
    pane.close();
    const again = d.open("r1");
    await d.settle();
    expect(again.text()).toEqual(["alpha" + TYPED]);
    w.server.web("r1", server.append("theirs"));
    expect(w.sent).toEqual([]);
    d.setOnline(() => true);
    await d.send();
    await d.send();
    await d.download("r1");
    await d.settle();
    expect(w.sent).toHaveLength(1);
    expect(paragraphs(w.server.doc("r1")).sort()).toEqual(["alpha" + TYPED, "theirs"]);
    expect(again.text()).toEqual(paragraphs(w.server.doc("r1")));
  });

  it.each(["commenter", "viewer"] as const)("is only read by a %s of it, and nothing they press gets into it", async (role) => {
    const { w, d, pane, state } = await unlistedRow(role);
    expect(state()).not.toEqual({ status: "open", readOnly: null });
    try {
      pane.type(TYPED);
    } catch {
      // A page that isn't open has no text to type in.
    }
    await d.settle();
    await d.send();
    expect(await d.replica.read("SELECT 1 FROM document_updates WHERE page_id = 'r1' AND origin = 'local'")).toEqual([]);
    expect(w.sent).toEqual([]);
    expect(paragraphs(w.server.doc("r1"))).toEqual(["alpha"]);
  });

  describe("while it is locked, which only the server knows", () => {
    async function refused() {
      const f = await unlistedRow("editor");
      const { w, d, pane, state } = f;
      let tries = 0;
      w.fault.send = () => void tries++;
      w.server.access.set("r1", "locked");
      pane.type(TYPED);
      await d.settle();
      await d.send();
      await d.settle();
      expect(tries).toBe(1);
      expect(state()).toEqual({ status: "open", readOnly: "locked" });
      expect(pane.text()).toEqual(["alpha" + TYPED]);
      const stored = () => paragraphs(w.server.doc("r1"));
      expect(stored()).toEqual(["alpha"]);
      return { ...f, tries: () => tries, stored, unlock: () => w.server.access.delete("r1") };
    }

    it("isn't sent again as other pages change, and goes once by itself after it was unlocked", async () => {
      const { w, d, tries, stored, unlock, state } = await refused();
      for (let i = 0; i < 10; i++) {
        await d.publish({ frames: [{ ...database(), title: `Renamed ${i}` }] });
        await d.settle();
        await d.send();
      }
      expect(tries()).toBe(1);
      // Still locked at the next try: once more, and not before another ten minutes.
      await w.time.advance(10 * 60_000);
      await d.settle();
      expect(tries()).toBe(2);
      await w.time.advance(9 * 60_000);
      await d.settle();
      expect(tries()).toBe(2);
      unlock();
      await w.time.advance(60_000);
      await d.settle();
      await d.send();
      expect(tries()).toBe(3);
      expect(stored()).toEqual(["alpha" + TYPED]);
      expect(state()).toEqual({ status: "open", readOnly: null });
      await w.time.advance(30 * 60_000);
      await d.settle();
      expect(tries()).toBe(3);
    });

    it.each(["opened again", "Retry"])("goes once after it was unlocked: %s", async (how) => {
      const { d, pane, tries, stored, unlock, state } = await refused();
      unlock();
      await d.send();
      expect(tries()).toBe(1);
      if (how === "Retry") await d.drafts.sender.retry("r1");
      else {
        pane.close();
        d.open("r1");
      }
      await d.settle();
      await d.send();
      await d.settle();
      expect(tries()).toBe(2);
      expect(stored()).toEqual(["alpha" + TYPED]);
      expect(state()).toEqual({ status: "open", readOnly: null });
    });
  });

  it("takes nothing typed as the row goes: no row of the editor is left that no later write would end", async () => {
    const { w, d, pane, remove, state } = await unlistedRow("editor");
    d.setOnline(() => false);
    // The row is gone from the iPad, and the editor hasn't heard of it.
    await remove();
    try {
      pane.type(TYPED);
    } catch {
      // It has heard by now.
    }
    await d.settle();
    expect(state()).toEqual({ status: "ended" });
    expect(await d.replica.read("SELECT 1 FROM document_updates WHERE page_id = 'r1'")).toEqual([]);
    d.setOnline(() => true);
    await d.send();
    expect(w.sent).toEqual([]);
    expect(await scanReplica(d.replica, ["kvwtyped", "alpha"])).toEqual([]);
  });
});
