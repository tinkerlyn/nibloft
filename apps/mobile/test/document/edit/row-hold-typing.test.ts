import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { endAccountDocumentAccess } from "../../../src/document/edit/access";
import { acknowledgeDocumentUpdate, appendDocumentUpdate, purgeReplicaDerivedData } from "../../../src/storage";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { purgeConfirmedPermanentDelete } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { page } from "../../downloads/fixtures";
import { author, RESTORED } from "./access-fixture";
import { scanFiles, scanReplica } from "./replica-scan";
import { database, DB, SERVER } from "./row-fixture";
import { expectEnded, expectHeld, expectSentAfterRestore, TYPED, unsentRow, type UnsentRow } from "./row-hold-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

/**
 * Where the typing of a held row body shows while its hold lasts (src/document/edit/README.md, "Every state and
 * event"): once in the recovery list and once in the reader, whether it is in a draft's rows, in editor rows or in
 * both, and never with other people's text. The state tables (`row-hold-table.test.ts`) check it in every cell.
 */

const rowFrame = (id = "r1"): PageFrame => ({ ...page(id), kind: "row", parentId: DB }) as PageFrame;
/** Typed in the editor into a row whose draft lasts too. */
const EDITED = "kvwtypedineditor";
/** What an end of access keeps of a row with both, and what the reader offers while it is held. */
const BOTH = `${EDITED}\n${TYPED}`;

const listings = async (d: UnsentRow) => (await d.sidebarRecovery()).filter((id) => id === "r1").length;
const deleteHere = (d: UnsentRow, id: string) => d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, id, Date.now()));

/** Row `r1` with unsent editor rows, listed by the catalog itself, trashed on the web, then dropped: held. */
async function heldEditorRow() {
  const d = await unsentRow("editor");
  await d.publish([database(), rowFrame()]);
  await d.remove("r1");
  await d.publish([database()]);
  return d;
}

/** Row `r1` with an unsent draft row and an unsent editor row, not held yet. */
async function rowWithBoth() {
  const d = await unsentRow("draft");
  await d.type(d.ipad.append(EDITED), EDITED, "r1");
  await d.drafts.journal.settled();
  expect(await d.unsent()).toHaveLength(2);
  return d;
}

