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
  it("becomes unsupported while its database's projection lists the row: its unsent rows stay and are sent once", async () => {
    const { w, d, unsent, held, state } = await typedRow(["r1"]);
    // Dropped from the recents: the catalog still lists its database, whose projection lists the row.
    await d.publish({ frames: [database()] });
    await d.settle();
    expect(state()).toEqual({ status: "unsupported" });
    expect(await held()).toBeUndefined();
    expect(await unsent()).toBeGreaterThan(0);
    d.setOnline(() => true);
    await d.send();
    expect(await unsent()).toBe(0);
    expect(paragraphs(w.server.doc("r1")).join("\n")).toBe("alpha" + TYPED);
    expect(new Set(w.sent.map(({ id }) => id)).size).toBe(w.sent.length);
  });

  it("ends once its database's projection drops the row too, which holds its unsent rows", async () => {
    const { w, d, unsent, held, removeFromProjection, state } = await typedRow(["r1"]);
    await d.publish({ frames: [database()] });
    await d.settle();
    expect(state()).toEqual({ status: "unsupported" });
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
