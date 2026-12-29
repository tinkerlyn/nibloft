import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseModel, type DatabaseSelection, type DatabaseTransport } from "../../src/database/model";
import type { RowFrame } from "../../src/database/model/types";
import {
  DATABASE_EVALUATOR_REVISION,
  mobileDatabaseFrameKey,
  type DatabaseProperty,
  type MobileDatabaseChange,
  type MobileDatabaseFrame,
  type MobileDatabasePage,
} from "../../src/reuse/database";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import type { CellDraftSlot } from "../../src/database/cells/core/drafts";
import type { SqlDriver } from "../../src/storage/driver";
import { ReplicaManager } from "../../src/storage/manager";
import { replaceCatalog } from "../../src/sync/catalog";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

export const at = Date.parse("2026-03-28T22:30:00Z");
export const session = "database-fixture";
export const generation = "a".repeat(32);
export const selection = { databaseId: "source" };
export const target = { databaseId: "target" };
const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null } as const;

export const property = (id: string, type: DatabaseProperty["type"], name = id, config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  type,
  name,
  config,
  position: 0,
});

export function row(id: string, after: string | null, values: RowFrame["row"]["values"], computed: RowFrame["computed"] = {}): RowFrame {
  return {
    type: "row",
    after,
    computed,
    row: {
      id,
      title: id,
      pageType: "document",
      values,
      icon: null,
      cover: null,
      coverPosition: 0,
      createdAt: new Date(at).toISOString(),
      updatedAt: new Date(at).toISOString(),
      createdBy: null,
    },
  };
}

export const price = property("price", "number", "Price");
export const relation = property("relation", "relation", "Related", { databaseId: target.databaseId });
export const rollup = property("rollup", "rollup", "Rollup", { relationPropertyId: relation.id, targetPropertyId: price.id, rollupFunction: "sum" });
export const formula = property("double", "formula", "Double", { expression: 'prop("Amount") * 2' });
export const total = property("total", "formula", "Total", { expression: 'prop("Double") + prop("Rollup")' });
export const amount = property("amount", "number", "Amount");
export const clock = property("day", "formula", "Day", { expression: "today()" });
export const linkedRow: MobileDatabaseFrame = {
  type: "relatedRow",
  databaseId: "target",
  raw: { id: "target-a", title: "Target A", values: { price: 4 } },
  label: { title: "Target A", databaseId: "target", icon: null },
};

/** What the schema of a database that is itself readable carries. */
export const opened = { title: "Projects", icon: null, locked: false };

export function dataset(size: number, width: number, summaries = false): MobileDatabaseFrame[] {
  const structures = [amount, relation, rollup, formula, total];
  const padding = Array.from({ length: width - structures.length }, (_, i) => property("p" + i, "number"));
  const view: MobileDatabaseFrame = {
    type: "view",
    view: {
      id: "view",
      type: "table",
      name: "Table",
      position: 0,
      config: {
        filters: [{ propertyId: amount.id, operator: "gte", value: 1 }],
        sorts: [{ propertyId: total.id, direction: "desc" }],
        ...(summaries ? { calculations: { [total.id]: "sum" } } : {}),
      },
    },
  };
  const rows = Array.from({ length: size }, (_, i) =>
    row(
      "row-" + i,
      i ? "row-" + (i - 1) : null,
      { amount: i + 1, relation: ["target-a"], ...Object.fromEntries(padding.map((p, index) => [p.id, i + index])) },
      {
        [rollup.id]: { value: { kind: "number", value: 4 } },
        [formula.id]: { value: { kind: "number", value: (i + 1) * 2 } },
        [total.id]: { value: { kind: "number", value: (i + 1) * 2 + 4 } },
      },
    ),
  );
  return [
    { type: "schema", databaseId: selection.databaseId, database: opened, properties: [...structures, ...padding], role: "full" },
    view,
    { type: "relatedSchema", databaseId: target.databaseId, properties: [price] },
    linkedRow,
    ...rows,
  ];
}

const upsert = (frame: MobileDatabaseFrame): MobileDatabaseChange => ({ op: "upsert", key: mobileDatabaseFrameKey(frame), frame });

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
/** Proofs as the server sends them with a database: the same for the same state. */
export function proofsOf(properties: readonly DatabaseProperty[]) {
  const proof = (field: string, value: unknown) => [at, at, digest(field + JSON.stringify(value)), digest("signature")].join(".");
  return {
    order: proof(
      "order",
      properties.map(({ id }) => id),
    ),
    properties: Object.fromEntries(
      properties.map(({ id, name, type, config }) => [id, { property: proof("property", { id, name, type, config }), cells: proof("cells", id) }]),
    ),
  };
}