describe("the typing in a held row body's unsent editor rows", () => {
  it("shows once in the sidebar's recovery list and in the reader, and is not sent", async () => {
    const d = await heldEditorRow();
    await expectHeld(d);
    // A row without a hold is not offered, whatever it has unsent.
    await d.type(author().append("typed into r2"), "typed into r2", "r2");
    await d.drafts.journal.settled();
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await d.drafts.read("r2")).toBeUndefined();
    expect(await d.drafts.authored("r2")).toBe(false);
  });

  it("goes back to the page once the row can be read again, and is sent once", async () => {
    const d = await heldEditorRow();
    await expectSentAfterRestore(d);
    expect(await listings(d)).toBe(0);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await d.drafts.authored("r1")).toBe(false);
  });

  it("is offered joined as an end of access would keep it, after text recovered before", async () => {
    const d = await heldEditorRow();
    await d.replica.write((tx) => endAccountDocumentAccess(tx));
    expect(await d.recovered("r1")).toBe(TYPED);
    await d.type(d.ipad.append("more"), "more", "r1");
    await d.type(d.ipad.append(" words"), " words", "r1");
    await d.drafts.journal.settled();
    await d.publish([database(), rowFrame()]);
    expect(await d.drafts.read("r1")).toMatchObject({ text: TYPED, recovered: true });
    await d.publish([database()]);
    expect(await d.held()).toBe(true);
    // Recovered before and held now: one offer, of both.
    expect(await listings(d)).toBe(1);
    expect(await d.drafts.read("r1")).toEqual({ text: `${TYPED}\nmore words`, issue: "forbidden", edits: true });
    await deleteHere(d, "r1");
    expect(await d.recovered("r1")).toBe(`${TYPED}\nmore words`);
    expect(await listings(d)).toBe(1);
  });

  it("offers nothing for rows that typed nothing, which an end of access would drop too", async () => {
    const d = await unsentRow("editor");
    await d.replica.write((tx) => tx.run({ table: "document_edits", key: "r1" }, "UPDATE document_edits SET typed = ? WHERE page_id = 'r1'", ["\n"]));
    await d.remove("r1");
    expect(await d.held()).toBe(true);
    expect(await listings(d)).toBe(0);
    expect(await d.drafts.read("r1")).toBeUndefined();
    await deleteHere(d, "r1");
    expect(await d.recovered("r1")).toBeUndefined();
  });

  it("stays offered through Retry, which lifts the page's block and sends nothing while the row is held; restored, it is sent once", async () => {
    const d = await heldEditorRow();
    expect(await d.head("r1")).toBe("gone");
    await d.drafts.retry("r1");
    expect(await d.head("r1")).toBeNull();
    await d.flush();
    expect(d.requests).toEqual([]);
    expect(await d.held()).toBe(true);
    expect(await listings(d)).toBe(1);
    expect(await d.drafts.read("r1")).toEqual({ text: TYPED, issue: "forbidden", edits: true });
    await expectSentAfterRestore(d);
  });

  it("is gone for good after Discard: nothing is offered, kept or sent, and the restored row starts without a block", async () => {
    const d = await heldEditorRow();
    const reset = vi.spyOn(d.drafts.sender, "reset");
    await d.drafts.discard("r1");
    expect(reset).toHaveBeenCalledWith("r1");
    expect(await d.held()).toBe(false);
    expect(await listings(d)).toBe(0);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await d.drafts.authored("r1")).toBe(false);
    expect(await scanFiles(d.replica, d.root, [TYPED])).toEqual([]);
    await d.publish([database(), rowFrame()]);
    await d.upsert("r1");
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    expect(d.sent()).toEqual([]);
    expect((await d.head("r1")) ?? null).toBeNull();
    expect(d.server.text("r1")).not.toContain(TYPED);
  });

  it("Discard of a row released meanwhile deletes the recovery text only: its unsent rows are the page's again", async () => {
    const d = await heldEditorRow();
    await d.publish([database(), rowFrame()]);
    expect(await d.held()).toBe(false);
    await d.drafts.discard("r1");
    expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
  });

  it("waits, unlisted, while the account's recovery is pending, like every other offer", async () => {
    const d = await heldEditorRow();
    await d.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'sign_out', 'choice')"));
    expect(await listings(d)).toBe(0);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect(await d.drafts.authored("r1")).toBe(false);
  });

  it("tells the sidebar when a batch holds the row, when one releases it, and on Discard", async () => {
    const d = await unsentRow("editor");
    const engine = SyncEngine.open(d.replica, {
      transport: { supportsSidebarCommands: () => true } as SyncTransport,
      digest: async () => new Uint8Array(32),
      randomBytes,
    });
    const listed: (string[] | undefined)[] = [];
    const next = async (change: () => Promise<unknown>) => {
      let told = 0;
      const stop = engine.subscribeSidebar(() => told++, true);
      await change();
      stop();
      expect(told).toBeGreaterThan(0);
      listed.push((await engine.readSidebarSnapshot()).tree.documentRecovery);
    };
    await next(() => d.remove("r1"));
    await next(() => d.upsert("r1"));
    await next(() => d.remove("r1"));
    await next(() => d.drafts.discard("r1"));
    expect(listed).toEqual([["r1"], undefined, ["r1"], undefined]);
  });
});

describe("a held row with both a draft and editor rows", () => {
  for (const [name, end] of [
    ["this iPad deletes the row for good", (d: UnsentRow) => deleteHere(d, "r1")],
    ["this iPad deletes its database for good", (d: UnsentRow) => deleteHere(d, DB)],
    ["the account recovery scrub", (d: UnsentRow) => d.replica.write((tx) => endAccountDocumentAccess(tx))],
  ] as const) {
    it(`lists its typing once and shows both texts once; when ${name}, the same text is offered, once`, async () => {
      const d = await rowWithBoth();
      await d.remove("r1");
      expect(await d.held()).toBe(true);
      expect(await listings(d)).toBe(1);
      expect(await d.drafts.read("r1")).toEqual({ text: BOTH, issue: "forbidden", edits: true });
      await end(d);
      expect(await d.held()).toBe(false);
      expect(await d.recovered("r1")).toBe(BOTH);
      expect(await listings(d)).toBe(1);
      expect(await d.drafts.read("r1")).toMatchObject({ text: BOTH, recovered: true });
      await d.flush();
      expect(d.sent()).toEqual([]);
    });
  }

  it("still lists it once in a catalog of another restore generation or session", async () => {
    for (const options of [{ generation: RESTORED }, { session: "session-2" }]) {
      const d = await rowWithBoth();
      await d.remove("r1");
      await d.publish([database()], options);
      expect(await listings(d)).toBe(1);
      expect(await d.drafts.read("r1")).toMatchObject({ text: BOTH });
    }
  });

  it("shows the typing of both, read-only, even while the draft could still be edited (its row not created yet)", async () => {
    const d = await rowWithBoth();
    await d.replica.write((tx) =>
      tx.run(
        { table: "sync_outbox" },
        `INSERT INTO sync_outbox(id, session, generation, command, state, effect) VALUES ('create-r1', ?, ?, ?, 'queued', '{}')`,
        [d.session(), d.generation(), JSON.stringify({ id: "create-r1", type: "row.create", payload: { id: "r1", databaseId: DB } })],
      ),
    );
    await d.remove("r1");
    expect(await d.held()).toBe(true);
    expect(await d.drafts.read("r1")).toEqual({ text: BOTH, issue: "forbidden", edits: true });
  });

  it("loses only what the server took when one of the two is acknowledged by a late reply", async () => {
    const d = await rowWithBoth();
    await d.remove("r1");
    await d.replica.write((tx) => acknowledgeDocumentUpdate(tx, "r1", d.before[0]!));
    expect(await d.held()).toBe(true);
    expect(await listings(d)).toBe(1);
    expect(await d.drafts.read("r1")).toMatchObject({ text: EDITED });
  });

  it("Discard ends both for good", async () => {
    const d = await rowWithBoth();
    await d.remove("r1");
    expect(await d.head("r1")).toBe("gone");
    await d.drafts.discard("r1");
    expect(await d.held()).toBe(false);
    expect(await listings(d)).toBe(0);
    expect(await d.drafts.read("r1")).toBeUndefined();
    expect((await d.head("r1")) ?? null).toBeNull();
    expect(await scanFiles(d.replica, d.root, [TYPED, EDITED])).toEqual([]);
  });
});

