import { createHash, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Doc, encodeStateAsUpdate, encodeStateVector } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { apiError } from "../../src/connection/errors";
import { DocumentDrafts } from "../../src/document/drafts";
import { RECOVERED_TEXT, recoveryUpdate } from "../../src/document/edit/access";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { uuid7 } from "../../src/sync/outbox";
import { untold } from "../document/edit/record-fixture";
import { nodeFiles, nodeSql } from "../storage/node-driver";

/**
 * When a locked Document edit from one of the account's own workspaces is released, and what keeps it locked. The
 * catalog has the shape the server sends: Home is in a hidden workspace without a space frame, and only the live
 * policy tells the account's own `shared` spaces from a team's.
 */

type Page = Extract<MobileCatalogEntry, { type: "page" }>;
type Space = Extract<MobileCatalogEntry, { type: "space" }>;
type Proof = Awaited<ReturnType<SyncTransport["revisions"]>>;

const generation = "a".repeat(32);
const identity = { canonicalOrigin: "https://nibloft.example.test", instanceId: "b".repeat(32), accountId: "account" };
const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const SERVER_TEXT = "Words already on the server";
const TYPED = "My unsent words";

const space = (id: string, order: number): Space => ({ type: "space", id, name: id, kind: "shared", icon: null, role: "owner", order });
const starter = space("starter-space", 0);
const studio = space("studio-space", 1);
const team = space("team-space", 2);
const inSpace = { section: "space", parentId: null, createdAt: START, spaceRow: 1, sharedGrant: null } as const;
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
  tree: inSpace,
  ...rest,
});
const home = page("home", "account-space", { tree: null });
const homeNote = page("home-note", home.workspaceId, { parentId: home.id, tree: null });
const starterNote = page("starter-note", starter.id);
const sidebar: MobileCatalogEntry = {
  type: "sidebar",
  hidden: [],
  homePageId: home.id,
  inboxPageId: null,
  captureTargetPageId: null,
  // The list ends after 50 pages, so a trashed page can be missing from it.
  trash: { pages: [], more: true },
};
const member: MobileCatalogEntry[] = [sidebar, starter, studio, team, home, homeNote, starterNote];
const without = (removed: Page) => member.filter((entry) => entry.type !== "page" || entry.id !== removed.id);
const moved = (from: Page, to: Partial<Page>) => [...without(from), { ...from, ...to }];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const proofOf = ({ id, parentId, workspaceId }: Page): Proof => ({
  id,
  incarnation: generation,
  revision: "r",
  fields: {
    location: { revision: "r", value: { parentId, workspaceId } },
    lifecycle: { revision: "r", value: null },
    pageType: { revision: "r", value: "document" },
  },
});

