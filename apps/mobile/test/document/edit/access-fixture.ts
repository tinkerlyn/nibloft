import { randomBytes } from "node:crypto";
import { afterEach } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import { readPendingRows } from "../../../src/document/edit/journal";
import type { SendContext } from "../../../src/document/edit/send";
import { ReplicaManager } from "../../../src/storage/manager";
import { replaceCatalog } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { FakeServer } from "./fake-server";

/** The iPad replica, catalog and update route that the access, reconciliation and draft tests share. */

export const RESTORED = "c".repeat(32);
export const START = 1_800_000_000_000;
export const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

type Catalog = Parameters<typeof replaceCatalog>[3];

/** A Yjs editing document that hands out the update of each change it makes itself. */
export function author() {
  const doc = new Doc();
  cleanup.push(async () => doc.destroy());
  const updates: Uint8Array[] = [];
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "remote") updates.push(update);
  });
  const fragment = doc.getXmlFragment("default");
  const paragraph = (text: string) => {
    const element = new XmlElement("paragraph");
    element.insert(0, [new XmlText(text)]);
    return element;
  };
  const textAt = (index: number | string) =>
    (
      fragment.get(
        typeof index === "number" ? index : fragment.toArray().findIndex((block) => block.toString() === `<paragraph>${index}</paragraph>`),
      ) as XmlElement
    ).get(0) as XmlText;
  return {
    append(text: string) {
      fragment.push([paragraph(text)]);
      return updates.pop()!;
    },
    prepend(text: string) {
      fragment.insert(0, [paragraph(text)]);
      return updates.pop()!;
    },
    /** Adds text at the end of the paragraph at `index`, or of the paragraph that holds just that text. */
    extend(index: number | string, text: string) {
      const target = textAt(index);
      target.insert(target.length, text);
      return updates.pop()!;
    },
    /** Deletes the text of the paragraph that holds just `text`. */
    erase(text: string) {
      textAt(text).delete(0, text.length);
      return updates.pop()!;
    },
    /** Enter after `offset` characters: the tail of the paragraph moves into a new paragraph, as new items. */
    split(index: number, offset: number) {
      doc.transact(() => {
        const target = textAt(index);
        const tail = target.toString().slice(offset);
        target.delete(offset, tail.length);
        fragment.insert(index + 1, [paragraph(tail)]);
      });
      return updates.pop()!;
    },
    receive(update: Uint8Array) {
      applyUpdate(doc, update, "remote");
    },
    state: () => encodeStateAsUpdate(doc),
    text: () => fragment.toString(),
  };
}

export const trashed = (id: string) => ({ id, workspaceId: "w", pageType: null, title: id, icon: null, deletedAt: "2027-01-15T10:00:00.000Z" });

/**
 * One iPad replica with its drafts and sender, a fake update route, and a catalog the test publishes: its session,
 * restore generation, pages and trash list. `register: false` leaves out the app's unsent-work registrations, as the
 * storage layer's own tests do.
 */
