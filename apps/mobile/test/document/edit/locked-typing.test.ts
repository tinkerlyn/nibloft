import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { RECOVERED_TEXT, recoveryUpdate, storeDetachedText } from "../../../src/document/edit/access";
import { readShownDocument } from "../../../src/document/edit/shown";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import type { SendContext } from "../../../src/document/edit/send";
import type { Replica } from "../../../src/storage";
import { markReset, purgeConfirmedPermanentDelete, removeConfirmedSpace, replaceCatalog } from "../../../src/sync/catalog";
import { SyncEngine } from "../../../src/sync/engine";
import type { PageFrame, SyncServices, SyncTransport } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { identity, page, space } from "../../downloads/fixtures";
import { author, device, HOME, recheckDocumentGrant, RESTORED, START, trashed, type Device } from "./access-fixture";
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
const OFFER = { text: TYPED, issue: "forbidden", edits: true };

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
    expect(await d.drafts.read("mine")).toEqual({ text: MINE, issue: "forbidden", edits: true });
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
    expect(await d.drafts.read("mine")).toEqual({ text: MINE, issue: "forbidden", edits: true });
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

/**
 * While the catalog awaits a grant check nothing is locked (`document_edit_holds`), yet nobody knows whether the account
 * may still see the shared page: its unsent work is kept as it is and offered nowhere, whatever form it has.
 */