/** The server's catalog, live policies and revision proofs, and one iPad signed in to it and synced once. */
async function setup(entries = member) {
  const cloud = {
    entries,
    seq: 1,
    now: START,
    session: "device-session",
    bearer: 1,
    guest: false,
    /** Spaces whose policy confirms that this account owns them. An owner role alone never does. */
    owned: new Set([starter.id, studio.id]),
    proof: (id: string): Proof => {
      const target = cloud.entries.find((entry): entry is Page => entry.type === "page" && entry.id === id);
      if (!target) throw apiError(404, { error: "not_found" });
      return proofOf(target);
    },
  };
  const watermark = () => ({ incarnation: generation, seq: String(cloud.seq), frameCount: cloud.entries.length, proof: "p".repeat(43) });
  const proofs = vi.fn<SyncTransport["revisions"]>(async (id) => cloud.proof(id));
  const transport: SyncTransport = {
    session: async () => cloud.session,
    bearerRevision: () => cloud.bearer,
    snapshot: async () => ({ entries: cloud.entries, watermark: watermark(), nextCursor: null }),
    changes: async (input) => {
      const position = String(cloud.seq);
      if (!("watermark" in input) || input.watermark.seq !== position) throw apiError(409, { error: "catalog_changes_reset", reason: "cursor_pruned" });
      return { changes: [], cursor: { stream: "catalog", generation, position }, watermark: watermark(), more: false, fingerprintVersion: 1 };
    },
    revisions: proofs,
    commands: async () => ({ incarnation: generation, outcomes: [] }),
    clientPolicy: async (_session, workspaceId, _signal, observe) => {
      if (cloud.guest) throw apiError(403, { error: "guest_forbidden" });
      if (workspaceId !== undefined && !cloud.entries.some((entry) => entry.type === "space" && entry.id === workspaceId)) {
        throw apiError(404, { error: "not_found" });
      }
      observe?.({ mode: "enabled", serverTime: String(cloud.now), authorizedUntil: String(cloud.now + HOUR) });
      const ownedByCurrentAccount = workspaceId !== undefined && cloud.owned.has(workspaceId);
      return { revision: 1, instanceRevision: 1, limits: {}, features: {}, storage: null, ...(ownedByCurrentAccount && { ownedByCurrentAccount }) };
    },
    policyClock: () => ({ bootId: "boot", elapsedMs: cloud.now - START, wallMs: cloud.now }),
  };

  const root = makeTestTempDir("nibloft-personal-release-");
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const launch = async () => {
    const replica = await manager.open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    const engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      now: () => cloud.now,
      digest: async (value) => createHash("sha256").update(value).digest(),
    });
    await engine.checkPolicyDeadlines();
    const drafts = new DocumentDrafts(
      replica,
      () => true,
      () => uuid7(randomBytes(16), cloud.now),
      () => true,
      () => cloud.now,
      () => cloud.now - START,
    );
    return { replica, engine, drafts };
  };
  let app = await launch();
  const sync = async (times = 1) => {
    for (; times > 0; times--) {
      expect(await app.engine.sync()).toEqual({ phase: "idle" });
      cloud.now += 1_000;
    }
  };
  await sync();

  const device = {
    sync,
    get replica() {
      return app.replica;
    },
    get drafts() {
      return app.drafts;
    },
    async restart() {
      await app.replica.close();
      app = await launch();
    },
    async expire() {
      cloud.now += 2 * HOUR;
      await app.engine.checkPolicyDeadlines();
    },
    /** Types into a downloaded page. The update carries the server's text too, as a structural edit's can. */
    async type(pageId: string, typed = TYPED) {
      const update = recoveryUpdate(SERVER_TEXT + typed);
      const operationId = await app.drafts.journal.queue({ pageId, session: cloud.session, generation, update, typed, record: untold(typed) });
      return { operation_id: operationId, bytes: update };
    },
    stored: (pageId: string) =>
      app.replica.read<{ operation_id: string; bytes: Uint8Array }>(
        `SELECT operation_id, bytes FROM document_updates JOIN document_edits USING (page_id, operation_id)
         WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence`,
        [pageId],
      ),
    locked: async () => (await app.replica.read<{ page_id: string }>("SELECT page_id FROM document_edit_holds ORDER BY page_id")).map(({ page_id }) => page_id),
    async sent(pageId: string) {
      const sent: { operation_id: string; bytes: Uint8Array }[] = [];
      cloud.now += 61_000;
      await app.drafts.sender.flush({
        online: () => true,
        wire: {
          send: async (id, _generation, updates, beforeSend) => {
            const guard = await beforeSend();
            const send = async () => {
              if (id === pageId) sent.push(...updates.map((row) => ({ operation_id: row.id, bytes: new Uint8Array(Buffer.from(row.update, "base64url")) })));
            };
            await (guard ? guard(send) : send());
          },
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
      return sent;
    },
  };
  const publish = (next: MobileCatalogEntry[]) => Object.assign(cloud, { entries: next, seq: cloud.seq + 1 });
  return { cloud, device, proofs, publish };
}
type Device = Awaited<ReturnType<typeof setup>>["device"];
type Row = { operation_id: string; bytes: Uint8Array };

async function expectLocked(device: Device, pageId: string, rows: Row[]) {
  expect(await device.locked()).toContain(pageId);
  expect(await device.stored(pageId)).toEqual(rows);
  expect(await device.drafts.read(pageId)).toBeUndefined();
  await expect(device.drafts.discard(pageId)).rejects.toMatchObject({ code: "forbidden" });
  expect(await device.sent(pageId)).toEqual([]);
}

async function expectReleased(device: Device, pageId: string, rows: Row[]) {
  expect(await device.locked()).toEqual([]);
  expect(await device.stored(pageId)).toEqual(rows);
  expect(await device.sent(pageId)).toEqual(rows);
}

async function expectRecoveryText(device: Device, pageId: string, text = TYPED) {
  expect(await device.locked()).toEqual([]);
  expect(await device.stored(pageId)).toEqual([]);
  expect(await device.drafts.read(pageId)).toMatchObject({ text, recovered: true });
  expect(await device.sent(pageId)).toEqual([]);
}

describe("a page moved between Home and a space", () => {
  it.each([
    { name: "from Home to the starter space", from: homeNote, to: { workspaceId: starter.id, parentId: null, tree: inSpace } },
    { name: "from the starter space to Home", from: starterNote, to: { workspaceId: home.workspaceId, parentId: home.id, tree: null } },
  ])("sends the original edits after a move $name", async ({ from, to }) => {
    const { device, publish } = await setup();
    const rows = [await device.type(from.id)];
    publish(moved(from, to));
    await device.sync(2);
    await expectReleased(device, from.id, rows);
  });

  it.each([
    { name: "to a team space, whose owner role the account holds", to: team.id },
    { name: "to a space the live policy no longer confirms", to: studio.id },
  ])("keeps edits typed under Home locked after a move $name", async ({ to }) => {
    const { cloud, device, publish } = await setup();
    const rows = [await device.type(homeNote.id)];
    cloud.owned.delete(studio.id);
    publish(moved(homeNote, { workspaceId: to, parentId: null, tree: inSpace }));
    await device.sync(2);
    await expectLocked(device, homeNote.id, rows);
  });

  it("follows later moves and the final deletion", async () => {
    const { device, publish } = await setup();
    const rows = [await device.type(homeNote.id)];
    for (const workspaceId of [starter.id, studio.id]) {
      publish(moved(homeNote, { workspaceId, parentId: null, tree: inSpace }));
      await device.sync(2);
      expect(await device.locked()).toEqual([]);
      expect(await device.stored(homeNote.id)).toEqual(rows);
    }
    rows.push(await device.type(homeNote.id, " and more"));
    publish(without(homeNote));
    await device.sync(2);
    await expectRecoveryText(device, homeNote.id, TYPED + " and more");
  });
});

describe("a page deleted while its edits were locked", () => {
  it.each([
    { name: "under Home", deleted: homeNote },
    { name: "in the starter space", deleted: starterNote },
  ])("leaves text typed $name before the deadline elapsed", async ({ deleted }) => {
    const { device, publish } = await setup();
    const rows = [await device.type(deleted.id)];
    await device.restart();
    expect(await device.locked()).toEqual([]);
    await device.expire();
    await expectLocked(device, deleted.id, rows);
    publish(without(deleted));
    await device.sync(2);
    await expectRecoveryText(device, deleted.id);

    // The text stays available through the next restart, and again once the server renews a limit that ran out.
    await device.restart();
    await expectRecoveryText(device, deleted.id);
    await device.expire();
    expect(await device.drafts.read(deleted.id)).toBeUndefined();
    await device.sync();
    await expectRecoveryText(device, deleted.id);
  });

  it("waits for a trashed page the trash list leaves out, then sends its edits once it is restored", async () => {
    const { cloud, device, proofs, publish } = await setup();
    const rows = [await device.type(starterNote.id)];
    const exact = cloud.proof;
    cloud.proof = () => {
      throw apiError(409, { error: "target_trashed" });
    };
    publish(without(starterNote));
    await device.sync(2);
    expect(proofs).toHaveBeenCalledWith(starterNote.id, cloud.session);
    await expectLocked(device, starterNote.id, rows);
    cloud.proof = exact;
    publish(member);
    await device.sync(2);
    await expectReleased(device, starterNote.id, rows);
  });

  it.each([
    [
      "the server refuses the read",
      () => {
        throw apiError(403, { error: "forbidden" });
      },
    ],
    [
      "a proxy answers for a missing route",
      () => {
        throw apiError(404, { error: "Not Found" });
      },
    ],
    ["the page still exists", () => proofOf(starterNote)],
  ] satisfies [string, () => Proof][])("keeps the edits locked while %s", async (_name, proof) => {
    const { cloud, device, publish } = await setup();
    const rows = [await device.type(starterNote.id)];
    cloud.proof = proof;
    publish(without(starterNote));
    await device.sync(2);
    await expectLocked(device, starterNote.id, rows);
  });

  it("keeps the edits locked once the space belongs to a team", async () => {
    const { cloud, device, publish } = await setup();
    const rows = [await device.type(starterNote.id)];
    cloud.owned.delete(starter.id);
    publish(without(starterNote));
    await device.sync(2);
    await expectLocked(device, starterNote.id, rows);
  });

  it("keeps edits of mixed origin locked", async () => {
    const { cloud, device, publish } = await setup();
    const rows = [await device.type(starterNote.id)];
    cloud.owned.delete(starter.id);
    await device.sync();
    rows.push(await device.type(starterNote.id, " typed while unconfirmed"));
    cloud.owned.add(starter.id);
    await device.sync();
    publish(without(starterNote));
    await device.sync(2);
    await expectLocked(device, starterNote.id, rows);
  });

  it("keeps edits locked next to recovery text of unknown origin", async () => {
    const { device, publish } = await setup();
    const rows = [await device.type(starterNote.id)];
    const bytes = recoveryUpdate(SERVER_TEXT);
    await device.replica.write((tx) =>
      tx.run({ table: "sync_detached_updates" }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, 'older-row', ?)", [
        starterNote.id,
        bytes,
      ]),
    );
    publish(without(starterNote));
    await device.sync(2);
    await expectLocked(device, starterNote.id, rows);
    expect(await device.replica.read("SELECT operation_id, bytes FROM sync_detached_updates")).toEqual([{ operation_id: "older-row", bytes }]);
  });

  it("keeps edits of an earlier sign-in locked", async () => {
    const { cloud, device, publish } = await setup();
    const rows = [await device.type(starterNote.id)];
    cloud.session = "next-session";
    publish(without(starterNote));
    await device.sync(2);
    await expectLocked(device, starterNote.id, rows);
  });

  it("decides again when the credential changed while the server answered", async () => {
    const { cloud, device, publish } = await setup();
    const rows = [await device.type(starterNote.id)];
    const exact = cloud.proof;
    cloud.proof = (id) => {
      cloud.bearer++;
      return exact(id);
    };
    publish(without(starterNote));
    await device.sync();
    await expectLocked(device, starterNote.id, rows);
    cloud.proof = exact;
    await device.sync();
    await expectRecoveryText(device, starterNote.id);
  });
});

