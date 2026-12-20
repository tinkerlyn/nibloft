import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { indexableDocument } from "../../src/search/document";
import { indexDocumentEntries } from "../../src/search/indexing";
import type { Replica, Task, WriteTransaction } from "../../src/storage";
import type { SqlDriver } from "../../src/storage/driver";
import { ReplicaManager } from "../../src/storage/manager";
import type { Migration } from "../../src/storage/migrations";
import { replaceCatalog } from "../../src/sync/catalog";
import { generation, identity, now } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

export { generation, identity, now, page } from "../downloads/fixtures";

export async function searchFixture(driver: SqlDriver = nodeSql, migrations?: readonly Migration[]) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-r05-"));
  const files = nodeFiles(root);
  const manager = new ReplicaManager(driver, files, migrations);
  let replica = await manager.open(identity);
  return {
    root,
    files,
    manager,
    replica,
    async reopen() {
      await replica.close();
      replica = await new ReplicaManager(driver, files).open(identity);
      return replica;
    },
    async close() {
      await replica.close();
      await removeTestTempDir(root);
    },
  };
}

export const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: "inbox", captureTargetPageId: "target" } as const;

export function catalog(replica: Replica, entries: Parameters<typeof replaceCatalog>[3], incarnation = generation) {
  const frames = [{ ...sidebar, hidden: [] }, ...entries];
  return replaceCatalog(replica, "session", { incarnation, seq: "1", frameCount: frames.length, proof: "x".repeat(43) }, frames, now);
}

export function body(...paragraphs: string[]) {
  const doc = new Y.Doc();
  try {
    const fragment = doc.getXmlFragment("default");
    for (const [i, text] of paragraphs.entries()) {
      const node = new Y.XmlElement("paragraph");
      fragment.insert(i, [node]);
      node.setAttribute("blockId", "block-" + i);
      node.insert(0, [new Y.XmlText(text)]);
    }
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

export function* saveBody(tx: WriteTransaction, id: string, bytes: Uint8Array, incarnation = generation): Task<void> {
  yield* tx.run(
    { table: "download_pages", key: id },
    `INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, '1', ?)
     ON CONFLICT(page_id) DO UPDATE SET generation = excluded.generation, body = excluded.body, reason = NULL`,
    [id, incarnation, bytes],
  );
  // Discovery links are left to their own tests (older replica layouts have no table for them).
  yield* indexDocumentEntries(tx, id, { ...indexableDocument(bytes), targets: undefined });
}

/** Fail after the Nth writer statement, including a lost response after COMMIT. */
export function writeFault() {
  let remaining = 0;
  let writing = false;
  function step() {
    if (remaining > 0 && --remaining === 0) throw new Error("SQLITE_IOERR: injected interruption");
  }
  const driver: SqlDriver = {
    ...nodeSql,
    async open(directory) {
      const db = await nodeSql.open(directory);
      return {
        ...db,
        async exec(sql) {
          await db.exec(sql);
          if (sql === "BEGIN IMMEDIATE") writing = true;
          if (!writing) return;
          if (sql === "ROLLBACK" || sql === "COMMIT") writing = false;
          if (sql === "COMMIT") step();
        },
        async run(sql, args) {
          const result = await db.run(sql, args);
          if (writing) step();
          return result;
        },
      };
    },
  };
  return {
    driver,
    interruptAfter: (steps: number) => {
      remaining = steps;
    },
  };
}
