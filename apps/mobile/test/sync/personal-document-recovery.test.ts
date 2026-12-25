import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { apiError } from "../../src/connection/errors";
import { DatabaseReplica } from "../../src/database/model/replica";
import { DocumentDrafts, seedDocument } from "../../src/document/drafts";
import { readPendingRows } from "../../src/document/edit/journal";
import { personalDocumentsForSignOut } from "../../src/policy/document-access";
import { RECOVERED_TEXT, recoveryUpdate } from "../../src/document/edit/access";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { base64url, readFrames } from "../../src/sync/catalog";
import { uuid7 } from "../../src/sync/outbox";
import { fakeProjection, selection } from "../database/fixture";
import { refuse } from "../document/edit/fake-server";
import { untold } from "../document/edit/record-fixture";
import { rowFrames, schema } from "../document/edit/row-fixture";
import { nodeFiles, nodeSql } from "../storage/node-driver";

/**
 * Document edits whose page went away, moved or was granted again, over the catalog a server really sends: the hidden
 * `account` workspace never has a space frame and shows only through Home, and the starter "Personal" space is an
 * ordinary `shared` space that only `ownedByCurrentAccount` on its live policy tells from a team's.
 */

type Page = Extract<MobileCatalogEntry, { type: "page" }>;
type Space = Extract<MobileCatalogEntry, { type: "space" }>;
type Proof = Awaited<ReturnType<SyncTransport["revisions"]>>;

const generation = "a".repeat(32);
const session = "device-session";
const identity = { canonicalOrigin: "https://nibloft.example.test", instanceId: "b".repeat(32), accountId: "account" };
const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const SERVER_TEXT = "Words already on the server";

const space = (id: string, order: number): Space => ({ type: "space", id, name: id, kind: "shared", icon: null, role: "owner", order });
const starter = space("starter-space", 0);
const studio = space("studio-space", 1);
const team = space("team-space", 2);
const page = (id: string, workspaceId: string, rest: Partial<Page> = {}): Page => ({
  type: "page",
  id,
  workspaceId,
  kind: "page",
  pageType: "document",
  title: id,
  role: "full",
  position: 0,
  icon: null,
  parentId: null,
  tree: { section: "space", parentId: null, createdAt: START, spaceRow: 1, sharedGrant: null },
  ...rest,
});
const home = page("home", "account-space", { tree: null });
const homeNote = page("home-note", "account-space", { parentId: home.id, tree: null });
const starterNote = page("starter-note", starter.id);
const teamNote = page("team-note", team.id);
const sidebar = (homePageId: string | null, trashed: readonly Page[] = []): MobileCatalogEntry => ({
  type: "sidebar",
  hidden: [],
  homePageId,
  inboxPageId: null,
  captureTargetPageId: null,
  trash: {
    pages: trashed.map(({ id, workspaceId, title }) => ({ id, workspaceId, title, pageType: "document", icon: null, deletedAt: "2027-01-15T10:00:00.000Z" })),
    more: false,
  },
});
const member: MobileCatalogEntry[] = [sidebar(home.id), starter, studio, team, home, homeNote, starterNote, teamNote];
const without = (entries: readonly MobileCatalogEntry[], ...pages: readonly Page[]) =>
  entries.filter((entry) => entry.type !== "page" || !pages.some(({ id }) => id === entry.id));
const replaced = (entries: readonly MobileCatalogEntry[], next: Page) => [...without(entries, next), next];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** The part of the server these tests need: the catalog, live policies and the revision proof an editor can read. */
function server(entries: MobileCatalogEntry[]) {
  const state = {
    entries,
    seq: 1,
    now: START,
    guest: false,
    /** Spaces whose policy confirms that this account owns them. The team's owner role never does. */
    owned: new Set([starter.id, studio.id]),
    /** Send the next catalog change as a delta, or make the iPad take a new snapshot. */
    delta: false,
    /** Refuse the next snapshot's second page, as the server does when a grant changed under it. */
    grantsChanged: false,
    proof: (id: string): Proof => {
      const target = state.entries.find((entry): entry is Page => entry.type === "page" && entry.id === id);
      if (!target || (target.role !== "full" && target.role !== "editor")) throw apiError(404, { error: "not_found" });
      return proofOf(target);
    },
  };
  const watermark = () => ({ incarnation: generation, seq: String(state.seq), frameCount: state.entries.length, proof: "p".repeat(43) });
  const proofs = vi.fn<SyncTransport["revisions"]>(async (id) => state.proof(id));
  const transport = (frames: () => Promise<MobileCatalogEntry[]>): SyncTransport => ({
    session: async () => session,
    snapshot: async (cursor) => {
      if (state.grantsChanged && !cursor) return { entries: state.entries.slice(0, 1), watermark: watermark(), nextCursor: "next" };
      if (cursor) {
        state.grantsChanged = false;
        throw apiError(409, { error: "catalog_reset", reason: "grants_changed" });
      }
      return { entries: state.entries, watermark: watermark(), nextCursor: null };
    },
    changes: async (input) => {
      const at = "cursor" in input ? input.cursor.position : input.watermark.seq;
      const reply = {
        cursor: { stream: "catalog", generation, position: String(state.seq) },
        watermark: watermark(),
        more: false,
        fingerprintVersion: 1,
      } as const;
      if (at === String(state.seq)) return { ...reply, changes: [] };
      if (!state.delta) throw apiError(409, { error: "catalog_changes_reset", reason: "cursor_pruned" });
      const before = await frames();
      const after = new Set(state.entries.map((entry) => JSON.stringify(entry)));
      const mask = new Uint8Array(Math.ceil(before.length / 8));
      before.forEach((entry, index) => {
        if (!after.has(JSON.stringify(entry))) mask[index >> 3]! |= 1 << (index % 8);
      });
      const known = new Set(before.map((entry) => JSON.stringify(entry)));
      const upserts = state.entries.filter((entry) => !known.has(JSON.stringify(entry)));
      return { ...reply, changes: [{ type: "remove", mask: base64url(mask) }, ...upserts.map((entry) => ({ type: "upsert", entry }) as const)] };
    },
    revisions: proofs,
    commands: async () => ({ incarnation: generation, outcomes: [] }),
    clientPolicy: async (_session, workspaceId, _signal, observe) => {
      if (state.guest) throw apiError(403, { error: "guest_forbidden" });
      if (workspaceId !== undefined && !state.entries.some((entry) => entry.type === "space" && entry.id === workspaceId)) {
        throw apiError(404, { error: "not_found" });
      }
      observe?.({ mode: "enabled", serverTime: String(state.now), authorizedUntil: String(state.now + HOUR) });
      return {
        revision: 1,
        instanceRevision: 1,
        limits: {},
        features: {},
        storage: null,
        ...(workspaceId !== undefined && state.owned.has(workspaceId) && { ownedByCurrentAccount: true }),
      };
    },
    policyClock: () => ({ bootId: "boot", elapsedMs: state.now - START, wallMs: state.now }),
  });
  return {
    state,
    proofs,
    transport,
    publish(entries: MobileCatalogEntry[], how: { delta?: boolean; grantsChanged?: boolean } = {}) {
      Object.assign(state, { entries, seq: state.seq + 1, delta: !!how.delta, grantsChanged: !!how.grantsChanged });
    },
  };
}

