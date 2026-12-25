// Writes the replica in this folder with the code of an older commit, for the upgrade test beside it (README.md).
// Skipped unless NIBLOFT_WRITE_OLD_REPLICA names an empty output folder.
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { it } from "vitest";
import * as Y from "yjs";
import { CaptureQueue } from "../../../src/capture/queue";
import { appendDocumentEdit, setHeadBlock } from "../../../src/document/edit/journal";
import { indexableDocument } from "../../../src/search/document";
import { indexDocumentEntries } from "../../../src/search/indexing";
import type { Task, WriteTransaction } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { body, catalog, generation, identity, page } from "../fixtures";

const out = process.env.NIBLOFT_WRITE_OLD_REPLICA;

// As a download stores a Document: its body, then its passages and links, in one transaction.
function* saveBody(tx: WriteTransaction, id: string, bytes: Uint8Array): Task<void> {
  yield* tx.run(
    { table: "download_pages", key: id },
    "INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)",
    [id, generation, bytes],
  );
  const { passages, targets } = indexableDocument(bytes);
  yield* indexAtRecordedCommit(tx, id, passages, targets);
}
// The signatures at the recorded commit (README.md), which is the only code this file runs with.
const appendAtRecordedCommit = appendDocumentEdit as unknown as (
  tx: WriteTransaction,
  entry: { pageId: string; operationId: string; session: string; generation: string; update: Uint8Array; typed: string },
) => Task<void>;
const indexAtRecordedCommit = indexDocumentEntries as unknown as (
  tx: WriteTransaction,
  pageId: string,
  passages: unknown,
  targets: readonly string[],
) => Task<void>;

function linked(text: string, target: string, title: string) {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment("default");
  const paragraph = new Y.XmlElement("paragraph");
  fragment.insert(0, [paragraph]);
  paragraph.setAttribute("blockId", "block-0");
  const link = new Y.XmlElement("pageMention");
  link.setAttribute("pageId", target);
  link.setAttribute("title", title);
  paragraph.insert(0, [new Y.XmlText(text + " "), link]);
  const bytes = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return bytes;
}

it.runIf(out)("writes an old replica", async () => {
  const root = join(out!, "root");
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  const pages = Array.from({ length: 24 }, (_, i) => ({ ...page("pg" + String(i).padStart(2, "0")), title: `Legacy title ${i} Straße Café` }));
  await catalog(replica, [...pages, { ...page("target"), title: "Visible target" }]);
  for (const { id } of pages.slice(0, 16)) await replica.write((tx) => saveBody(tx, id, body(`Legacy body ${id} Kaffeehäuser`, "Second paragraph")));
  await replica.write((tx) => saveBody(tx, "pg20", linked("Links to", "target", "Saved target name")));
  await replica.write((tx) => saveBody(tx, "pg21", linked("Links to", "unknown", "Hidden target name")));
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(id, command, effect, generation, session, state) VALUES ('queued', '{\"type\":\"rename\"}', '{}', ?, 'session', 'queued')",
      [generation],
    );
    // An unsent Document edit: its journal row and its update bytes, and a page whose sending is held back.
    yield* appendAtRecordedCommit(tx, { pageId: "pg01", operationId: "unsent", session: "session", generation, update: Uint8Array.of(0, 0), typed: "" });
    yield* setHeadBlock(tx, "pg02", generation, "locked", null);
  });
  await new CaptureQueue(replica).confirm({ text: "Unsent capture" }, "capture");
  await replica.close();
  // Every file of the account folder, compressed: the database is mostly empty pages.
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = relative(root, join(entry.parentPath, entry.name));
    await writeFile(join(out!, path.replaceAll("/", "__") + ".gz"), gzipSync(await readFile(join(root, path)), { level: 9 }));
  }
});