describe("a shared page's unsent work while access is checked again, though nothing locks it", () => {
  const recheck = ({ replica }: Pick<Device, "replica">, reason = "access_changed") => replica.write((tx) => markReset(tx, reason));
  const frames = [database(), page("p")];

  /** Shared page `p` and the account's own `mine`, in view, each with a draft typed into and unsent. */
  async function bothDrafts() {
    const d = await rowsDevice([], { team: true });
    await publish(d, { frames });
    const team = await draftRow(d, "p", null);
    const own = await draftRow(d, "mine", null);
    await team.save(TYPED);
    await own.save(MINE);
    return { d, team, own };
  }
  type Drafts = Awaited<ReturnType<typeof bothDrafts>>["d"];
  const setDraft = (d: Drafts, change: string, values: string[] = []) =>
    d.replica.write((tx) => tx.run({ table: "document_drafts", key: "p" }, `UPDATE document_drafts SET ${change} WHERE page_id = 'p'`, values));

  /** The app started again on the replica as it is. */
  async function relaunch(d: Drafts) {
    await d.replica.close();
    const replica = await d.manager.open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    const drafts = new DocumentDrafts(replica, () => true, d.newId, () => true, () => START);
    return { ...d, replica, drafts };
  }

  const forms: [string, (d: Drafts) => Promise<unknown>, object][] = [
    ["a draft still to be sent", async () => undefined, { text: TYPED, issue: undefined }],
    ["a draft the server refused", (d) => setDraft(d, "blocked = 1, refusal = 'rejected'"), { text: TYPED, issue: "rejected" }],
    ["a draft's plain-text buffer", (d) => setDraft(d, "recovery_text = ?", [`theirs\n${TYPED}`]), { text: `theirs\n${TYPED}`, issue: "rich" }],
    [
      "recovery text",
      (d) =>
        d.replica.write(function* (tx) {
          yield* tx.run({ table: "document_drafts", key: "p" }, "UPDATE document_drafts SET retired = 1 WHERE page_id = 'p'");
          yield* storeDetachedText(tx, "p", RECOVERED_TEXT, recoveryUpdate(TYPED), false);
        }),
      { text: TYPED, recovered: true },
    ],
  ];
  it.each(forms)("offers %s nowhere, through a relaunch, and as before once a fresh catalog proves the grant", async (_form, prepare, offer) => {
    const { d } = await bothDrafts();
    await prepare(d);
    const listed = await listedIn(d.replica);
    expect(await d.drafts.read("p")).toMatchObject(offer);
    const before = await kept(d.replica, "p");

    await recheck(d);
    expect(await d.replica.read("SELECT 1 FROM document_edit_holds")).toEqual([]);
    await expectNotOffered(d, "p", before);
    await d.flush();
    expect(sentTo(d, "p")).toEqual([]);
    const again = await relaunch(d);
    await expectNotOffered(again, "p", before);

    await publish(again, { frames });
    expect(await again.drafts.authored("p")).toBe(true);
    expect(await again.drafts.read("p")).toMatchObject(offer);
    expect(await listedIn(again.replica)).toEqual(listed);
    expect(await kept(again.replica, "p")).toEqual(before);
  });

  it.each(["access_changed", "cursor_pruned", "snapshot_unavailable", "generation_changed"])("hides the draft whatever made the catalog unusable (%s)", async (reason) => {
    const { d } = await bothDrafts();
    const before = await kept(d.replica, "p");
    await recheck(d, reason);
    await expectNotOffered(d, "p", before);
  });

  it("locks it when the check finds the grant gone, until an exact grant", async () => {
    const { d } = await bothDrafts();
    const before = await kept(d.replica, "p");
    await recheck(d);
    await publish(d, { team: false });
    await expectLocked(d, "p", before);
    await publish(d, { frames });
    await expectLocked(d, "p", before);
    await recheckDocumentGrant(d.replica, page("p"));
    expect(await d.drafts.read("p")).toMatchObject({ text: TYPED });
  });

  it("keeps the account's own draft in sight, to copy and discard", async () => {
    const { d, own } = await bothDrafts();
    await recheck(d);
    expect(await own.read()).toEqual({ text: MINE, issue: "forbidden" });
    await d.drafts.discard("mine");
    expect(await kept(d.replica, "mine")).toMatchObject({ rows: [], typed: [], draft: [{ retired: 1 }] });
  });

  it("keeps text recovered from the account's own page in sight, though the page is gone", async () => {
    const { d } = await bothDrafts();
    await d.drafts.discard("mine");
    await d.replica.write((tx) => storeDetachedText(tx, "mine", RECOVERED_TEXT, recoveryUpdate(MINE), true));
    await d.replica.write((tx) => tx.run({ table: "sync_frames", key: "page:mine" }, "DELETE FROM sync_frames WHERE key = 'page:mine'"));
    await recheck(d);
    expect(await d.drafts.read("mine")).toMatchObject({ text: MINE, recovered: true });
    expect(await listedIn(d.replica)).toEqual(["mine"]);
    await d.drafts.discard("mine");
    expect(await d.drafts.read("mine")).toBeUndefined();
  });

  it("still offers what was typed in a space this iPad deleted, and hides a database row's recovery text while the row's database is listed", async () => {
    const { d } = await bothDrafts();
    await removeConfirmedSpace(d.replica, "w", d.generation(), START);
    expect((await d.replica.read<{ reset: string }>("SELECT reset FROM sync_catalog"))[0]!.reset).toBe("access_changed");
    expect(await d.drafts.read("p")).toMatchObject({ text: TYPED, recovered: true });
    expect(await listedIn(d.replica)).toContain("p");
    await d.drafts.discard("p");
    expect(await d.drafts.read("p")).toBeUndefined();

    // The same text of a row whose database the catalog lists: the check can still take that away.
    const other = await unsentRow("editor", true);
    await other.drafts.discardEdits("r1");
    await other.replica.write((tx) => storeDetachedText(tx, "r1", RECOVERED_TEXT, recoveryUpdate(TYPED), false));
    expect(await other.drafts.read("r1")).toMatchObject({ text: TYPED, recovered: true });
    const before = await kept(other.replica, "r1");
    await recheck(other);
    await expectNotOffered(other, "r1", before);
  });

  it("gives nothing to a read that the check overtakes, and still answers for the account's own page", async () => {
    const { d } = await bothDrafts();
    const { replica } = d;
    const snapshot = replica.readSnapshot.bind(replica);
    const overtaken = (id: string) => {
      vi.spyOn(replica, "readSnapshot").mockImplementationOnce(async (work) => {
        const value = await snapshot(work);
        await recheck(d);
        return value;
      });
      return d.drafts.read(id);
    };
    expect(await overtaken("p")).toBeUndefined();
    await publish(d, { frames });
    expect(await overtaken("mine")).toMatchObject({ text: MINE });
  });

  it("stores what was typed before the check began, as locked as the rest, and sends it once the grant is proven", async () => {
    const { d, team, own } = await bothDrafts();
    const { base } = (await team.read())!;
    const ownBase = (await own.read())!.base;
    await recheck(d);
    await d.drafts.save("p", `${TYPED} and more`, base);
    const before = await kept(d.replica, "p");
    expect(before.rows).toHaveLength(2);
    expect((before.saves as { typed: string }[]).map(({ typed }) => typed).sort()).toEqual([" and more", TYPED]);
    await expectNotOffered(d, "p", before);
    // Without the text it was typed on, or on a page known to be the account's own, a save is refused as before.
    await expect(d.drafts.save("p", "Typed on nothing")).rejects.toMatchObject({ code: "forbidden" });
    await expect(d.drafts.save("mine", `${MINE} and more`, ownBase)).rejects.toMatchObject({ code: "forbidden" });
    await d.flush();
    expect(sentTo(d, "p")).toEqual([]);

    await publish(d, { frames });
    expect(await team.read()).toMatchObject({ text: `${TYPED} and more`, issue: undefined });
    await d.flush();
    expect(sentTo(d, "p")).toEqual((before.rows as { operation_id: string }[]).map(({ operation_id }) => operation_id));
    expect(d.server.text("p")).toBe(`<paragraph>${TYPED} and more</paragraph>`);
  });

  it("locks what was typed before the check began with the rest when the grant is gone", async () => {
    const { d, team } = await bothDrafts();
    const { base } = (await team.read())!;
    await recheck(d);
    await d.drafts.save("p", `${TYPED} and more`, base);
    const before = await kept(d.replica, "p");
    await publish(d, { team: false });
    await expectLocked(d, "p", before);
    await expect(d.drafts.save("p", `${TYPED} and more still`, base)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("leaves offline work alone while no check is under way: the draft is edited, kept through a relaunch and discarded", async () => {
    const { d, team } = await bothDrafts();
    d.refuseWith(() => new ConnectionError("offline"));
    await d.flush();
    await team.save(`${TYPED} offline`);
    const again = await relaunch(d);
    expect(await again.drafts.authored("p")).toBe(true);
    expect(await again.drafts.read("p")).toMatchObject({ text: `${TYPED} offline`, issue: undefined, base: expect.anything() });
    await again.drafts.discard("p");
    expect(await kept(again.replica, "p")).toMatchObject({ rows: [], typed: [], saves: [], draft: [{ retired: 1 }] });
  });

  it("leaves unsent editor typing out of the page the reader shows, and out of Copy, until the grant is proven", async () => {
    const d = await device([page("p")], { team: true });
    await publish(d, { frames: [page("p")] });
    for (const [id, typed] of [["p", TYPED], ["mine", MINE]] as const) {
      const theirs = author();
      d.server.web(id, theirs.append("theirs"));
      await d.download(d.server.snapshot(id).update, id);
      await d.type(theirs.append(typed), typed, id);
    }
    await d.drafts.journal.settled();
    const shown = async (id: string) => {
      const value = await d.replica.readSnapshot((tx) => readShownDocument(tx, id));
      const doc = new Y.Doc();
      Y.applyUpdate(doc, value!.body);
      const text = doc.getXmlFragment(DOCUMENT_FIELD).toString();
      doc.destroy();
      return text;
    };
    const both = async () => ({ shown: await shown("p"), copy: await d.drafts.editorTyped("p"), block: await d.drafts.editorBlock("p") });
    const before = await both();
    expect(before.shown).toContain(TYPED);
    expect(before.copy).toBe(TYPED);
    await recheck(d);
    expect(await both()).toEqual({ shown: "<paragraph>theirs</paragraph>", copy: undefined, block: undefined });
    expect(await shown("mine")).toContain(MINE);
    expect(await d.drafts.editorTyped("mine")).toBe(MINE);
    await publish(d, { frames: [page("p")] });
    expect(await both()).toEqual(before);
  });
});

/**
 * A change typed on an open shared page while it could be edited (`typing`), whose save comes after access ended. The
 * ordinary save stays refused, and `keepOvertaken` stores it under the lock and nowhere else.
 */
describe("a change typed on a shared page before the lock that its save comes after", () => {
  const MORE = `${TYPED} and more`;
  const frames = [database(), page("p")];
  const locks = ({ replica }: Pick<Device, "replica">) => replica.read("SELECT page_id, workspace_id, database_id, generation FROM document_edit_holds");

  /** Shared page `p` open with `TYPED` in its draft, unsent or, with `sent`, on the server, and what a change typed now has to show. */
  async function typedOn(sent = false) {
    const d = await rowsDevice([], { team: true });
    await publish(d, { frames });
    const draft = await draftRow(d, "p", null);
    await draft.save(TYPED);
    if (sent) await d.flush();
    const base = (await draft.read())!.base!;
    const typing = d.drafts.typing("p")!;
    expect(typing).toMatchObject({ createId: "create-p", session: d.session(), generation: d.generation(), workspaceId: "w" });
    return { d, base, typing };
  }
  type Drafts = Awaited<ReturnType<typeof typedOn>>["d"];

  it("joins the locked work, which stays as it was byte for byte, while an ordinary save is refused as before", async () => {
    const { d, base, typing } = await typedOn();
    const before = await kept(d.replica, "p");
    await publish(d, { team: false });
    await expectLocked(d, "p", before);
    const lock = await locks(d);
    await expect(d.drafts.save("p", MORE, base)).rejects.toMatchObject({ code: "forbidden" });

    const next = await d.drafts.keepOvertaken("p", MORE, base, typing);
    expect(next).toBeInstanceOf(Uint8Array);
    const after = await kept(d.replica, "p");
    expect(after.rows).toHaveLength(2);
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect((after.saves as { typed: string }[]).map(({ typed }) => typed).sort()).toEqual([" and more", TYPED]);
    expect(after.draft).toEqual(before.draft);
    expect(await locks(d)).toEqual(lock);
    await expectLocked(d, "p", after);
    // The same text once more is no second change, and a save on the new base is refused as well.
    expect(await d.drafts.keepOvertaken("p", MORE, next, typing)).toEqual(next);
    await expect(d.drafts.save("p", `${MORE} still`, next)).rejects.toMatchObject({ code: "forbidden" });
    await expectLocked(d, "p", after);
    await d.flush();
    expect(sentTo(d, "p")).toEqual([]);

    // The app started again: as locked, and what an earlier launch's page was typed under proves nothing.
    await d.replica.close();
    const replica = await d.manager.open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    const again = {
      ...d,
      replica,
      drafts: new DocumentDrafts(
        replica,
        () => true,
        d.newId,
        () => true,
        () => START,
      ),
    };
    again.drafts.retain("p");
    expect(again.drafts.typing("p")).toBeUndefined();
    expect(await again.drafts.keepOvertaken("p", `${MORE} still`, next, typing)).toBeUndefined();
    await expectLocked(again, "p", after);
    await publish(again, { frames });
    await expectLocked(again, "p", after);
    await recheckDocumentGrant(replica, page("p"));
    expect(await again.drafts.read("p")).toMatchObject({ text: MORE, issue: undefined });
  });

  it.each([
    ["its space goes", { team: false }],
    ["the account may only read it now", { frames: [database(), { ...page("p"), role: "viewer" as const }] }],
  ])("is stored with a lock of its own when nothing else was unsent as %s", async (_how, end) => {
    const { d, base, typing } = await typedOn(true);
    await publish(d, end);
    expect(await locks(d)).toEqual([]);
    await expect(d.drafts.save("p", MORE, base)).rejects.toMatchObject({ code: "forbidden" });
    expect(await d.drafts.keepOvertaken("p", MORE, base, typing)).toBeInstanceOf(Uint8Array);
    expect(await locks(d)).toEqual([{ page_id: "p", workspace_id: "w", database_id: null, generation: d.generation() }]);
    const after = await kept(d.replica, "p");
    expect(after).toMatchObject({ rows: [expect.anything()], saves: [{ typed: " and more" }], aside: [], draft: [{ retired: 0, recovery_text: null }] });
    await expectLocked(d, "p", after);
    await publish(d, { frames });
    await expectLocked(d, "p", after);
    await recheckDocumentGrant(d.replica, page("p"));
    await d.download(d.server.snapshot("p").update, "p");
    expect(await d.drafts.read("p")).toMatchObject({ text: MORE, issue: undefined });
  });

  it("is stored with a lock of its own when a sent row's database no longer lists it", async () => {
    const d = await rowsDevice([], { team: true });
    await publish(d, { frames: [database()] });
    const draft = await draftRow(d);
    await draft.save(TYPED);
    await d.flush();
    const { base } = (await draft.read())!;
    const typing = d.drafts.typing("own")!;
    expect(typing).toMatchObject({ workspaceId: "w", databaseId: DB });
    await d.remove("own");
    expect(await locks(d)).toEqual([]);
    expect(await d.drafts.keepOvertaken("own", MORE, base, typing)).toBeInstanceOf(Uint8Array);
    expect(await locks(d)).toEqual([{ page_id: "own", workspace_id: "w", database_id: DB, generation: d.generation() }]);
    await expectLocked(d, "own", await kept(d.replica, "own"));
  });

  /** What happens after the change was typed, and whether `TYPED` had been sent then. */
  const others: [string, boolean, (d: Drafts) => Promise<unknown>][] = [
    ["nothing ended access", false, async () => undefined],
    ["someone locked the page", false, (d) => publish(d, { frames: [database(), { ...page("p"), locked: true }] })],
    ["the page went to the trash", false, (d) => publish(d, { frames: [database()], trash: ["p"] })],
    ["access is only being checked", false, (d) => d.replica.write((tx) => markReset(tx, "access_changed"))],
    [
      "the draft was discarded before the space went",
      false,
      async (d) => {
        await d.drafts.discard("p");
        await publish(d, { team: false });
      },
    ],
    ["this iPad deleted the space", true, (d) => removeConfirmedSpace(d.replica, "w", d.generation(), START)],
    ["another session signed in", false, (d) => d.publish([database()], { session: "session-2" })],
    ["the server was restored", false, (d) => d.publish([database()], { generation: RESTORED })],
  ];
  it.each(others)("stores nothing and locks nothing when %s, then or once the space goes", async (_what, sent, happen) => {
    const { d, base, typing } = await typedOn(sent);
    await happen(d);
    const before = await kept(d.replica, "p");
    const lock = await locks(d);
    expect(await d.drafts.keepOvertaken("p", MORE, base, typing)).toBeUndefined();
    expect(await kept(d.replica, "p")).toEqual(before);
    expect(await locks(d)).toEqual(lock);
    await publish(d, { team: false });
    expect(await d.drafts.keepOvertaken("p", MORE, base, typing)).toBeUndefined();
    expect((await kept(d.replica, "p")).rows).toEqual(before.rows);
  });

  it("has nothing to show on the account's own page, nor once access came into question until a read gives the text again", async () => {
    const { d, typing } = await typedOn();
    const own = await draftRow(d, "mine", null);
    await own.save(MINE);
    expect(await own.read()).toMatchObject({ text: MINE, issue: undefined });
    expect(d.drafts.typing("mine")).toBeUndefined();

    expect(d.drafts.typing("p")).toBe(typing);
    await d.replica.write((tx) => markReset(tx, "access_changed"));
    expect(d.drafts.typing("p")).toBeUndefined();
    expect(await d.drafts.read("p")).toBeUndefined();
    expect(d.drafts.typing("p")).toBeUndefined();
    await publish(d, { frames });
    expect(d.drafts.typing("p")).toBeUndefined();
    expect(await d.drafts.read("p")).toMatchObject({ text: TYPED });
    expect(d.drafts.typing("p")).toBe(typing);
  });
});

/**
 * The same instant with the other ends of access: a policy deadline, which locks the account's own pages too, and a
 * role that only reads. Whatever was unsent before stays with it, over relaunches and catalogs, and all of it is sent
 * once after the page's exact proof.
 */
describe("the last change typed before access ended", () => {
  const MORE = `${TYPED} and more`;
  const frames = [database(), page("p")];
  const viewer = [database(), { ...page("p"), role: "viewer" as const }];
  const locks = (replica: Replica) => replica.read<{ page_id: string; workspace_id: string }>("SELECT page_id, workspace_id FROM document_edit_holds");
  const origins = (replica: Replica) => replica.read("SELECT page_id, workspace_id FROM document_personal_origins");
  const operations = (work: Awaited<ReturnType<typeof kept>>) => (work.rows as { operation_id: string }[]).map(({ operation_id }) => operation_id);

  /** Live policies that end one second after each read for space `w`, and nine seconds after it for the account. */
  function livePolicy({ owned = false } = {}) {
    let elapsedMs = 0;
    const transport: Partial<SyncTransport> = {
      clientPolicy: async (_session, workspace, _signal, observe) => {
        const now = 1_000 + elapsedMs;
        observe?.({ mode: "enabled", serverTime: String(now), authorizedUntil: String(now + (workspace ? 1_000 : 9_000)) });
        return { revision: 1, instanceRevision: 1, limits: {}, features: {}, storage: null, ...(workspace && owned && { ownedByCurrentAccount: true }) };
      },
      policyClock: () => ({ bootId: "boot", elapsedMs, wallMs: 1_000 + elapsedMs }),
    };
    return {
      /** Reads the policies again, and proves the page as `recheckDocumentGrant` does. */
      renew: (replica: Replica, id: string) => recheckDocumentGrant(replica, page(id, id === "mine" ? "own" : "w"), transport),
      pass: (ms: number) => void (elapsedMs += ms),
      /** What the engine's own timer does as a deadline passes. */
      enforce: (replica: Replica) => SyncEngine.open(replica, { transport } as SyncServices).checkPolicyDeadlines(),
    };
  }

  /** Page `id` open under a live policy with `TYPED` in its draft, unsent or, with `sent`, on the server. */
  async function open(id: string, sent: boolean, options?: Parameters<typeof livePolicy>[0]) {
    const d = await rowsDevice([], { team: true });
    await publish(d, { frames });
    const policy = livePolicy(options);
    await policy.renew(d.replica, id);
    const draft = await draftRow(d, id, null);
    await draft.save(TYPED);
    if (sent) await d.flush();
    const base = (await draft.read())!.base!;
    const typing = d.drafts.typing(id)!;
    expect(typing).toMatchObject({ workspaceId: id === "mine" ? "own" : "w", createId: `create-${id}` });
    const earlier = d.requests.length;
    return { d, policy, base, typing, sentSince: () => d.requests.slice(earlier).flatMap(({ ids }) => ids) };
  }

  async function relaunch(d: Pick<Device, "replica" | "manager" | "newId">, id: string) {
    await d.replica.close();
    const replica = await d.manager.open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    const drafts = new DocumentDrafts(
      replica,
      () => true,
      d.newId,
      () => true,
      () => START,
    );
    drafts.retain(id);
    return { replica, drafts };
  }

  describe.each([
    ["with earlier typing unsent", false],
    ["with nothing else unsent", true],
  ])("%s", (_work, sent) => {
    it.each([
      ["a shared page", "p", "before the lock is written"],
      ["a shared page", "p", "after the lock is written"],
      ["the account's own page", "mine", "before the lock is written"],
      ["the account's own page", "mine", "after the lock is written"],
    ])("is kept on %s (%s) whose policy deadline passed, its save refused %s, and is sent once after renewal", async (_page, id, when) => {
      const { d, policy, base, typing, sentSince } = await open(id, sent);
      const before = await kept(d.replica, id);
      policy.pass(10_000);
      expect(d.drafts.typing(id)).toBeUndefined();
      if (when.startsWith("after")) await policy.enforce(d.replica);
      await expect(d.drafts.save(id, MORE, base)).rejects.toMatchObject({ code: "forbidden" });
      expect(await d.drafts.keepOvertaken(id, MORE, base, typing)).toBeInstanceOf(Uint8Array);
      await policy.enforce(d.replica);

      const after = await kept(d.replica, id);
      expect(after.rows).toHaveLength(before.rows.length + 1);
      expect(after.rows.slice(0, before.rows.length)).toEqual(before.rows);
      expect(await locks(d.replica)).toEqual([{ page_id: id, workspace_id: id === "mine" ? "own" : "w" }]);
      await expectLocked(d, id, after);
      // Listed again is no proof, and the deadline stays passed: nothing is shown or sent.
      await publish(d, { frames });
      await expectLocked(d, id, after);
      await d.flush();
      expect(sentSince()).toEqual([]);

      await policy.renew(d.replica, id);
      expect(await locks(d.replica)).toEqual([]);
      if (sent) await d.download(d.server.snapshot(id).update, id);
      expect(await d.drafts.read(id)).toMatchObject({ text: MORE, issue: undefined });
      await d.flush();
      await d.flush();
      expect(sentSince()).toEqual(operations(after));
      expect(d.server.text(id)).toBe(`<paragraph>${MORE}</paragraph>`);
      expect((await kept(d.replica, id)).rows).toEqual([]);
    });

    it.each([
      ["its space went", { team: false }],
      ["the account may only read it", { frames: viewer }],
    ])("stays locked over relaunches and catalogs once %s, and is sent once after its proof", async (_how, end) => {
      const { d, policy, base, typing, sentSince } = await open("p", sent);
      const before = await kept(d.replica, "p");
      // The save waits its turn behind the catalog that ends access.
      const [, refused] = await Promise.allSettled([publish(d, end), d.drafts.save("p", MORE, base)]);
      expect(refused).toMatchObject({ status: "rejected", reason: { code: "forbidden" } });
      expect(await d.drafts.keepOvertaken("p", MORE, base, typing)).toBeInstanceOf(Uint8Array);
      const after = await kept(d.replica, "p");
      expect(after.rows).toHaveLength(before.rows.length + 1);
      await publish(d, end);
      await expectLocked(d, "p", after);
      await d.flush();
      expect(sentSince()).toEqual([]);

      const again = { ...d, ...(await relaunch(d, "p")) };
      await expectLocked(again, "p", after);
      for (const catalog of [end, { frames: viewer }, { frames }]) {
        await publish(again, catalog);
        await expectLocked(again, "p", after);
      }

      const ids: string[] = [];
      const context: SendContext = {
        wire: {
          send: async (pageId, generation, updates, beforeSend, strict = false) => {
            const guard = await beforeSend();
            const start = async () => {
              ids.push(...updates.map((update) => update.id));
              d.server.handle(pageId, generation, updates, strict);
            };
            await (guard ? guard(start) : start());
          },
          snapshot: async (pageId) => d.server.snapshot(pageId),
        },
        online: () => true,
        refresh: async () => {},
        strict: () => false,
      };
      await again.drafts.sender.flush(context);
      expect(ids).toEqual([]);
      // Renewed policies release it with the page's proof, and give the page's body back.
      await policy.renew(again.replica, "p");
      expect(await locks(again.replica)).toEqual([]);
      if (sent) {
        await again.replica.write((tx) =>
          tx.run(
            { table: "download_pages", key: "p" },
            `INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES ('p', 'document', ?, 'v1', ?)
             ON CONFLICT(page_id) DO UPDATE SET body = excluded.body, generation = excluded.generation`,
            [d.generation(), d.server.snapshot("p").update],
          ),
        );
      }
      expect(await again.drafts.read("p")).toMatchObject({ text: MORE, issue: undefined });
      for (let pass = 0; pass < 2; pass++) await again.drafts.sender.flush(context);
      expect(ids).toEqual(operations(after));
      expect(d.server.text("p")).toBe(`<paragraph>${MORE}</paragraph>`);
      expect((await kept(again.replica, "p")).rows).toEqual([]);
    });
  });

  it("is kept when the deadline passed while the catalog awaits a grant check, which alone locks nothing", async () => {
    const { d, policy, base, typing } = await open("p", true);
    await d.replica.write((tx) => markReset(tx, "access_changed"));
    policy.pass(10_000);
    expect(await d.drafts.keepOvertaken("p", MORE, base, typing)).toBeInstanceOf(Uint8Array);
    expect(await locks(d.replica)).toEqual([{ page_id: "p", workspace_id: "w" }]);
    await policy.renew(d.replica, "p");
    await d.download(d.server.snapshot("p").update, "p");
    expect(await d.drafts.read("p")).toMatchObject({ text: MORE, issue: undefined });
  });

  it("stays the person's own in a space the live policy confirms as theirs, as what was unsent before it", async () => {
    for (const sent of [false, true]) {
      const { d, policy, base, typing } = await open("p", sent, { owned: true });
      expect(typing.personal).toBe(true);
      policy.pass(10_000);
      expect(await d.drafts.keepOvertaken("p", MORE, base, typing)).toBeInstanceOf(Uint8Array);
      expect(await origins(d.replica)).toEqual([{ page_id: "p", workspace_id: "w" }]);
    }
    // In a team's space it is not, though the account owns the space there.
    const { d, policy, base, typing } = await open("p", false);
    expect(typing.personal).toBe(false);
    policy.pass(10_000);
    expect(await d.drafts.keepOvertaken("p", MORE, base, typing)).toBeInstanceOf(Uint8Array);
    expect(await origins(d.replica)).toEqual([]);
  });

  it.each([
    ["the draft was discarded", (d: Device) => d.drafts.discard("mine")],
    ["the server was restored", (d: Device) => d.publish([database()], { generation: RESTORED })],
    ["another session signed in", (d: Device) => d.publish([database()], { session: "session-2" })],
  ])("brings nothing back on the account's own page when %s before the deadline passed", async (_what, happen) => {
    const { d, policy, base, typing } = await open("mine", false);
    await happen(d);
    const before = await kept(d.replica, "mine");
    policy.pass(10_000);
    expect(await d.drafts.keepOvertaken("mine", MORE, base, typing)).toBeUndefined();
    expect(await kept(d.replica, "mine")).toEqual(before);
  });

  it("brings nothing back once this iPad deleted the page for good, or asked to trash it", async () => {
    const deleted = await open("p", false);
    await deleted.d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "p", START));
    const text = await kept(deleted.d.replica, "p");
    expect(await deleted.d.drafts.keepOvertaken("p", MORE, deleted.base, deleted.typing)).toBeUndefined();
    await publish(deleted.d, { team: false });
    expect(await deleted.d.drafts.keepOvertaken("p", MORE, deleted.base, deleted.typing)).toBeUndefined();
    expect((await kept(deleted.d.replica, "p")).rows).toEqual(text.rows);

    const trashing = await open("p", false);
    await requestTrash(trashing.d, "p");
    const before = await kept(trashing.d.replica, "p");
    expect(await trashing.d.drafts.keepOvertaken("p", MORE, trashing.base, trashing.typing)).toBeUndefined();
    expect(await kept(trashing.d.replica, "p")).toEqual(before);
    expect(await locks(trashing.d.replica)).toEqual([]);
  });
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