/** `strict`: discovery advertises strict updates, so the sender may send them; each request notes whether it was strict. */
export async function device(pages: PageFrame[] = [page("p")], options: { register?: boolean; strict?: boolean } = {}) {
  const root = makeTestTempDir("nibloft-access-");
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  if (options.register !== false) {
    // As sync/native.ts registers them.
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
  }
  const replica = await manager.open(identity);
  cleanup.push(() => replica.close().catch(() => undefined));
  let real = START;
  let mono = 1_000;
  const newId = () => uuid7(randomBytes(16), real);
  const server = new FakeServer(() => real);
  cleanup.push(async () => server.destroy());
  let seq = 1;
  let session = "session";
  let catalogGeneration = generation;
  async function publish(frames: PageFrame[], options: { trash?: string[]; session?: string; generation?: string; more?: boolean } = {}) {
    session = options.session ?? session;
    catalogGeneration = options.generation ?? catalogGeneration;
    const list = [
      {
        type: "sidebar",
        hidden: [],
        homePageId: null,
        inboxPageId: null,
        captureTargetPageId: null,
        trash: { pages: (options.trash ?? []).map(trashed), more: options.more ?? false },
      },
      space(),
      ...frames,
    ] as Catalog;
    seq++;
    await replaceCatalog(replica, session, { incarnation: catalogGeneration, seq: String(seq), frameCount: list.length, proof: "x".repeat(43) }, list, real);
  }
  await publish(pages);
  const drafts = new DocumentDrafts(
    replica,
    () => true,
    newId,
    () => true,
    () => real,
    () => mono,
  );
  const requests: { pageId: string; generation: string; ids: string[]; strict?: true }[] = [];
  /** The pages whose snapshot was asked for, in order. */
  const snapshots: string[] = [];
  let lost = 0;
  let refuse: (pageId: string) => Error | undefined = () => undefined;
  let refresh = async () => {};
  let snapshotFailure: (pageId: string) => Error | undefined = () => undefined;
  const context: SendContext = {
    wire: {
      send: async (pageId, wireGeneration, updates, beforeSend, strict = false) => {
        const guard = await beforeSend();
        const start = async () => {
          requests.push({ pageId, generation: wireGeneration, ids: updates.map(({ id }) => id), ...(strict ? { strict: true as const } : {}) });
          const refusal = refuse(pageId);
          if (refusal) throw refusal;
          server.handle(pageId, wireGeneration, updates, strict);
          if (lost > 0) {
            lost--;
            throw new ConnectionError("timeout", { delivery: "unknown" });
          }
        };
        await (guard ? guard(start) : start());
      },
      snapshot: async (pageId) => {
        snapshots.push(pageId);
        const failure = snapshotFailure(pageId);
        if (failure) throw failure;
        return server.snapshot(pageId);
      },
    },
    online: () => true,
    refresh: () => refresh(),
    strict: () => options.strict === true,
  };
  return {
    root,
    manager,
    replica,
    server,
    drafts,
    requests,
    snapshots,
    newId,
    publish,
    session: () => session,
    generation: () => catalogGeneration,
    /** Queues an editor row typed into the page in the catalog's current session and generation. */
    type: (update: Uint8Array, typed: string, pageId = "p") => drafts.journal.queue({ pageId, session, generation: catalogGeneration, update, typed }),
    /** Lets time pass, then runs one sending pass. */
    async flush(ms = 61_000) {
      real += ms;
      mono += ms;
      await drafts.journal.settled();
      await drafts.sender.flush(context);
    },
    loseReplies: (count = 1) => {
      lost = count;
    },
    refuseWith: (value: typeof refuse) => {
      refuse = value;
    },
    onRefresh: (value: typeof refresh) => {
      refresh = value;
    },
    /** Makes the snapshot route fail with the error returned, while it returns one. */
    failSnapshots: (value: typeof snapshotFailure) => {
      snapshotFailure = value;
    },
    /** Stores a downloaded body for the page, in the catalog's current restore generation unless another is given. */
    download: (body: Uint8Array, pageId = "p", bodyGeneration = catalogGeneration) =>
      replica.write((tx) =>
        tx.run(
          { table: "download_pages", key: pageId },
          `INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, 'v1', ?)
           ON CONFLICT(page_id) DO UPDATE SET body = excluded.body, generation = excluded.generation`,
          [pageId, bodyGeneration, body],
        ),
      ),
    rows: (pageId = "p") => replica.readSnapshot((tx) => readPendingRows(tx, pageId)),
    recovered: (pageId = "p") => replica.readSnapshot((tx) => readRecoveredText(tx, pageId)),
    head: async (pageId = "p") =>
      (await replica.read<{ blocked: string | null }>("SELECT blocked FROM document_heads WHERE page_id = ?", [pageId]))[0]?.blocked,
    sidebarRecovery: async () => (await readSidebarSnapshot(replica)).tree.documentRecovery ?? [],
  };
}
export type Device = Awaited<ReturnType<typeof device>>;

/** The plain text of an update in a recovery export. */
export function exportedText(entry: { updateBase64url: string }) {
  const doc = new Doc();
  try {
    applyUpdate(doc, Buffer.from(entry.updateBase64url, "base64url"));
    return doc
      .getXmlFragment("default")
      .toArray()
      .map((block) => ((block as XmlElement).get(0) as XmlText | undefined)?.toString() ?? "")
      .join("\n");
  } finally {
    doc.destroy();
  }
}