/** The end of the server's line in row `r1`, which Enter in the middle of the line moves to a new paragraph. */
const TAIL = `${SERVER}r1 omega`;

/** Row `r1`, whose unsent row is Enter after "alpha " in the server's line: its bytes carry a copy of the line's end. */
async function splitRow(kind: "draft" | "editor") {
  const d = await unsentRow(kind);
  const writer = author();
  writer.receive(d.server.snapshot("r1").update);
  const split = writer.split(0, "alpha ".length);
  if (kind === "editor") await d.type(split, "\n", "r1");
  else {
    const op = d.newId();
    await d.replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "r1", operationId: op, bytes: split, origin: "local" });
      yield* tx.run({ table: "document_draft_edits", key: "r1" }, "INSERT INTO document_draft_edits VALUES (?, 'r1', ?)", [op, "\n"]);
    });
  }
  await d.drafts.journal.settled();
  await d.remove("r1");
  expect(await d.held()).toBe(true);
  // The copy is on the iPad, in the unsent row's bytes, until the hold ends.
  expect(await scanReplica(d.replica, [TAIL])).toEqual(["document_updates.bytes"]);
  return d;
}

describe.each(["draft", "editor"] as const)("a held row whose unsent %s rows carry a copy of someone else's text", (kind) => {
  it("shows only the characters typed, as an end of access keeps them", async () => {
    const d = await splitRow(kind);
    const reader = await d.drafts.read("r1");
    expect(JSON.stringify(reader)).not.toContain(SERVER);
    // The draft's save deleted the end of their line to move it, which is all the reader can tell of it (`missing`). The
    // editor records each character as it is typed.
    expect(reader).toEqual({ text: `${TYPED}\n`, issue: "forbidden", ...(kind === "draft" ? { missing: true } : { edits: true }) });
    expect(await listings(d)).toBe(1);
    await deleteHere(d, "r1");
    expect(await d.recovered("r1")).toBe(reader!.text);
    expect(await scanReplica(d.replica, [SERVER + "r1"])).toEqual([]);
  });

  it("access revoked for good, then the recovery scrub: only the typing is left, and after Discard nothing is", async () => {
    const d = await splitRow(kind);
    await d.publish([]);
    await d.replica.write(function* (tx) {
      yield* endAccountDocumentAccess(tx);
      yield* purgeReplicaDerivedData(tx);
    });
    expect(await scanFiles(d.replica, d.root, [SERVER])).toEqual([]);
    expect(await d.held()).toBe(false);
    expect(await d.unsent()).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM document_edits UNION ALL SELECT 1 FROM document_heads UNION ALL SELECT 1 FROM document_draft_edits")).toEqual([]);
    expect(await d.recovered("r1")).toBe(`${TYPED}\n`);
    await d.drafts.discard("r1");
    expect(await d.recovered("r1")).toBeUndefined();
    expect(await scanFiles(d.replica, d.root, [SERVER, TYPED])).toEqual([]);
  });
});

it("ends as a held draft's typing does when this iPad deletes the row for good", async () => {
  const d = await heldEditorRow();
  await deleteHere(d, "r1");
  await expectEnded(d);
});
