import { afterEach, describe, expect, it } from "vitest";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { mobileDatabaseFrameKey } from "../../../src/reuse/database";
import type { PageFrame } from "../../../src/sync/types";
import { fakeProjection, selection } from "../../database/fixture";
import { page } from "../../downloads/fixtures";
import { database, DB, rowFrames, schema } from "./row-fixture";
import { author, paragraphs, world } from "./session-fixture";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** Row `r1` as the catalog lists it itself (a favourite, one of the recents), under its database `DB`. */
const rowFrame = (id = "r1"): PageFrame => ({ ...page(id), kind: "row", parentId: DB }) as PageFrame;
const TYPED = " kvwtypedonipad";

/**
 * An iPad whose catalog lists database `DB` and its row `r1`, whose source projection of `DB` lists `listed`, with a
 * real editing session open on `r1` and text typed into it offline: unsent editor rows.
 */
async function typedRow(listed: readonly string[]) {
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
  const a = d.open("r1");
  await d.settle();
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
  return { w, d, a, unsent, held, removeFromProjection, state: () => d.sessions.session("r1")?.state };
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
});