it("keeps recovery text of unknown origin locked after the account is confirmed again", async () => {
  const { device } = await setup();
  const bytes = recoveryUpdate(SERVER_TEXT);
  await device.replica.write((tx) =>
    tx.run({ table: "sync_detached_updates" }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('older-note', ?, ?)", [
      RECOVERED_TEXT,
      bytes,
    ]),
  );
  await device.restart();
  await device.sync(2);
  expect(await device.locked()).toEqual(["older-note"]);
  expect(await device.drafts.read("older-note")).toBeUndefined();
  expect(await device.replica.read("SELECT bytes FROM sync_detached_updates")).toEqual([{ bytes }]);
});

it("ends a former member's limit once the server answers them as a guest, and sends what they typed on a page they may still edit", async () => {
  const { cloud, device, publish } = await setup();
  const shared = page("shared-note", team.id, { role: "editor", tree: { ...inSpace, section: "shared", spaceRow: null, sharedGrant: "0:1" } });
  publish([...member, shared]);
  await device.sync();
  const rows = [await device.type(shared.id)];
  cloud.guest = true;
  publish([{ ...sidebar, homePageId: null }, shared]);
  await device.sync(3);
  await expectReleased(device, shared.id, rows);
  await device.expire();
  expect(await device.locked()).toEqual([]);
});