export function fakeProjection(frames: MobileDatabaseFrame[], pageLength = 100) {
  let seq = 1;
  let gen = generation;
  let length = pageLength;
  let modeFault: ((mode: "projection" | "changes", offset: number) => void | Promise<void>) | undefined;
  let pending: MobileDatabaseChange[] = [];
  let active: { operations: MobileDatabaseChange[]; batch: number; generation: string } | undefined;
  const snapshots = new Map<string, MobileDatabaseFrame[]>([[selection.databaseId, frames]]);
  const transport: DatabaseTransport = {
    session: async () => session,
    async page(selection, mode, _session, cursor, _signal, _pending, _beforeSend, proofs) {
      const storage = snapshots.get(selection.databaseId) ?? [];
      const marker = cursor?.position.split(":") ?? [];
      const offset = marker[0] === mode && marker[3] === "y" ? Number(marker[2]) : 0;
      // Who has read these changes to their end is told that there are none, like by the server.
      if (mode === "changes" && marker[0] === mode && marker[3] === "n" && Number(marker[1]) === seq) pending = [];
      await modeFault?.(mode, offset);
      if (!offset) active = { operations: mode === "projection" ? storage.map(upsert) : pending, batch: seq, generation: gen };
      const { operations, batch, generation } = active!;
      const schema = [...(mode === "changes" ? operations.flatMap((entry) => (entry.op === "upsert" ? [entry.frame] : [])) : []), ...storage].find(
        (frame) => frame.type === "schema",
      );
      const page = (position: string, changes: MobileDatabaseChange[], more: boolean): MobileDatabasePage => ({
        ...answer(batch, generation, position, changes, more),
        ...(schema && !more && (operations.length || proofs) && { propertyRevisions: proofsOf(schema.properties) }),
      });
      if (mode === "changes" && !operations.length && cursor) return page(cursor.position, [], false);
      const slice = operations.slice(offset, offset + length);
      const more = offset + length < operations.length;
      return page([mode, batch, offset + slice.length, more ? "y" : "n"].join(":"), slice, more);
    },
  };
  return {
    transport,
    snapshot(database: string, frames: MobileDatabaseFrame[]) {
      snapshots.set(database, frames);
    },
    next(changes: MobileDatabaseChange[], sequence = seq + 1) {
      pending = changes;
      seq = sequence;
    },
    nextFrames(changes: MobileDatabaseFrame[], sequence?: number) {
      this.next(changes.map(upsert), sequence);
    },
    fault(value?: typeof modeFault) {
      modeFault = value;
    },
    generation(value: string) {
      gen = value;
    },
    pageLength(value: number) {
      length = value;
    },
  };
}

function answer(seq: number, generation: string, position: string, changes: MobileDatabaseChange[], more: boolean): MobileDatabasePage {
  return {
    locale: "en",
    timeZone: "Europe/Amsterdam",
    evaluatorRevision: DATABASE_EVALUATOR_REVISION,
    evaluatedAt: at,
    watermark: { incarnation: generation, seq: String(seq) },
    cursor: { stream: "database", generation, position },
    staleDependencies: [],
    changes,
    more,
  };
}

export async function device(
  transport: DatabaseTransport,
  driver: SqlDriver = nodeSql,
  options: { catalog?: MobileCatalogEntry[]; propertyCommands?: boolean; viewCommands?: boolean; cellDraft?: () => CellDraftSlot; canRead?: () => boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-database-"));
  const manager = new ReplicaManager(driver, nodeFiles(root));
  const replica = await manager.open(testIdentity);
  const catalog: MobileCatalogEntry[] = [{ ...sidebar, hidden: [] }, ...(options.catalog ?? [])];
  await replaceCatalog(replica, session, { incarnation: generation, seq: "0", proof: "0".repeat(43), frameCount: catalog.length }, catalog, at);
  const syncTransport: SyncTransport = {
    supportsPropertyCommands: () => options.propertyCommands === true,
    supportsViewCommands: () => options.viewCommands === true,
    session: async () => session,
    snapshot: async () => {
      throw new Error("No simulated catalog transport");
    },
    changes: async () => {
      throw new Error("No simulated catalog transport");
    },
    commands: async () => {
      throw new Error("No simulated command transport");
    },
    revisions: async () => {
      throw new Error("No simulated command transport");
    },
  };
  let now = at;
  const sync = SyncEngine.open(replica, {
    transport: syncTransport,
    now: () => now++,
    randomBytes,
    digest: async (value) => createHash("sha256").update(value).digest(),
  });
  const model = new DatabaseModel(replica, {
    accountId: testIdentity.accountId,
    sync,
    transport: options.viewCommands ? { supportsViews: () => true, ...transport } : transport,
    now: () => now,
    cellDraft: options.cellDraft,
    newId: randomUUID,
    canRead: options.canRead,
  });
  return {
    model,
    replica,
    sync,
    manager,
    clock: { now: () => now, advance: (ms: number) => void (now += ms) },
    close: async () => {
      await replica.close();
      await removeTestTempDir(root);
    },
  };
}

export async function follow(model: DatabaseModel, selected: DatabaseSelection = selection) {
  await model.follow(selected);
  return model.refresh(selected);
}
