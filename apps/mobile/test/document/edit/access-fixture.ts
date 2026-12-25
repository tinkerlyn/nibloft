import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import { readPendingRows } from "../../../src/document/edit/journal";
import type { SendContext } from "../../../src/document/edit/send";
import type { Replica } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { readCatalogState, readFrames, replaceCatalog } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { FakeServer } from "./fake-server";
import { untold } from "./record-fixture";

/** The iPad replica, catalog and update route that the access, reconciliation and draft tests share. */

export const RESTORED = "c".repeat(32);
export const START = 1_800_000_000_000;

/** Publishes a live revision proof for the exact resource through the sync engine. */
export async function recheckDocumentGrant(
  replica: Replica, frame: { id: string; workspaceId: string; parentId: string | null }, transport: Partial<SyncTransport> = {},
) {
  const [catalog, frames] = await replica.readSnapshot(function* (tx) {
    return [yield* readCatalogState(tx), yield* readFrames(tx)] as const;
  });
  const { session, watermark } = catalog!;
  const active = Object.assign(transport, {
    session: async () => session,
    snapshot: async () => ({ entries: frames, watermark, nextCursor: null }),
    changes: async () => ({
      changes: [],
      watermark,
      cursor: { stream: "catalog", generation: watermark.incarnation, position: watermark.seq },
      more: false,
      fingerprintVersion: 1,
    }),
    revisions: async (id) => {
      expect(id).toBe(frame.id);
      return {
        id,
        incarnation: watermark.incarnation,
        revision: "r",
        fields: {
          location: { revision: "r", value: { parentId: frame.parentId, workspaceId: frame.workspaceId } },
          lifecycle: { revision: "r", value: null },
          pageType: { revision: "r", value: "document" },
        },
      };
    },
    commands: async () => ({ incarnation: watermark.incarnation, outcomes: [] }),
  } satisfies SyncTransport);
  const engine = SyncEngine.open(replica, {
    transport: active,
    randomBytes,
    now: () => Date.now(),
    digest: async (value) => createHash("sha256").update(value).digest(),
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
}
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

/**
 * The catalog of an account whose pages are under Home, as the server sends it: their workspace has no space frame and
 * shows only through the Home page.
 */
export const HOME = "home";
export const homeFrames = [page(HOME)];

export const trashed = (id: string) => ({ id, workspaceId: "w", pageType: null, title: id, icon: null, deletedAt: "2027-01-15T10:00:00.000Z" });

/**
 * One iPad replica with its drafts and sender, a fake update route, and a catalog the test publishes: its session,
 * restore generation, pages and trash list. `register: false` leaves out the app's unsent-work registrations, as the
 * storage layer's own tests do. `team`: the pages are in a shared space instead of under the account's Home.
 */
/** `strict`: discovery advertises strict updates, so the sender may send them; each request notes whether it was strict. */
export async function device(pages: PageFrame[] = [page("p")], options: { register?: boolean; team?: boolean; strict?: boolean } = {}) {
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
  const { team } = options;
  const scope = team ? [space()] : homeFrames;
  async function publish(frames: PageFrame[], options: { trash?: string[]; session?: string; generation?: string; more?: boolean } = {}) {
    session = options.session ?? session;
    catalogGeneration = options.generation ?? catalogGeneration;
    const list = [
      {
        type: "sidebar",
        hidden: [],
        homePageId: team ? null : HOME,
        inboxPageId: null,
        captureTargetPageId: null,
        trash: { pages: (options.trash ?? []).map(trashed), more: options.more ?? false },
      },
      ...scope,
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
      snapshot: async (pageId, _generation, _vector, beforeSend) => {
        const guard = await beforeSend?.();
        const start = async () => {
          snapshots.push(pageId);
          const failure = snapshotFailure(pageId);
          if (failure) throw failure;
          return server.snapshot(pageId);
        };
        return guard ? guard(start) : start();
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
    type: (update: Uint8Array, typed: string, pageId = "p") =>
      drafts.journal.queue({ pageId, session, generation: catalogGeneration, update, typed, record: untold(typed) }),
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
