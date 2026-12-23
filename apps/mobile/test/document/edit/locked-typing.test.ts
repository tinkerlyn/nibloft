import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentDrafts } from "../../../src/document/drafts";
import { RECOVERED_TEXT } from "../../../src/document/edit/access";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import type { Replica } from "../../../src/storage";
import { markReset, replaceCatalog } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { identity, page, space } from "../../downloads/fixtures";
import { author, device, HOME, recheckDocumentGrant, START, trashed, type Device } from "./access-fixture";
import { refuse } from "./fake-server";
import { database, DB, draftRow, requestTrash, rowsDevice } from "./row-fixture";
import { expectAccessLocked, TYPED, unsentRow } from "./row-hold-fixture";
import { world } from "./session-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/**
 * What the recovery list and the reader offer of typing the page cannot show (`hiddenTyping`, `hiddenDraftText`, text
 * recovered before a page's first read), against the lock on a shared space's unsent edits (`document_edit_holds`): it
 * is offered while the account may still reach the page, as in the trash. Once access to it ends, or is not known,
 * it is kept as it is and offered nowhere, until an exact grant to the page. The account's own pages are never locked.
 */

const MINE = "kvwtypedonmypage";
const OFFER = { text: TYPED, issue: "forbidden" };

let seq = 5_000;
/** A catalog with the account's Home and its own page `mine`, and with shared space `w` and its `frames` unless `team` is false. */
function publish(
  d: Pick<Device, "replica" | "session" | "generation">,
  { team = true, frames = [], trash = [] }: { team?: boolean; frames?: PageFrame[]; trash?: string[] },
) {
  const own = trash.includes("mine") ? [] : [page("mine", "own")];
  const list = [
    {
      type: "sidebar",
      hidden: [],
      homePageId: HOME,
      inboxPageId: null,
      captureTargetPageId: null,
      trash: { pages: trash.map((id) => ({ ...trashed(id), workspaceId: id === "mine" ? "own" : "w" })), more: false },
    },
    page(HOME, "own"),
    ...own,
    ...(team ? [space()] : []),
    ...frames,
  ] as Parameters<typeof replaceCatalog>[3];
  seq++;
  return replaceCatalog(d.replica, d.session(), { incarnation: d.generation(), seq: String(seq), frameCount: list.length, proof: "x".repeat(43) }, list, START);
}

/** Everything the replica keeps of the page's unsent work, byte for byte. */
const kept = async (replica: Replica, id: string) => ({
  rows: await replica.read(
    "SELECT operation_id, hex(bytes) AS bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
    [id],
  ),
  typed: await replica.read("SELECT operation_id, typed FROM document_edits WHERE page_id = ? ORDER BY operation_id", [id]),
  saves: await replica.read("SELECT operation_id, typed FROM document_draft_edits WHERE page_id = ? ORDER BY operation_id", [id]),
  aside: await replica.read("SELECT operation_id, hex(bytes) AS bytes FROM sync_detached_updates WHERE page_id = ? ORDER BY sequence", [id]),
  draft: await replica.read("SELECT retired, recovery_text FROM document_drafts WHERE page_id = ?", [id]),
});
const listedIn = async (replica: Replica) => (await readSidebarSnapshot(replica)).tree.documentRecovery ?? [];

type Store = Pick<Device, "replica" | "drafts">;
/** Nothing lists, reads, copies, discards or retries the page's unsent work, and all of it is as `before`. */
async function expectLocked({ replica, drafts }: Store, id: string, before: Awaited<ReturnType<typeof kept>>) {
  expect(await replica.read("SELECT page_id FROM document_edit_holds WHERE page_id = ?", [id])).toEqual([{ page_id: id }]);
  await expectNotOffered({ replica, drafts }, id, before);
}
async function expectNotOffered({ replica, drafts }: Store, id: string, before: Awaited<ReturnType<typeof kept>>) {
  expect(await listedIn(replica)).not.toContain(id);
  expect(await drafts.read(id)).toBeUndefined();
  expect(await drafts.authored(id)).toBe(false);
  await expect(drafts.discard(id)).rejects.toMatchObject({ code: "forbidden" });
  await expect(drafts.discardEdits(id)).rejects.toMatchObject({ code: "forbidden" });
  await drafts.retry(id);
  expect(await kept(replica, id)).toEqual(before);
}
const sentTo = (d: Device, id: string) => d.requests.filter(({ pageId }) => pageId === id).flatMap(({ ids }) => ids);

/** Shared page `p` and the account's own `mine`, each with unsent editor typing, both in the trash. */
async function bothTrashed() {
  const d = await device([page("p")], { team: true });
  await publish(d, { frames: [page("p")] });
  await d.type(author().append(TYPED), TYPED, "p");
  await d.type(author().append(MINE), MINE, "mine");
  await d.drafts.journal.settled();
  await publish(d, { trash: ["p", "mine"] });
  return d;
}

describe("a shared page in the trash, with unsent editor typing", () => {
  it("is offered while the account is still in its space, and Discard is final", async () => {
    const d = await bothTrashed();
    expect(await listedIn(d.replica)).toEqual(["mine", "p"]);
    expect(await d.drafts.read("p")).toEqual(OFFER);
    await d.drafts.discard("p");
    expect(await listedIn(d.replica)).toEqual(["mine"]);
    expect(await kept(d.replica, "p")).toMatchObject({ rows: [], typed: [], aside: [] });
  });

  it("is locked when its space goes, through relaunches and a catalog that lists it again, and is sent once after an exact grant", async () => {
    const d = await bothTrashed();
    const before = await kept(d.replica, "p");
    expect(before.rows).toHaveLength(1);
    await publish(d, { team: false, trash: ["mine"] });
    await expectLocked(d, "p", before);
    await d.flush();
    expect(sentTo(d, "p")).toEqual([]);

    await d.replica.close();
    const reopened = await d.manager.open(identity);
    cleanup.push(() => reopened.close().catch(() => undefined));
    const again = {
      ...d,
      replica: reopened,
      drafts: new DocumentDrafts(
        reopened,
        () => true,
        d.newId,
        () => true,
        () => START,
      ),
    };
    await expectLocked(again, "p", before);
    // Listed again is not yet proof: the page can be another grant's.
    await publish(again, { frames: [page("p")], trash: ["mine"] });
    await expectLocked(again, "p", before);
    await recheckDocumentGrant(reopened, page("p"));
    expect(await reopened.read("SELECT 1 FROM document_edit_holds")).toEqual([]);
    expect(await kept(reopened, "p")).toEqual(before);
    const sent: string[] = [];
    const wire = {
      send: async (_id: string, _generation: string, updates: readonly { id: string }[], beforeSend: () => Promise<unknown>) => {
        await beforeSend();
        sent.push(...updates.map(({ id }) => id));
      },
      snapshot: async (id: string) => d.server.snapshot(id),
    };
    await again.drafts.flush(wire as never, () => true);
    expect(sent).toEqual((before.rows as { operation_id: string }[]).map(({ operation_id }) => operation_id));
  });

  it("leaves the account's own page in the trash alone when the space goes: offered, and Discard is final", async () => {
    const d = await bothTrashed();
    const before = await kept(d.replica, "p");
    await publish(d, { team: false, trash: ["mine"] });
    expect(await listedIn(d.replica)).toEqual(["mine"]);
    expect(await d.drafts.read("mine")).toEqual({ text: MINE, issue: "forbidden" });
    await d.drafts.discard("mine");
    expect(await listedIn(d.replica)).toEqual([]);
    expect(await kept(d.replica, "mine")).toMatchObject({ rows: [], typed: [], aside: [] });
    await expectLocked(d, "p", before);
  });

  it("is offered nowhere while access is checked again, and as before once the catalog is back; the account's own page stays", async () => {
    const d = await bothTrashed();
    const before = await kept(d.replica, "p");
    await d.replica.write((tx) => markReset(tx, "access_changed"));
    expect(await d.replica.read("SELECT 1 FROM document_edit_holds")).toEqual([]);
    await expectNotOffered(d, "p", before);
    expect(await listedIn(d.replica)).toEqual(["mine"]);
    expect(await d.drafts.read("mine")).toEqual({ text: MINE, issue: "forbidden" });
    await publish(d, { trash: ["p", "mine"] });
    expect(await listedIn(d.replica)).toEqual(["mine", "p"]);
    expect(await d.drafts.read("p")).toEqual(OFFER);
  });

  it("is locked by a reset of the account's grants, which the next catalog does not lift", async () => {
    const d = await bothTrashed();
    const before = await kept(d.replica, "p");
    await d.replica.write((tx) => markReset(tx, "grants_changed"));
    await expectLocked(d, "p", before);
    expect(await listedIn(d.replica)).toEqual(["mine"]);
    await publish(d, { trash: ["p", "mine"] });
    await expectLocked(d, "p", before);
  });

  it("gives nothing to a read that a lock overtakes, as Copy makes when it is pressed", async () => {
    const d = await bothTrashed();
    expect(await d.drafts.read("p")).toEqual(OFFER);
    const { replica } = d;
    const snapshot = replica.readSnapshot.bind(replica);
    const read = vi.spyOn(replica, "readSnapshot").mockImplementationOnce(async (work) => {
      const value = await snapshot(work);
      expect(value).toMatchObject({ value: OFFER });
      await publish(d, { team: false, trash: ["mine"] });
      return value;
    });
    expect(await d.drafts.read("p")).toBeUndefined();
    read.mockRestore();
    expect(await d.drafts.editorTyped("p")).toBeUndefined();
  });
});

describe("a shared database row, with unsent editor typing", () => {
  it("is offered while this iPad's own request to trash its database waits, and locked once its space goes", async () => {
    const d = await unsentRow("editor", true);
    await requestTrash(d, DB);
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r1")).toEqual(OFFER);
    await publish(d, { team: false });
    await expectAccessLocked(d);
  });

  it("is offered nowhere while access is checked again, though nothing locks it, and is sent once it can be read again", async () => {
    const d = await unsentRow("editor", true);
    const before = await kept(d.replica, "r1");
    await d.replica.write((tx) => markReset(tx, "access_changed"));
    expect(await d.readable("r1")).toBe(false);
    expect(await d.locked()).toBe(false);
    await expectNotOffered(d, "r1", before);
    await d.publish([database()]);
    await d.upsert("r1");
    await d.flush();
    await d.flush();
    expect(d.sent()).toEqual(d.before);
  });

  it("is locked, not offered as a held row, when its database's batch leaves it out", async () => {
    const d = await unsentRow("editor", true);
    await d.remove("r1");
    await expectAccessLocked(d);
  });
});

it("locks a shared page's draft in the trash with its plain-text buffer, which the reader had offered as the typing alone", async () => {
  const d = await rowsDevice([], { team: true });
  await publish(d, { frames: [database(), page("p")] });
  const draft = await draftRow(d, "p", null);
  await draft.save(TYPED);
  await d.replica.write((tx) =>
    tx.run({ table: "document_drafts", key: "p" }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = 'p'", [`theirs\n${TYPED}`]),
  );
  await publish(d, { frames: [database()], trash: ["p"] });
  expect(await listedIn(d.replica)).toEqual(["p"]);
  expect(await d.drafts.read("p")).toMatchObject({ text: TYPED, issue: "forbidden" });
  const before = await kept(d.replica, "p");
  expect(before).toMatchObject({ rows: [expect.anything()], draft: [{ retired: 0, recovery_text: `theirs\n${TYPED}` }] });
  await publish(d, { team: false });
  await expectLocked(d, "p", before);
});

describe("typing on a shared page that has not had its first read", () => {
  const failing = () => refuse(500, "internal");
  /** Page `p` of a shared space with " mine" typed into its first line and unsent, opened again while no read works. */
  async function unread() {
    const w = await world(cleanup, undefined, { team: true, strict: true });
    const peer = new Y.Doc();
    cleanup.push(async () => peer.destroy());
    writeContent(
      peer.getXmlFragment(DOCUMENT_FIELD),
      ["alpha", "second"].map((value) => content.paragraph(null, value)),
    );
    w.server.web("p", Y.encodeStateAsUpdate(peer));
    const d = await w.launch();
    await d.download();
    const typing = d.open();
    await d.settle();
    w.fault.send = failing;
    expect(typing.type(" mine", 0).status).toBe("applied");
    await d.settle();
    typing.close();
    await d.settle();
    w.fault.changes = w.fault.snapshot = failing;
    const pane = d.open();
    await d.settle();
    const send = async () => {
      w.fault.send = undefined;
      for (let i = 0; i < 3; i++) {
        d.drafts.sender.resume();
        await d.send();
      }
    };
    return { w, d, pane, peer, send };
  }

  it("is locked with its rows as they are when access ends before that read: nothing recovered, nothing sent", async () => {
    const { w, d, pane, send } = await unread();
    const before = await kept(d.replica, "p");
    expect(before.typed).toMatchObject([{ typed: " mine" }]);
    await d.publish({ frames: [] });
    await d.settle();
    expect(d.sessions.session("p")?.state).toEqual({ status: "ended" });
    expect(pane.type("x")).toMatchObject({ status: "refused" });
    await expectLocked(d, "p", before);
    await send();
    expect(w.sent).toEqual([]);
    expect(await kept(d.replica, "p")).toEqual(before);
  });

  it("is locked as recovery text too, when the server refused it before that read, and offered again after an exact grant", async () => {
    const { w, d, peer, send } = await unread();
    const vector = Y.encodeStateVector(peer);
    peer.getXmlFragment(DOCUMENT_FIELD).delete(0, 1);
    w.server.web("p", Y.encodeStateAsUpdate(peer, vector));
    await send();
    expect(await d.recovered()).toBe(" mine");
    expect(await d.drafts.read("p")).toMatchObject({ text: " mine", recovered: true });
    const before = await kept(d.replica, "p");
    expect(before).toMatchObject({ rows: [], aside: [{ operation_id: RECOVERED_TEXT }] });
    await d.publish({ frames: [] });
    await d.settle();
    await expectLocked(d, "p", before);
    await d.publish({ frames: [page("p")] });
    await expectLocked(d, "p", before);
    await recheckDocumentGrant(d.replica, page("p"));
    expect(await d.drafts.read("p")).toMatchObject({ text: " mine", recovered: true });
    await d.drafts.discard("p");
    expect(await d.drafts.read("p")).toBeUndefined();
  });
});
