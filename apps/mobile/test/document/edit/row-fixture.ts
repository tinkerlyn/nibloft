import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { DatabaseReplica } from "../../../src/database/model/replica";
import { readableRows } from "../../../src/downloads/store";
import { mobileDatabaseFrameKey, type MobileDatabaseFrame } from "../../../src/reuse/database";
import { indexableDocument } from "../../../src/search/document";
import { indexDocumentEntries } from "../../../src/search/indexing";
import { appendDocumentUpdate } from "../../../src/storage";
import type { PageFrame } from "../../../src/sync/types";
import { fakeProjection, row, selection } from "../../database/fixture";
import { generation, page } from "../../downloads/fixtures";
import { author, device, type Device } from "./access-fixture";
import { scanReplica } from "./replica-scan";

/** The server's text in a row's body (`SERVER` + the row's id): it may be on the iPad only while the row is readable. */
export const SERVER = "qzxserverword";
export const DB = selection.databaseId;
export const database = (id = DB): PageFrame => ({ ...page(id), kind: "database" }) as PageFrame;
export const schema: MobileDatabaseFrame = { type: "schema", databaseId: DB, properties: [], role: "full" };
export const rowFrames = (ids: readonly string[]) => ids.map((id, index) => row(id, index ? ids[index - 1]! : null, {}));

/**
 * The access fixture's iPad with database `DB` in the catalog and its source projection followed, listing `ids`. Each
 * row's body holds `SERVER` + its id, as a remote row and a downloaded body; with `search`, the body is indexed as the
 * download queue indexes it (`indexDocumentEntries` in the download's write), and `long` makes those rows' bodies
 * longer than one purge batch of search entries.
 */
export async function rowsDevice(ids: readonly string[], options: { search?: boolean; long?: readonly string[]; team?: boolean; databaseFrame?: PageFrame } = {}) {
  const d = await device([options.databaseFrame ?? database()], { team: options.team });
  const projection = fakeProjection([schema, ...rowFrames(ids)]);
  projection.generation(generation);
  const model = new DatabaseReplica(d.replica, { ...projection.transport, session: async () => d.session() });
  await model.follow(selection);
  expect(await model.refresh(selection)).toBe("current");
  for (const id of ids) {
    const server = author();
    const text = `alpha ${SERVER}${id} omega` + (options.long?.includes(id) ? " lorem ipsum dolor".repeat(4_500) : "");
    const base = server.append(text);
    d.server.web(id, base);
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: id, operationId: "server-body-" + id, bytes: base, origin: "remote" }));
    const body = d.server.snapshot(id).update;
    await d.download(body, id);
    if (options.search) await d.replica.write((tx) => indexDocumentEntries(tx, id, indexableDocument(body)));
  }
  let listed = [...ids];
  const change = (next: string[], removed: readonly string[]) => {
    listed = next;
    projection.snapshot(DB, [schema, ...rowFrames(listed)]);
    projection.next([
      ...rowFrames(removed).map((frame) => ({ op: "remove" as const, key: mobileDatabaseFrameKey(frame) })),
      ...rowFrames(listed).map((frame) => ({ op: "upsert" as const, key: mobileDatabaseFrameKey(frame), frame })),
    ]);
  };
  return {
    ...d,
    projection,
    model,
    /** Publishes a source projection batch that removes the rows. */
    async remove(...gone: string[]) {
      change(
        listed.filter((id) => !gone.includes(id)),
        gone,
      );
      expect(await model.refresh(selection)).toBe("current");
    },
    /** Publishes a source projection batch that lists the rows again. */
    async upsert(...again: string[]) {
      change([...again, ...listed.filter((id) => !again.includes(id))], []);
      expect(await model.refresh(selection)).toBe("current");
    },
    readable: async (id: string) => (await d.replica.read(`SELECT 1 ${readableRows} AND r.subject = ?`, [id])).length > 0,
    serverText: () => scanReplica(d.replica, [SERVER]),
    searchEntries: (id: string) =>
      d.replica.read<{ source: string }>("SELECT source FROM replica_search_entries WHERE page_id = ? AND source <> 'catalog'", [id]),
  };
}

/**
 * Every file under `root` whose raw bytes hold `needle`, as it is on disk now: no write or checkpoint first (unlike
 * `scanFiles`), so only a log scrub already paid empties the write-ahead log.
 */
export async function filesNow(root: string, needle: string): Promise<string[]> {
  const pattern = Buffer.from(needle);
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && (await readFile(path)).includes(pattern)) found.push(entry.name);
    }
  };
  await walk(root);
  return found.sort();
}

/**
 * Row `id` as a page created on this iPad, its create applied, with its draft: `own` rows start without a body on the
 * server. `save` types through the app's own path, one save per value, as `LocalDocument` does. With `database` null,
 * the draft of a page of the catalog's own, which the caller lists.
 */
export async function draftRow(d: Awaited<ReturnType<typeof rowsDevice>>, id = "own", database: string | null = DB) {
  if (id === "own" && database !== null) await d.upsert(id);
  await d.replica.write((tx) =>
    tx.run(
      { table: "document_drafts", key: id },
      "INSERT INTO document_drafts(page_id, create_id, session, generation, database_id) VALUES (?, 'create-' || ?, ?, ?, ?)",
      [id, id, d.session(), d.generation(), database],
    ),
  );
  d.drafts.retain(id);
  return {
    read: () => d.drafts.read(id),
    text: async () => (await d.drafts.read(id))?.text,
    async save(...values: string[]) {
      let base = (await d.drafts.read(id))?.base;
      for (const value of values) base = await d.drafts.save(id, value, base);
    },
  };
}

/** Queues this iPad's request to trash page `id`, as the outbox holds it; the function returned has it refused. */
export async function requestTrash(d: Pick<Device, "replica" | "session" | "generation">, id: string) {
  const command = { id: `trash-${id}`, type: "page.trash", payload: { id }, base: {}, dependsOn: [] };
  await d.replica.write((tx) =>
    tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(id, session, generation, command, effect, state, base_values, review_values) VALUES (?, ?, ?, ?, '{}', 'queued', '{}', '{}')",
      [command.id, d.session(), d.generation(), JSON.stringify(command)],
    ),
  );
  const receipt = JSON.stringify({ outcome: "refused", reason: "no_permission" });
  return () => d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET receipt = ? WHERE id = ?", [receipt, command.id]));
}