const proofOf = ({ id, parentId, workspaceId, pageType }: Page): Proof => ({
  id,
  incarnation: generation,
  revision: "r",
  fields: {
    location: { revision: "r", value: { parentId, workspaceId } },
    lifecycle: { revision: "r", value: null },
    pageType: { revision: "r", value: pageType ?? "document" },
  },
});

/** One iPad signed in to the server, synced once. */
async function ipad(cloud: ReturnType<typeof server>) {
  const root = makeTestTempDir("nibloft-personal-document-");
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const launch = async () => {
    const replica = await manager.open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    const engine = SyncEngine.open(replica, {
      transport: cloud.transport(() => replica.readSnapshot(readFrames)),
      randomBytes,
      now: () => cloud.state.now,
      digest: async (value) => createHash("sha256").update(value).digest(),
    });
    // As sync/native.ts opens an account.
    await engine.checkPolicyDeadlines();
    const drafts = new DocumentDrafts(
      replica,
      () => true,
      () => uuid7(randomBytes(16), cloud.state.now),
      () => true,
      () => cloud.state.now,
      () => cloud.state.now - START,
    );
    return { replica, engine, drafts };
  };
  let app = await launch();
  const sync = async (times = 1) => {
    for (; times > 0; times--) {
      expect(await app.engine.sync()).toEqual({ phase: "idle" });
      cloud.state.now += 1_000;
    }
  };
  await sync();
  const sent: { pageId: string; id: string; bytes: Uint8Array }[] = [];
  return {
    manager,
    sync,
    sent,
    get replica() {
      return app.replica;
    },
    get engine() {
      return app.engine;
    },
    get drafts() {
      return app.drafts;
    },
    async restart() {
      await app.replica.close();
      app = await launch();
    },
    /** Stays offline past the last confirmed deadline. */
    async expire() {
      cloud.state.now += 2 * HOUR;
      await app.engine.checkPolicyDeadlines();
    },
    /** Types into a downloaded page. The update carries the server's text too, as a structural edit's can. */
    async type(pageId: string, typed: string, update = recoveryUpdate(SERVER_TEXT + typed)) {
      const operationId = await app.drafts.journal.queue({ pageId, session, generation, update, typed, record: untold(typed) });
      return { operationId, update };
    },
    /** The unsent rows as stored, locked or not. */
    stored: (pageId: string) =>
      app.replica.read<{ operation_id: string; bytes: Uint8Array; typed: string }>(
        `SELECT u.operation_id, u.bytes, e.typed FROM document_updates u JOIN document_edits e USING (page_id, operation_id)
         WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
        [pageId],
      ),
    recoveryBytes: (pageId: string) => app.replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM sync_detached_updates WHERE page_id = ?", [pageId]),
    locked: async () => (await app.replica.read<{ page_id: string }>("SELECT page_id FROM document_edit_holds ORDER BY page_id")).map(({ page_id }) => page_id),
    /** The rows the editor and the sender can read. */
    readable: (pageId: string) => app.replica.readSnapshot((tx) => readPendingRows(tx, pageId)),
    async flush(refusal?: string) {
      cloud.state.now += 61_000;
      await app.drafts.sender.flush({
        online: () => true,
        wire: {
          send: async (pageId, _generation, updates, beforeSend) => {
            const guard = await beforeSend();
            const send = async () => {
              if (refusal) throw refuse(409, refusal);
              for (const { id, update } of updates) sent.push({ pageId, id, bytes: new Uint8Array(Buffer.from(update, "base64url")) });
            };
            await (guard ? guard(send) : send());
          },
          // An empty page: the server holds nothing the typing could build on.
          snapshot: async () => {
            const doc = new Doc();
            try {
              return { update: encodeStateAsUpdate(doc), stateVector: encodeStateVector(doc) };
            } finally {
              doc.destroy();
            }
          },
        },
      });
    },
  };
}
type Ipad = Awaited<ReturnType<typeof ipad>>;

/** Signs out as sync/native.ts does and returns what the person can do with their unsent work. */
async function signOut(device: Ipad) {
  let intent: RecoveryIntent | null = null;
  const recovery = new AccountRecovery(device.manager, identity, {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
  device.engine.freeze(true);
  try {
    await recovery.begin("sign_out", device.replica);
  } finally {
    device.engine.endPolicySession();
  }
  const finished = await recovery.finish();
  const share = vi.fn(async (_content: string) => true);
  return { finished, recovery, share, shared: () => share.mock.calls.flatMap(([content]) => exported(content)) };
}

/** Pages and their plain text in a recovery export. */
function exported(content: string) {
  const { documentUpdates } = JSON.parse(content.slice(content.indexOf("{"))) as { documentUpdates: { pageId: string; updateBase64url: string }[] };
  return documentUpdates.map(({ pageId, updateBase64url }) => {
    const doc = new Doc();
    try {
      applyUpdate(doc, Buffer.from(updateBase64url, "base64url"));
      const blocks = doc.getXmlFragment("default").toArray() as XmlElement[];
      return { pageId, text: blocks.map((block) => (block.get(0) as XmlText | undefined)?.toString() ?? "").join("\n") };
    } finally {
      doc.destroy();
    }
  });
}

async function expectUntouchedAndLocked(device: Ipad, pageId: string, original: { operationId: string; update: Uint8Array }, typed: string) {
  expect(await device.locked()).toContain(pageId);
  expect(await device.stored(pageId)).toEqual([{ operation_id: original.operationId, bytes: original.update, typed }]);
  expect(await device.recoveryBytes(pageId)).toEqual([]);
  // Nothing to view or copy, nothing to discard, nothing to send.
  expect(await device.drafts.read(pageId)).toBeUndefined();
  expect(await device.readable(pageId)).toEqual([]);
  await expect(device.drafts.discard(pageId)).rejects.toMatchObject({ code: "forbidden" });
  await device.flush();
  expect(device.sent.filter((row) => row.pageId === pageId)).toEqual([]);
}

async function expectReleasedAndSent(device: Ipad, pageId: string, original: { operationId: string; update: Uint8Array }, typed: string) {
  expect(await device.locked()).not.toContain(pageId);
  expect(await device.stored(pageId)).toEqual([{ operation_id: original.operationId, bytes: original.update, typed }]);
  expect(await device.readable(pageId)).toMatchObject([{ operationId: original.operationId, bytes: original.update, typed }]);
  await device.flush();
  expect(device.sent.filter((row) => row.pageId === pageId)).toEqual([{ pageId, id: original.operationId, bytes: original.update }]);
}

describe("personal work whose page was deleted on the web", () => {
  it.each([
    { when: "the last deadline elapsed and a cold restart", interrupt: async (device: Ipad) => { await device.expire(); await device.restart(); } },
    { when: "the last deadline elapsed in a running app", interrupt: (device: Ipad) => device.expire() },
  ])("offers recovery text of a page under Home again once deadlines are confirmed after $when", async ({ interrupt }) => {
    const cloud = server(member);
    const device = await ipad(cloud);
    await device.type(homeNote.id, "My unsent words");
    cloud.publish(without(member, homeNote));
    await device.sync();
    const before = await device.recoveryBytes(homeNote.id);
    expect(before).toHaveLength(1);
    expect(await device.drafts.read(homeNote.id)).toMatchObject({ text: "My unsent words", recovered: true });

    await interrupt(device);
    // Until the server confirms a new deadline, nothing is offered.
    expect(await device.drafts.read(homeNote.id)).toBeUndefined();
    await device.sync(2);

    expect(await device.recoveryBytes(homeNote.id)).toEqual(before);
    expect(await device.locked()).toEqual([]);
    expect(await device.drafts.read(homeNote.id)).toMatchObject({ text: "My unsent words", recovered: true });
    await device.drafts.discard(homeNote.id);
    expect(await device.recoveryBytes(homeNote.id)).toEqual([]);
  });

  /** Types in the starter space, then deletes the page for good on the web. */
  async function deletedStarterNote({ delta, trashFirst }: { delta: boolean; trashFirst: boolean }) {
    const cloud = server(member);
    const device = await ipad(cloud);
    const typed = "My unsent words";
    const original = await device.type(starterNote.id, typed);
    const gone = without(member, starterNote);
    if (trashFirst) {
      cloud.publish([sidebar(home.id, [starterNote]), ...gone.slice(1)]);
      await device.sync();
      expect(await device.stored(starterNote.id)).toEqual([{ operation_id: original.operationId, bytes: original.update, typed }]);
    }
    cloud.publish(gone, { delta });
    await device.sync(2);
    return { device, typed };
  }
  const deletions = [
    { how: "with a new snapshot", delta: false, trashFirst: false },
    { how: "with a delta", delta: true, trashFirst: false },
    { how: "after the iPad saw it in the trash", delta: false, trashFirst: true },
  ];

  it.each(deletions)("offers typing from the confirmed starter space as recovery text, the deletion seen $how", async (seen) => {
    const { device, typed } = await deletedStarterNote(seen);
    expect(await device.locked()).toEqual([]);
    expect(await device.drafts.read(starterNote.id)).toMatchObject({ text: typed, recovered: true });
  });

  it.each(deletions)("exports typing from the confirmed starter space and completes sign-out, the deletion seen $how", async (seen) => {
    const { device, typed } = await deletedStarterNote(seen);
    const { finished, recovery, share, shared } = await signOut(device);
    expect(finished).toBe(false);
    expect(await recovery.export(share, String)).toBe(true);
    // Only what the person typed: the update's copy of the server's text stays out.
    expect(shared()).toEqual([{ pageId: starterNote.id, text: typed }]);
    expect(await recovery.getIntent()).toBeNull();
  });

  it.each([
    { where: "a team space", deleted: teamNote, before: [starter.id, studio.id], after: [starter.id, studio.id] },
    // An older server never sends the confirmation.
    { where: "a space never confirmed as personal", deleted: starterNote, before: [], after: [] },
    { where: "a space confirmed as personal only after the typing", deleted: starterNote, before: [], after: [starter.id] },
  ])("keeps typing locked when the page was in $where", async ({ deleted, before, after }) => {
    const cloud = server(member);
    cloud.state.owned = new Set(before);
    const device = await ipad(cloud);
    const original = await device.type(deleted.id, "Unconfirmed words");
    cloud.state.owned = new Set(after);
    cloud.publish(without(member, deleted));
    await device.sync(2);
    await expectUntouchedAndLocked(device, deleted.id, original, "Unconfirmed words");
  });
});

/** Typing inside a paragraph that neither the server nor the iPad holds any more. */
function unplaceable(typed: string) {
  const doc = new Doc();
  try {
    const line = new XmlElement("paragraph");
    doc.getXmlFragment("default").push([line]);
    const vector = encodeStateVector(doc);
    line.insert(0, [new XmlText(typed)]);
    return encodeStateAsUpdate(doc, vector);
  } finally {
    doc.destroy();
  }
}

/** A body of one line, which plain-text editing can hold unless the line is centred. */
function body(text: string, centred = false) {
  const doc = new Doc();
  try {
    const line = new XmlElement("paragraph");
    line.insert(0, [new XmlText(text)]);
    if (centred) line.setAttribute("textAlign", "center");
    doc.getXmlFragment("default").push([line]);
    return encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

const isolated = (device: Ipad, pageId: string) =>
  device.replica.read<{ operation_id: string; personal_recovery: number }>(
    "SELECT operation_id, personal_recovery FROM sync_detached_updates WHERE page_id = ? ORDER BY sequence", [pageId],
  );

/** The page's text stays as it is stored, and nothing offers, exports or discards it. */
async function expectTextLocked(device: Ipad, pageId: string) {
  const bytes = await device.recoveryBytes(pageId);
  expect(bytes).toHaveLength(1);
  expect(await device.locked()).toContain(pageId);
  expect(await device.drafts.read(pageId)).toBeUndefined();
  await expect(device.drafts.discard(pageId)).rejects.toMatchObject({ code: "forbidden" });
  const { recovery, share } = await signOut(device);
  expect(await recovery.export(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
  expect(await device.recoveryBytes(pageId)).toEqual(bytes);
}

type Ending = { how: string; end: (device: Ipad, cloud: ReturnType<typeof server>, gone: MobileCatalogEntry[]) => Promise<unknown> };
/** Ways a page can go while the app runs, after it was closed, or before it is closed. */
const endings: Ending[] = [
  {
    how: "deleted with a delta",
    end: async (device, cloud, gone) => {
      cloud.publish(gone, { delta: true });
      await device.sync(2);
    },
  },
  {
    how: "deleted while the app was closed",
    end: async (device, cloud, gone) => {
      await device.restart();
      cloud.publish(gone);
      await device.sync(2);
    },
  },
  {
    how: "deleted, then opened again after a cold launch",
    end: async (device, cloud, gone) => {
      cloud.publish(gone);
      await device.sync(2);
      await device.restart();
      await device.sync(2);
    },
  },
];

describe("typing that nothing can place", () => {
  /** Types into text no copy holds and has the server refuse it until the sender recovers it as text. */
  async function recoveredAtRefusal(target: Page, typed: string, { owned = [starter.id, studio.id], since = owned }: { owned?: string[]; since?: string[] } = {}) {
    const cloud = server(member);
    cloud.state.owned = new Set(owned);
    const device = await ipad(cloud);
    await device.type(target.id, typed, unplaceable(typed));
    if (since !== owned) {
      cloud.state.owned = new Set(since);
      await device.sync();
    }
    for (let round = 0; round < 3; round++) await device.flush("document_dependencies_missing");
    expect(await device.stored(target.id)).toEqual([]);
    expect(await device.drafts.read(target.id)).toMatchObject({ text: typed, recovered: true, issue: "dependencies" });
    return { cloud, device };
  }

  const own = [{ where: "the starter space", target: starterNote }, { where: "a page under Home", target: homeNote }];

  it.each(own.flatMap((page) => endings.map((ending) => ({ ...page, ...ending }))))("stays the person's to copy, export and discard on $where, $how", async ({ target, end }) => {
    const { cloud, device } = await recoveredAtRefusal(target, "My stranded words");
    await end(device, cloud, without(member, target));
    expect(await device.locked()).toEqual([]);
    expect(await device.drafts.read(target.id)).toMatchObject({ text: "My stranded words", recovered: true, issue: "gone" });
    await device.flush();
    expect(device.sent).toEqual([]);
    await device.drafts.discard(target.id);
    expect(await device.recoveryBytes(target.id)).toEqual([]);
  });

  it.each(own)("is exported and lets sign-out finish on $where", async ({ target }) => {
    const { device } = await recoveredAtRefusal(target, "My stranded words");
    const { recovery, share, shared } = await signOut(device);
    expect(await recovery.export(share, String)).toBe(true);
    expect(shared()).toEqual([{ pageId: target.id, text: "My stranded words" }]);
    expect(await recovery.getIntent()).toBeNull();
  });

  const unproven = [
    { why: "it was typed in a team space", target: teamNote },
    { why: "the space was confirmed as the account's own only after the typing", target: starterNote, options: { owned: [], since: [starter.id] } },
    { why: "the space is no longer confirmed as the account's own", target: starterNote, options: { owned: [starter.id], since: [] } },
  ];
  it.each(unproven.flatMap((page) => endings.map((ending) => ({ ...page, ...ending }))))("is locked because $why, the page $how", async ({ target, options, end }) => {
    const { cloud, device } = await recoveredAtRefusal(target, "Unproven words", options);
    expect(await isolated(device, target.id)).toEqual([{ operation_id: RECOVERED_TEXT, personal_recovery: 0 }]);
    // Confirmed again or not, a later answer proves nothing about text already isolated.
    cloud.state.owned = new Set([starter.id, studio.id]);
    await end(device, cloud, without(member, target));
    await expectTextLocked(device, target.id);
  });

  it("is locked on a team page at sign-out", async () => {
    const { device } = await recoveredAtRefusal(teamNote, "Team words");
    const bytes = await device.recoveryBytes(teamNote.id);
    const { recovery, share } = await signOut(device);
    expect(await recovery.export(share, String)).toBe(false);
    expect(share).not.toHaveBeenCalled();
    expect(await device.locked()).toEqual([teamNote.id]);
    expect(await device.recoveryBytes(teamNote.id)).toEqual(bytes);
  });

  it("stays locked with earlier recovery text of unknown origin, which it joins", async () => {
    const cloud = server(member);
    const device = await ipad(cloud);
    await device.type(starterNote.id, "My stranded words", unplaceable("My stranded words"));
    await device.replica.write((tx) =>
      tx.run({ table: "sync_detached_updates", key: starterNote.id }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, ?, ?)",
        [starterNote.id, RECOVERED_TEXT, recoveryUpdate("Unknown words")]),
    );
    for (let round = 0; round < 3; round++) await device.flush("document_dependencies_missing");
    expect(await device.drafts.read(starterNote.id)).toMatchObject({ text: "Unknown words\nMy stranded words" });
    expect(await isolated(device, starterNote.id)).toEqual([{ operation_id: RECOVERED_TEXT, personal_recovery: 0 }]);
    cloud.publish(without(member, starterNote));
    await device.sync(2);
    await expectTextLocked(device, starterNote.id);
  });
});

describe("typing on a page that stopped being a Document", () => {
  const TYPED = "Words before the change";
  const changes = [
    {
      seen: "in the catalog",
      change: async (device: Ipad, cloud: ReturnType<typeof server>, target: Page) => {
        cloud.publish(replaced(member, { ...target, pageType: "notebook" }), { delta: true });
        await device.sync(2);
      },
    },
    { seen: "in a refused send", change: (device: Ipad) => device.flush("unsupported_page_type") },
  ];
  const cases = changes.flatMap((change) => endings.map((ending) => ({ ...change, ...ending })));

  async function changed(target: Page, change: (typeof changes)[number]["change"]) {
    const cloud = server(member);
    const device = await ipad(cloud);
    await device.type(target.id, TYPED);
    await change(device, cloud, target);
    expect(await device.stored(target.id)).toEqual([]);
    expect(await device.recoveryBytes(target.id)).toHaveLength(1);
    return { cloud, device };
  }

  it.each(cases)("stays the person's when they typed in the starter space, the change seen $seen, the page then $how", async ({ change, end }) => {
    const { cloud, device } = await changed(starterNote, change);
    await end(device, cloud, without(member, starterNote));
    expect(await device.locked()).toEqual([]);
    expect(await device.drafts.read(starterNote.id)).toMatchObject({ text: TYPED, recovered: true });
    const { recovery, share, shared } = await signOut(device);
    expect(await recovery.export(share, String)).toBe(true);
    expect(shared()).toEqual([{ pageId: starterNote.id, text: TYPED }]);
  });

  it.each(cases)("is locked when they typed in a team space, the change seen $seen, the page then $how", async ({ change, end }) => {
    const { cloud, device } = await changed(teamNote, change);
    await end(device, cloud, without(member, teamNote));
    await expectTextLocked(device, teamNote.id);
  });
});

describe("the plain-text buffer of a page created on this iPad", () => {
  const CREATE = "create-note";

  /** A formatted body arrives while the person types, so what they type is kept as a plain-text buffer. */
  async function buffered(target: Page, { owned = [starter.id, studio.id] }: { owned?: string[] } = {}) {
    const cloud = server(member);
    cloud.state.owned = new Set(owned);
    const device = await ipad(cloud);
    const download = (centred: boolean) =>
      device.replica.write((tx) =>
        tx.run({ table: "download_pages", key: target.id },
          `INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, ?, ?)
           ON CONFLICT(page_id) DO UPDATE SET body = excluded.body, version = excluded.version`,
          [target.id, generation, centred ? "2" : "1", body(SERVER_TEXT, centred)]),
      );
    await device.replica.write((tx) => seedDocument(tx, target.id, CREATE));
    // The page stays open, so the draft does not retire.
    device.drafts.retain(target.id);
    await download(false);
    const { base } = (await device.drafts.read(target.id))!;
    await download(true);
    await device.drafts.save(target.id, `${SERVER_TEXT}\nMy buffered`, base);
    await device.drafts.save(target.id, `${SERVER_TEXT}\nMy buffered words`, base);
    expect(await device.drafts.read(target.id)).toMatchObject({ text: `${SERVER_TEXT}\nMy buffered words`, issue: "rich" });
    return { cloud, device };
  }

  const own = [{ where: "under Home", target: homeNote }, { where: "in the starter space", target: starterNote }];

  it.each(own.flatMap((page) => endings.map((ending) => ({ ...page, ...ending }))))("leaves only what was typed, to copy and discard, $where, the page $how", async ({ target, end }) => {
    const { cloud, device } = await buffered(target);
    await end(device, cloud, without(member, target));
    expect(await device.locked()).toEqual([]);
    expect(await device.drafts.read(target.id)).toMatchObject({ text: "My buffered words", recovered: true });
    expect(await isolated(device, target.id)).toEqual([{ operation_id: RECOVERED_TEXT, personal_recovery: 1 }]);
    await device.drafts.discard(target.id);
    expect(await device.recoveryBytes(target.id)).toEqual([]);
  });

  it.each(own)("is offered whole again after a cold launch $where while the page is still there", async ({ target }) => {
    const { device } = await buffered(target);
    await device.restart();
    expect(await device.drafts.read(target.id)).toMatchObject({ text: `${SERVER_TEXT}\nMy buffered words` });
    await device.expire();
    expect(await device.drafts.read(target.id)).toBeUndefined();
    await device.sync(2);
    expect(await device.locked()).toEqual([]);
    expect(await device.drafts.read(target.id)).toMatchObject({ text: `${SERVER_TEXT}\nMy buffered words` });
  });

  it.each(own)("exports only what was typed at sign-out $where", async ({ target }) => {
    const { device } = await buffered(target);
    const { recovery, share, shared } = await signOut(device);
    expect(await recovery.export(share, String)).toBe(true);
    expect(shared()).toEqual([{ pageId: target.id, text: "My buffered words" }]);
    expect(await recovery.getIntent()).toBeNull();
  });

  const unproven = [
    { why: "in a team space", target: teamNote, options: {} },
    { why: "in a space not confirmed as the account's own", target: starterNote, options: { owned: [] } },
  ];
  it.each(unproven.flatMap((page) => endings.map((ending) => ({ ...page, ...ending }))))("stays locked $why, the page $how", async ({ target, options, end }) => {
    const { cloud, device } = await buffered(target, options);
    cloud.state.owned = new Set([starter.id, studio.id]);
    await end(device, cloud, without(member, target));
    expect(await isolated(device, target.id)).toEqual([{ operation_id: CREATE, personal_recovery: 0 }]);
    await expectTextLocked(device, target.id);
  });

  it("never turns a buffer stored without its origin into the person's own", async () => {
    const { cloud, device } = await buffered(starterNote);
    await device.replica.write((tx) => tx.run({ table: "sync_detached_updates", key: starterNote.id }, "UPDATE sync_detached_updates SET personal_recovery = 0"));
    await device.drafts.save(starterNote.id, `${SERVER_TEXT}\nMy buffered words and more`);
    expect(await isolated(device, starterNote.id)).toEqual([{ operation_id: CREATE, personal_recovery: 0 }]);
    cloud.publish(without(member, starterNote));
    await device.sync(2);
    await expectTextLocked(device, starterNote.id);
  });

  it("keeps a buffer stored without its origin locked at sign-out, with the rows beside it as they were typed", async () => {
    const { device } = await buffered(starterNote);
    const row = await device.type(starterNote.id, "Words beside the buffer");
    await device.replica.write((tx) => tx.run({ table: "sync_detached_updates", key: starterNote.id }, "UPDATE sync_detached_updates SET personal_recovery = 0"));
    const bytes = await device.recoveryBytes(starterNote.id);
    const { recovery, share } = await signOut(device);
    expect(await recovery.export(share, String)).toBe(false);
    expect(share).not.toHaveBeenCalled();
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect(await device.locked()).toEqual([starterNote.id]);
    expect(await device.recoveryBytes(starterNote.id)).toEqual(bytes);
    expect(await device.stored(starterNote.id)).toEqual([{ operation_id: row.operationId, bytes: row.update, typed: "Words beside the buffer" }]);
  });
});

describe("a guest's edits after a grant reset", () => {
  const shared = page("shared-note", "host-space", {
    role: "editor",
    tree: { section: "shared", parentId: null, createdAt: START, spaceRow: null, sharedGrant: "0:1" },
  });
  const guest: MobileCatalogEntry[] = [sidebar(null), shared];

  async function reset(proof?: (id: string) => Proof) {
    const cloud = server(guest);
    cloud.state.guest = true;
    const device = await ipad(cloud);
    const original = await device.type(shared.id, "Guest words");
    if (proof) cloud.state.proof = proof;
    cloud.publish(guest, { grantsChanged: true });
    await device.sync(2);
    expect(cloud.state.grantsChanged).toBe(false);
    expect(cloud.proofs.mock.calls.filter(([id]) => id === shared.id).length).toBeGreaterThan(0);
    return { device, original };
  }

  it("unlocks and sends the original edit once the exact page grant is confirmed", async () => {
    const { device, original } = await reset();
    await expectReleasedAndSent(device, shared.id, original, "Guest words");
  });

  it.each([
    [
      "the page is refused",
      () => {
        throw apiError(404, { error: "not_found" });
      },
    ],
    ["the proof is of another generation", () => ({ ...proofOf(shared), incarnation: "c".repeat(32) })],
    ["the proof is of another page", () => proofOf({ ...shared, id: "other-note" })],
    ["the page is in another space", () => proofOf({ ...shared, workspaceId: "other-space" })],
  ] satisfies [string, () => Proof][])("stays locked while %s", async (_name, proof) => {
    const { device, original } = await reset(proof);
    await expectUntouchedAndLocked(device, shared.id, original, "Guest words");
  });
});

describe("a page moved to another space", () => {
  it.each([
    { how: "with a new snapshot", delta: false },
    { how: "with a delta", delta: true },
  ])("unlocks and sends the original edit after a move between two confirmed personal spaces, seen $how", async ({ delta }) => {
    const cloud = server(member);
    const device = await ipad(cloud);
    const original = await device.type(starterNote.id, "Words before the move");
    cloud.publish(replaced(member, { ...starterNote, workspaceId: studio.id }), { delta });
    await device.sync(2);
    await expectReleasedAndSent(device, starterNote.id, original, "Words before the move");
  });

  it.each([
    { from: "a team space to a personal space", before: teamNote, to: starter.id, owned: [starter.id, studio.id] },
    { from: "a personal space to a space not confirmed as personal", before: starterNote, to: studio.id, owned: [starter.id] },
    { from: "a space not confirmed as personal to a personal space", before: starterNote, to: studio.id, owned: [studio.id] },
  ])("stays locked after a move from $from", async ({ before, to, owned }) => {
    const cloud = server(member);
    cloud.state.owned = new Set(owned);
    const device = await ipad(cloud);
    const original = await device.type(before.id, "Words before the move");
    cloud.publish(replaced(member, { ...before, workspaceId: to }));
    await device.sync(2);
    await expectUntouchedAndLocked(device, before.id, original, "Words before the move");
  });
});

describe("a revoked team draft", () => {
  const revoked = without(member, teamNote).filter((entry) => entry.type !== "space" || entry.id !== team.id);

  it("stays locked, stored byte for byte, through restarts, fresh deadlines and sign-out", async () => {
    const cloud = server(member);
    const device = await ipad(cloud);
    const original = await device.type(teamNote.id, "Team words");
    const own = await device.type(homeNote.id, "Own words");
    cloud.publish(revoked);
    await device.sync(2);
    await expectUntouchedAndLocked(device, teamNote.id, original, "Team words");
    await device.restart();
    await device.sync(2);
    await expectUntouchedAndLocked(device, teamNote.id, original, "Team words");
    // Independent personal work still goes out.
    expect(device.sent).toEqual([{ pageId: homeNote.id, id: own.operationId, bytes: own.update }]);

    const { finished, recovery, share } = await signOut(device);
    expect(finished).toBe(false);
    expect(await recovery.export(share, String)).toBe(false);
    expect(share).not.toHaveBeenCalled();
    await recovery.confirmation(true);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
    await expect(recovery.discard()).rejects.toThrow();
    await expect(device.manager.delete(identity, { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
    expect(await device.stored(teamNote.id)).toEqual([{ operation_id: original.operationId, bytes: original.update, typed: "Team words" }]);
  });

  it.each([
    [
      "the page is refused",
      () => {
        throw apiError(404, { error: "not_found" });
      },
    ],
    [
      "the page is in the trash",
      () => {
        throw apiError(409, { error: "target_trashed" });
      },
    ],
    ["the proof is of another generation", () => ({ ...proofOf(teamNote), incarnation: "c".repeat(32) })],
    ["the proof is of another page", () => proofOf(starterNote)],
    ["the page is in another space", () => proofOf({ ...teamNote, workspaceId: starter.id })],
  ] satisfies [string, () => Proof][])("stays locked although the catalog lists the page again while %s, then sends once granted", async (_name, proof) => {
    const cloud = server(member);
    const device = await ipad(cloud);
    const original = await device.type(teamNote.id, "Team words");
    cloud.publish(revoked);
    await device.sync();
    const exact = cloud.state.proof;
    cloud.state.proof = proof;
    cloud.publish(member);
    await device.sync(2);
    await expectUntouchedAndLocked(device, teamNote.id, original, "Team words");

    cloud.state.proof = exact;
    await device.sync();
    await expectReleasedAndSent(device, teamNote.id, original, "Team words");
  });
});

describe("signing out with unsent typing under Home", () => {
  /** Signs out and expects that nothing of the page is offered, and that its rows stay as they were typed. */
  async function expectLockedAfterSignOut(device: Ipad, pageId: string, rows: Awaited<ReturnType<Ipad["stored"]>>) {
    const { finished, recovery, share } = await signOut(device);
    expect(finished).toBe(false);
    expect(await recovery.export(share, String)).toBe(false);
    expect(share).not.toHaveBeenCalled();
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect(await device.locked()).toContain(pageId);
    expect(await device.stored(pageId)).toEqual(rows);
    expect(await device.recoveryBytes(pageId)).toEqual([]);
    await expect(device.manager.delete(identity, { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
  }

  it.each([
    { where: "Home itself", target: home },
    { where: "a page under Home", target: homeNote },
  ])("exports only what was typed on $where and completes sign-out", async ({ target }) => {
    const device = await ipad(server(member));
    await device.type(target.id, "First words");
    await device.type(target.id, " and more");
    const { finished, recovery, share, shared } = await signOut(device);
    expect(finished).toBe(false);
    expect(await recovery.export(share, String)).toBe(true);
    const pages = shared();
    expect(pages.every(({ pageId }) => pageId === target.id)).toBe(true);
    const text = pages.map((entry) => entry.text).join("\n");
    expect(text).toContain("First words");
    expect(text).toContain("and more");
    // The update's copy of the server's text stays out.
    expect(share.mock.calls.join()).not.toContain(SERVER_TEXT);
    expect(text).not.toContain(SERVER_TEXT);
    expect(await recovery.getIntent()).toBeNull();
  });

  it("offers Home's typing beside a listed personal space's, and keeps the team's locked byte for byte", async () => {
    const device = await ipad(server(member));
    await device.type(homeNote.id, "Home words");
    await device.type(starterNote.id, "Starter words");
    await device.type(teamNote.id, "Team words");
    const rows = await device.stored(teamNote.id);
    const { finished, recovery, share, shared } = await signOut(device);
    expect(finished).toBe(false);
    expect(await recovery.export(share, String)).toBe(true);
    expect([...shared()].sort((a, b) => a.pageId.localeCompare(b.pageId))).toEqual([
      { pageId: homeNote.id, text: "Home words" },
      { pageId: starterNote.id, text: "Starter words" },
    ]);
    expect(share.mock.calls.join()).not.toContain(teamNote.id);
    expect(await device.locked()).toEqual([teamNote.id]);
    expect(await device.stored(teamNote.id)).toEqual(rows);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
  });

  it("stays locked when the first edit of the batch was not confirmed as the account's own", async () => {
    const device = await ipad(server(member));
    await device.restart();
    await device.type(homeNote.id, "Unconfirmed words");
    await device.sync();
    await device.type(homeNote.id, "Confirmed words");
    const rows = await device.stored(homeNote.id);
    expect(rows).toHaveLength(2);
    await expectLockedAfterSignOut(device, homeNote.id, rows);
  });

  it.each<[string, (device: Ipad, cloud: ReturnType<typeof server>) => Promise<unknown>]>([
    ["the policy was not confirmed since the app started", (device) => device.restart()],
    ["the last deadline elapsed", (device) => device.expire()],
    ["the typing belongs to an earlier sign-in", (device) => changeOrigin(device, "session", "earlier-session")],
    ["the typing belongs to an earlier server generation", (device) => changeOrigin(device, "generation", "c".repeat(32))],
    ["the typing began in another workspace", (device) => changeOrigin(device, "workspace_id", team.id)],
    [
      "the page moved to a team space",
      async (device, cloud) => {
        cloud.publish(replaced(member, { ...homeNote, workspaceId: team.id }));
        await device.sync(2);
      },
    ],
    [
      "its workspace is no longer the one of Home",
      async (device, cloud) => {
        cloud.publish([sidebar(null), ...member.slice(1)]);
        await device.sync(2);
      },
    ],
    [
      "Home itself is shared by someone else",
      async (device, cloud) => {
        cloud.publish(replaced(member, { ...home, role: "editor" }));
        await device.sync(2);
      },
    ],
  ])("stays locked when %s", async (_name, change) => {
    const cloud = server(member);
    const device = await ipad(cloud);
    await device.type(homeNote.id, "Home words");
    const rows = await device.stored(homeNote.id);
    await change(device, cloud);
    await expectLockedAfterSignOut(device, homeNote.id, rows);
  });

  it("checks the live policy again as it commits", async () => {
    const device = await ipad(server(member));
    await device.type(homeNote.id, "Home words");
    const [entry, ...others] = await device.replica.readSnapshot((tx) => personalDocumentsForSignOut(tx, device.replica, session, generation));
    expect(others).toEqual([]);
    expect(entry?.pageId).toBe(homeNote.id);
    expect(entry?.confirmed()).toBe(true);
    device.engine.endPolicySession();
    expect(entry?.confirmed()).toBe(false);
  });

  const changeOrigin = (device: Ipad, column: "session" | "generation" | "workspace_id", value: string) =>
    device.replica.write(function* (tx) {
      yield* tx.run({ table: "document_personal_origins", key: homeNote.id }, `UPDATE document_personal_origins SET ${column} = ? WHERE page_id = ?`, [
        value,
        homeNote.id,
      ]);
    });
});

describe("typing on a database row the catalog does not list", () => {
  const rowId = "unlisted-row";
  const database = (workspaceId: string) => page(selection.databaseId, workspaceId, { kind: "database" });
  const listedRow = (workspaceId: string) => page(rowId, workspaceId, { kind: "row", parentId: selection.databaseId, tree: null });

  /** One iPad that follows a database of the space, whose projection lists the row. */
  async function rowIpad(workspaceId: string, owned = [starter.id, studio.id], listed = false) {
    const cloud = server([...member, database(workspaceId), ...(listed ? [listedRow(workspaceId)] : [])]);
    cloud.state.owned = new Set(owned);
    const device = await ipad(cloud);
    const model = new DatabaseReplica(device.replica, { ...fakeProjection([schema, ...rowFrames([rowId])]).transport, session: async () => session });
    await model.follow(selection);
    expect(await model.refresh(selection)).toBe("current");
    return { cloud, device };
  }
  const origins = (device: Ipad) => device.replica.read<{ workspace_id: string }>("SELECT workspace_id FROM document_personal_origins WHERE page_id = ?", [rowId]);

  it.each([
    { how: "only its database's projection lists it", listed: false },
    { how: "it dropped out of the recents after the typing", listed: true },
  ])("is the person's own in the starter space, exported alone at sign-out: $how", async ({ listed }) => {
    const { cloud, device } = await rowIpad(starter.id, undefined, listed);
    const original = await device.type(rowId, "Row words");
    if (listed) cloud.publish([...member, database(starter.id)], { delta: true });
    await device.sync(2);
    expect(await origins(device)).toEqual([{ workspace_id: starter.id }]);
    expect(await device.locked()).toEqual([]);
    expect(await device.readable(rowId)).toMatchObject([{ operationId: original.operationId, typed: "Row words" }]);

    const { recovery, share, shared } = await signOut(device);
    expect(await recovery.export(share, String)).toBe(true);
    expect(shared()).toEqual([{ pageId: rowId, text: "Row words" }]);
    expect(share.mock.calls.join()).not.toContain(SERVER_TEXT);
    expect(await recovery.getIntent()).toBeNull();
  });

  it.each([
    { where: "a team space", workspaceId: team.id, owned: [starter.id, studio.id], listed: false },
    { where: "a team space, the row dropped from the recents after the typing", workspaceId: team.id, owned: [starter.id, studio.id], listed: true },
    { where: "a space its policy does not confirm", workspaceId: starter.id, owned: [], listed: false },
  ])("never becomes personal in $where, and stays locked byte for byte at sign-out", async ({ workspaceId, owned, listed }) => {
    const { cloud, device } = await rowIpad(workspaceId, owned, listed);
    const original = await device.type(rowId, "Team row words");
    if (listed) cloud.publish([...member, database(workspaceId)], { delta: true });
    await device.sync(2);
    expect(await origins(device)).toEqual([]);
    // Still authorized through its database, the row is sent as any other.
    expect(await device.locked()).toEqual([]);
    expect(await device.readable(rowId)).toHaveLength(1);

    const { finished, recovery, share } = await signOut(device);
    expect(finished).toBe(false);
    expect(await recovery.export(share, String)).toBe(false);
    expect(share).not.toHaveBeenCalled();
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
    expect(await device.locked()).toEqual([rowId]);
    expect(await device.stored(rowId)).toEqual([{ operation_id: original.operationId, bytes: original.update, typed: "Team row words" }]);
    expect(await device.recoveryBytes(rowId)).toEqual([]);
  });

  it("is locked when its database moves to a team space, and is not the person's to export there", async () => {
    const { cloud, device } = await rowIpad(starter.id);
    const original = await device.type(rowId, "Row words");
    // The row is still there: the server gives its place in the moved database.
    cloud.state.proof = () => proofOf(listedRow(team.id));
    cloud.publish([...member, database(team.id)]);
    await device.sync(2);
    expect(await device.locked()).toEqual([rowId]);
    const { recovery, share } = await signOut(device);
    expect(await recovery.export(share, String)).toBe(false);
    expect(share).not.toHaveBeenCalled();
    expect(await device.locked()).toEqual([rowId]);
    expect(await device.stored(rowId)).toEqual([{ operation_id: original.operationId, bytes: original.update, typed: "Row words" }]);
  });
});
