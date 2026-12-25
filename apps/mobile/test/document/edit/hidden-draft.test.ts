import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { applyUpdate, ContentString, decodeUpdate, Doc, mergeUpdates, XmlElement, XmlText } from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { markReset, purgeConfirmedPermanentDelete } from "../../../src/sync/catalog";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { identity, page } from "../../downloads/fixtures";
import { DocumentDrafts } from "../../../src/document/drafts";
import { ownDraftText, recordDraftText, recoveryUpdate } from "../../../src/document/edit/access";
import { outOfView } from "../../../src/document/edit/rows";
import { addedText } from "../../../src/document/edit/typed";
import { acknowledgeDocumentUpdate, appendDocumentUpdate } from "../../../src/storage";
import { author, cleanup, RESTORED } from "./access-fixture";
import { scanFiles, scanReplica } from "./replica-scan";
import { database, DB, draftRow, requestTrash, rowsDevice, SERVER } from "./row-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

// Each test builds a device with a database of its own, a second or more each, and longer on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

/**
 * What the reader offers of a draft while the iPad would not show its page's body (`draftOutOfView`): the note as the
 * person left it when nobody else's text can be in it, otherwise what the saves recorded, and never a copy of someone
 * else's text. Drafts are what installed builds edit with, so each history goes through the app's own save path.
 */

type Rows = Awaited<ReturnType<typeof rowsDevice>>;
const rows = () => rowsDevice(["r1", "r2"]);

type Opened = { d: Rows; draft: Awaited<ReturnType<typeof draftRow>> };
/** The draft of a database row: `own` holds nothing yet, `r1` someone else's line. */
const row = async (id: string): Promise<Opened> => {
  const d = await rows();
  return { d, draft: await draftRow(d, id) };
};
/** The same for a page of the catalog's own, made on this iPad, under page `top`; `team`: in a shared space. */
const own = async (id: string, team = false): Promise<Opened> => {
  const d = await rowsDevice(["r2"], { team });
  await d.publish([database(), page("top"), { ...page(id), parentId: "top" }]);
  if (id === "r1") {
    d.server.web(id, author().append(`alpha ${SERVER}r1 omega`));
    await d.download(d.server.snapshot(id).update, id);
  }
  return { d, draft: await draftRow(d, id, null) };
};

/** The ways a page leaves the reader's view with its draft unsent. */
const hidden: [string, (id: string) => Promise<Opened>, (d: Rows, id: string) => Promise<unknown>][] = [
  ["a held row: its database's batch leaves it out", row, (d, id) => d.remove(id)],
  ["a held row: its database is in the trash", row, (d) => d.publish([], { trash: [DB] })],
  ["a row not held: the account's access is being checked again", row, (d) => d.replica.write((tx) => markReset(tx, "grants_changed"))],
  ["a page in the trash", own, (d, id) => d.publish([database(), page("top")], { trash: [id] })],
  ["a page under a page in the trash", own, (d) => d.publish([database()], { trash: ["top"] })],
];

describe.each(hidden)("a draft that holds nobody else's text, %s", (_name, open, hide) => {
  it.each([
    ["a word replaced by one that shares letters with it", ["Call Anna at 5", "Call Anton tomorrow"]],
    ["text deleted, then typed before what stays", ["Salary 4000", "Salary ", "Salary to discuss", "My salary to discuss"]],
    ["a change in the first of two lines", ["Meet Anna on Tuesday", "Meet Anna on Tuesday\nBring the contract", "Meet Anna on Thursday\nBring the contract"]],
    ["an empty line kept at the top", ["Title", "\nTitle"]],
    ["everything deleted", ["Never mind", ""]],
  ])("shows it as the person left it: %s", async (_change, saves) => {
    const { d, draft } = await open("own");
    await draft.save(...saves);
    expect(await draft.text()).toBe(saves.at(-1));
    await hide(d, "own");
    expect(await d.replica.readSnapshot((tx) => outOfView(tx, "own"))).toBe(true);
    expect(await draft.read()).toEqual({ text: saves.at(-1), issue: "forbidden" });
  });

  it("shows the whole note when its unsent part changes what this iPad already sent, and that part alone when it stands alone", async () => {
    const { d, draft } = await open("own");
    await draft.save("Call Anna at 5");
    await d.flush();
    expect(d.server.text("own")).toContain("Call Anna at 5");
    await draft.save("Call Anton at 6");
    await hide(d, "own");
    expect(await draft.read()).toEqual({ text: "Call Anton at 6", issue: "forbidden" });
  });
});

it("shows a note whose saves recorded nothing (build 11) as the person left it", async () => {
  const d = await rows();
  const draft = await draftRow(d);
  await draft.save("Call Anna at 5", "Call Anton tomorrow");
  await d.replica.write((tx) => tx.run({ table: "document_draft_edits", key: "own" }, "DELETE FROM document_draft_edits WHERE page_id = 'own'"));
  await d.remove("own");
  expect(await draft.text()).toBe("Call Anton tomorrow");
});

it("shows it after text recovered earlier, on a line of its own", async () => {
  const d = await rows();
  const draft = await draftRow(d);
  await draft.save("Call Anna at 5", "Call Anton tomorrow");
  await d.replica.write((tx) =>
    tx.run({ table: "sync_detached_updates", key: "own" }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('own', 'recovered-text', ?)", [
      recoveryUpdate("recovered before"),
    ]),
  );
  await d.remove("own");
  expect(await draft.text()).toBe("recovered before\nCall Anton tomorrow");
});

describe.each(hidden)("a draft on someone else's line, %s", (_name, open, hide) => {
  it("shows none of their text after Enter in the middle of their line, and keeps what was typed", async () => {
    const { d, draft } = await open("r1");
    const theirs = `alpha ${SERVER}r1 omega`;
    expect(await draft.text()).toBe(theirs);
    await draft.save(`alpha \n${SERVER}r1 omega`, `alpha \n${SERVER}r1 omega and mine`);
    await hide(d, "r1");
    const read = await draft.read();
    expect(JSON.stringify(read)).not.toMatch(new RegExp(`${SERVER}|alpha|omega`));
    // Nothing is missing. The save deleted the end of their line to move it, and a letter typed over the same letter of
    // theirs looks the same, so the reader says that some may be: chosen over a letter lost without a word.
    expect(read).toEqual({ text: " and mine", issue: "forbidden", missing: true });
  });

  it("shows an empty text, with nothing to copy, when nothing was typed, and says that some may be missing (the same choice)", async () => {
    const { d, draft } = await open("r1");
    await draft.save(`alpha \n${SERVER}r1 omega`);
    await hide(d, "r1");
    expect(await draft.read()).toEqual({ text: "", issue: "forbidden", missing: true });
  });

  // Known limit (README, "A draft out of view"): what each save recorded, joined, not the line as it was left. The line
  // stands on a paragraph the iPad no longer holds, so its place cannot be worked out from the draft's rows alone.
  it.each([
    ["a word of it replaced", ["Call Anna at 5", "Call Anton tomorrow"], { text: "Call Anna at 5", missing: true }],
    // All that was typed shows, and a part that was deleted again with it.
    ["part of it deleted", ["Salary 4000", "Salary ", "Salary to discuss"], { text: "Salary 4000to discuss" }],
  ])("shows what was recorded of a line typed below theirs, which can be old or incomplete: %s", async (_change, lines, shown) => {
    const { d, draft } = await open("r1");
    const theirs = await draft.text();
    await draft.save(...lines.map((line) => `${theirs}\n${line}`));
    await hide(d, "r1");
    expect(await draft.read()).toEqual({ ...shown, issue: "forbidden" });
  });
});

/**
 * `missing`: something the person typed may not be in the text shown, which the reader then says (`LocalDocument`).
 * Never when the text is known to hold it all, whoever else wrote on the page.
 */
describe("typing that may be missing from the text shown", () => {
  const NOTE = "Call Anna at 5 about the contract";
  /**
   * Row `r1` as someone else left it, with letter `at` of their line deleted, and NOTE typed below it in `saves` saves.
   * `old`: each in a row of its own, as build 11 wrote them, which `build11` then takes the records of.
   */
  async function noted(saves: number, at?: number, old = false) {
    const d = await rows();
    if (at !== undefined) {
      d.server.web("r1", removal(d.server.snapshot("r1").update, at));
      await d.download(d.server.snapshot("r1").update, "r1");
    }
    const draft = await draftRow(d, "r1");
    const theirs = await draft.text();
    const texts = Array.from({ length: saves }, (_, index) => `${theirs}\n${NOTE.slice(0, Math.ceil((NOTE.length * (index + 1)) / saves))}`);
    if (!old) await draft.save(...texts);
    else for (const text of texts) {
      d.drafts["openRows"].clear();
      await draft.save(text);
    }
    return { d, draft, whole: `${theirs}\n${NOTE}` };
  }
  const build11 = (d: Rows) =>
    d.replica.write((tx) => tx.run({ table: "document_draft_edits", key: "r1" }, "DELETE FROM document_draft_edits WHERE page_id = 'r1'"));

  // Every row carries the deletions made before it, so the first may have been the one that deleted their letter to copy
  // their line. The rows typed after it are placed on it, and are known to have deleted nothing.
  it.each([
    [1, 0, ""],
    [1, 5, ""],
    [2, 0, "out the contract"],
    [2, 5, "out the contract"],
    [4, 0, " at 5 about the contract"],
    [4, 5, " at 5 about the contract"],
    [NOTE.length, 0, "all Anna at 5 about the contract"],
    [NOTE.length, 5, "all Anna at 5 about the contract"],
  ])("a note typed on build 11 in %i saves, below a line whose letter %i was deleted: its start is missing, and it says so", async (saves, at, text) => {
    const { d, draft, whole } = await noted(saves, at, true);
    await build11(d);
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text, issue: "forbidden", missing: true });
    // Listed, also when nothing of it can be shown; whole once the row can be read again.
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    await d.upsert("r1");
    await d.download(d.server.snapshot("r1").update, "r1");
    expect(await draft.read()).toEqual({ text: whole, base: expect.anything(), issue: undefined });
  });

  it.each([1, 2, 4, NOTE.length].flatMap((saves) => [
    [saves, "typed on build 11, nothing deleted before", undefined, true] as const,
    [saves, "typed on this build, nothing deleted before", undefined, false] as const,
    [saves, "typed on this build, a letter of theirs deleted before", 0, false] as const,
    [saves, "typed on this build, a letter of theirs deleted before", 5, false] as const,
  ]))("a note in %i saves, %s (%s): whole, and nothing is said to be missing", async (saves, _name, at, old) => {
    const { d, draft } = await noted(saves, at, old);
    if (old) await build11(d);
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text: NOTE, issue: "forbidden" });
  });

  it("a save that moved a line may have typed some: says so with the text the saves before it recorded", async () => {
    const { d, draft } = await noted(1);
    const theirs = `alpha ${SERVER}r1 omega`;
    await draft.save(`${NOTE}\n${theirs}`);
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text: NOTE, issue: "forbidden", missing: true });
  });

  // The first save left the "a" their line began with, which is what deleting the rest of their line does. So the reader
  // says so of every save that deleted text of theirs.
  it.each([
    ["letter by letter", Array.from("ask Anna", (_, index) => "ask Anna".slice(0, index + 1)), "sk Anna"],
    ["in two saves", ["a", "ask Anna"], "sk Anna"],
    ["in one save, which records nothing", ["ask Anna"], ""],
  ])("a letter typed over the same letter of theirs, %s: it is missing, and it says so", async (_name, saves, text) => {
    for (const deleted of [undefined, 5]) {
      const { d, draft } = await noted(0, deleted);
      await draft.save(...saves);
      await d.remove("r1");
      expect(await draft.read()).toEqual({ text, issue: "forbidden", missing: true });
    }
  });

  it("a word of theirs deleted before a note was typed: nothing is missing, and it says so, as nothing tells the two apart", async () => {
    const { d, draft } = await noted(0);
    await draft.save(`alpha ${SERVER}r1`, `alpha ${SERVER}r1\n${NOTE}`);
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text: NOTE, issue: "forbidden", missing: true });
  });

  it.each([
    ["the person's own typing deleted", [`${NOTE}!!`, NOTE], `${NOTE}!!`],
    ["Enter in the middle of the person's own line", [NOTE, NOTE.replace("about", "\nabout")], `${NOTE}\n`],
  ])("%s, below a line of theirs, also one with a deleted letter: nothing is said to be missing", async (_name, notes, text) => {
    for (const deleted of [undefined, 0, 5]) {
      const { d, draft } = await noted(0, deleted);
      const theirs = await draft.text();
      await draft.save(...notes.map((note) => `${theirs}\n${note}`));
      await d.remove("r1");
      expect(await draft.read()).toEqual({ text, issue: "forbidden" });
    }
  });

  it("the person's own typing corrected after it was sent: the unsent part shows, and it says that some may be missing", async () => {
    const { d, draft, whole } = await noted(1);
    await d.flush();
    expect(d.server.text("r1")).toContain(NOTE);
    await draft.save(whole.replace("at 5", "at 6"));
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text: "6", issue: "forbidden", missing: true });
  });

  it("typing where a sent save had deleted a word of theirs: nothing is missing, and nothing is said to be", async () => {
    const { d, draft } = await noted(0);
    await draft.save(`alpha ${SERVER}r1 `);
    await d.flush();
    expect(d.server.text("r1")).not.toContain("omega");
    await draft.save(`alpha ${SERVER}r1 now`);
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text: "now", issue: "forbidden" });
  });

  it("the person's own sent line typed over, a letter shared with it: it is missing, and it says so", async () => {
    const { d, draft, whole } = await noted(1);
    await d.flush();
    await draft.save(whole.replace(NOTE, NOTE.slice(0, 1)), whole.replace(NOTE, `${NOTE.slice(0, 1)}xyz`));
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text: "xyz", issue: "forbidden", missing: true });
  });

  it.each([
    ["with Enter", undefined, `alpha \n${SERVER}r1 omega`, `<paragraph>${SERVER}r1 omega</paragraph>`, "omega"],
    ["by joining two of their lines with Backspace", "blue", `alpha ${SERVER}r1 omegablue`, "omegablue", "blue"],
  ])("text of theirs the person moved %s and sent, then typed over: a letter is missing, and it says so", async (_name, second, moved, sent, word) => {
    const d = await rows();
    if (second) {
      d.server.web("r1", below(d.server.snapshot("r1").update, second));
      await d.download(d.server.snapshot("r1").update, "r1");
    }
    const draft = await draftRow(d, "r1");
    await draft.save(moved);
    await d.flush();
    expect(d.server.text("r1")).toContain(sent);
    const kept = moved.slice(0, 1 - word.length);
    await draft.save(kept, `${kept}x`);
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text: "x", issue: "forbidden", missing: true });
  });

  /**
   * The known limits (README, "A draft out of view"): a letter typed over the same letter is missing and nothing says
   * so. The rows cannot tell: nothing was deleted, or the first unsent save's row does not show that it deleted.
   */
  const LIMITS = [
    ["text pasted over a word of theirs that it holds whole, so nothing was deleted", "omega and mine", " and mine"],
    ["a first save that replaces part of their line and leaves a letter standing next to it", "omeaa", "a"],
    ["a first save that takes the end of their line away and puts its text on a line below", "o\nlist", "list"],
  ] as const;
  it.each(LIMITS)("known limit: does not say that a letter is missing after %s", async (_name, end, text) => {
    const { d, draft } = await noted(0);
    await draft.save(`alpha ${SERVER}r1 ${end}`);
    await d.remove("r1");
    expect(await draft.read()).toEqual({ text, issue: "forbidden" });
  });

  it.each(LIMITS)("known limit: nor of a refused draft while this iPad's own request to trash its database waits, which showed whole before: %s", async (_name, end, text) => {
    const { d, draft } = await noted(0);
    await draft.save(`alpha ${SERVER}r1 ${end}`);
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'rejected' WHERE page_id = 'r1'"));
    expect(await draft.read()).toEqual({ text: `alpha ${SERVER}r1 ${end}`, base: expect.anything(), issue: "rejected" });
    await requestTrash(d, DB);
    expect(await draft.read()).toEqual({ text, base: expect.anything(), issue: "rejected" });
  });

  it("a refused draft of a page that is listed but locked: shows what was typed joined, and says that a letter may be missing", async () => {
    const { d, draft } = await own("r1");
    await draft.save("a", "ask", "ask Anna");
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'locked' WHERE page_id = 'r1'"));
    await d.publish([database(), page("top"), { ...page("r1"), parentId: "top", locked: true } as PageFrame]);
    expect(await draft.read()).toEqual({ text: "sk Anna", issue: "locked", missing: true });
  });

  it("a refused draft: says so while this iPad's own request to trash its database waits, not while the row shows it whole", async () => {
    const { d, draft, whole } = await noted(2, 5, true);
    await build11(d);
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'rejected' WHERE page_id = 'r1'"));
    expect(await draft.read()).toEqual({ text: whole, base: expect.anything(), issue: "rejected" });
    await requestTrash(d, DB);
    expect(await draft.read()).toEqual({ text: "out the contract", base: expect.anything(), issue: "rejected", missing: true });
  });

  it.each([
    ["a word of it replaced", ["Call Anna at 5", "Call Anton tomorrow"], { text: "Call Anna at 5", missing: true }],
    ["all of it recorded", ["Call Anna", "Call Anna at 5"], { text: "Call Anna at 5" }],
  ])("a refused draft whose page's body is to be downloaded again, which shows what was recorded: %s", async (_name, lines, shown) => {
    const { d, draft } = await own("r1");
    const theirs = await draft.text();
    await draft.save(...lines.map((line) => `${theirs}\n${line}`));
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'rejected' WHERE page_id = 'r1'");
      yield* tx.run({ table: "download_pages", key: "r1" }, "DELETE FROM download_pages WHERE page_id = 'r1'");
    });
    expect(await draft.read()).toEqual({ ...shown, issue: "rejected" });
  });
});

/** The deletion of letter `at` of the page's first line, by a client of its own. */
function removal(body: Uint8Array, at: number): Uint8Array {
  const doc = new Doc();
  applyUpdate(doc, body);
  let update: Uint8Array | undefined;
  doc.on("update", (value: Uint8Array) => (update = value));
  ((doc.getXmlFragment("default").get(0) as XmlElement).get(0) as XmlText).delete(at, 1);
  doc.destroy();
  return update!;
}

/** A line below the page's others, by a client of its own. */
function below(body: Uint8Array, line: string, kind = "paragraph"): Uint8Array {
  const doc = new Doc();
  applyUpdate(doc, body);
  let update: Uint8Array | undefined;
  doc.on("update", (value: Uint8Array) => (update = value));
  const block = new XmlElement(kind);
  block.insert(0, [new XmlText(line)]);
  doc.getXmlFragment("default").push([block]);
  doc.destroy();
  return update!;
}

/**
 * Rows that carry someone else's insertions themselves, rather than a copy made by editing: the draft of row `own`
 * with `first`, sent or not, and then a paragraph typed after it, not sent.
 */
async function carrying(
  sent: boolean,
  first: (mine: ReturnType<typeof author>, theirs: Uint8Array) => Uint8Array,
  hide: (d: Rows) => Promise<unknown> = (d) => d.remove("own"),
) {
  const d = await rows();
  const draft = await draftRow(d);
  const theirs = author().append(`${SERVER} their line`);
  const mine = author();
  mine.receive(theirs);
  const updates = [first(mine, theirs), mine.append("not sent")];
  await d.replica.write(function* (tx) {
    for (const [index, bytes] of updates.entries()) {
      const operationId = d.newId();
      yield* appendDocumentUpdate(tx, { pageId: "own", operationId, bytes, origin: "local" });
      if (index === 0 && sent) yield* acknowledgeDocumentUpdate(tx, "own", operationId);
      else yield* recordDraftText(tx, "own", operationId, index ? "not sent" : "mine");
    }
  });
  await hide(d);
  return draft.read();
}
const joined = (mine: ReturnType<typeof author>, theirs: Uint8Array) => mergeUpdates([theirs, mine.append("mine")]);
it("shows only the typing of a draft one of whose rows carries someone else's line itself, sent or not", async () => {
  expect(await carrying(true, joined)).toEqual({ text: "not sent", issue: "forbidden" });
  expect(await carrying(false, joined)).toEqual({ text: "minenot sent", issue: "forbidden" });
});

// Read from its unsent rows alone (`listed`), so not even a sent row that carries their line alone can bring it back.
it("the same while the row is locked, and also when the sent row carries their line alone", async () => {
  const lock = (d: Rows) => d.publish([database(), { ...page("own"), kind: "row", parentId: DB, locked: true } as PageFrame]);
  expect(await carrying(true, joined, lock)).toEqual({ text: "not sent", issue: "forbidden" });
  expect(await carrying(false, joined, lock)).toEqual({ text: "minenot sent", issue: "forbidden" });
  expect(await carrying(true, (_mine, theirs) => theirs, lock)).toEqual({ text: "not sent", issue: "forbidden" });
});

// Only the editor's repairs of what the server lost write such a row, and an acknowledged row keeps no mark. Known
// fault (README, Not yet supported).
it.fails("FAULT: shows only the typing of a draft on a sent row that carries one other person's line alone", async () => {
  expect(await carrying(true, (_mine, theirs) => theirs)).toEqual({ text: "not sent", issue: "forbidden" });
});

it("shows it as it was left after a send that failed, which merges none of its rows", async () => {
  const d = await rows();
  const draft = await draftRow(d);
  await draft.save("Call Anna at 5", "Call Anton tomorrow");
  d.refuseWith(() => new ConnectionError("timeout", { delivery: "unknown" }));
  await d.flush();
  expect(d.requests).toHaveLength(1);
  expect(await d.rows("own")).toHaveLength(2);
  await d.remove("own");
  expect(await draft.text()).toBe("Call Anton tomorrow");
});

it("comes back whole, and is sent once, when the row can be read again", async () => {
  const d = await rows();
  const draft = await draftRow(d, "r1");
  const theirs = await draft.text();
  await draft.save(`${theirs}\nCall Anna at 5`, `${theirs}\nCall Anton tomorrow`);
  await d.remove("r1");
  await d.publish([database()]);
  await d.upsert("r1");
  await d.download(d.server.snapshot("r1").update, "r1");
  expect(await draft.read()).toMatchObject({ text: `${theirs}\nCall Anton tomorrow`, issue: undefined });
  await d.flush();
  expect(d.server.text("r1").split("Call Anton tomorrow")).toHaveLength(2);
});

describe("a page of the catalog's own whose draft has a plain-text buffer, which holds the whole text the person saw", () => {
  const theirs = `alpha ${SERVER}r1 omega`;
  const buffer = `${theirs}\nmine`;
  /** The buffer as a save writes it once formatted text arrived in the page during the edit; its rows are all sent. */
  async function buffered(team = false) {
    const { d, draft } = await own("r1", team);
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = 'r1'", [buffer]);
      yield* tx.run({ table: "sync_detached_updates", key: "r1" }, "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('r1', 'create-r1', ?)", [
        recoveryUpdate(buffer),
      ]);
      yield* recordDraftText(tx, "r1", "create-r1", "mine");
    });
    expect(await draft.read()).toMatchObject({ text: buffer, issue: "rich" });
    return { d, draft };
  }
  /** What the replica keeps of the draft. */
  const kept = (d: Rows) =>
    Promise.all(
      ["document_drafts", "document_draft_edits", "document_updates", "sync_detached_updates", "document_trash", "download_pages"].map((table) =>
        d.replica.read(`SELECT * FROM ${table} WHERE page_id = 'r1'`),
      ),
    );

  it("shows only the typing while the page is in the trash, changes nothing stored, and shows whole again once restored", async () => {
    const { d, draft } = await buffered();
    await d.publish([database(), page("top")], { trash: ["r1"] });
    const before = await kept(d);
    expect(await draft.read()).toEqual({ text: "mine", issue: "forbidden", missing: true });
    expect(await d.sidebarRecovery()).toEqual(["r1"]);
    expect(await kept(d)).toEqual(before);
    await d.publish([database(), page("top"), { ...page("r1"), parentId: "top" }]);
    await d.download(d.server.snapshot("r1").update, "r1");
    expect(await draft.text()).toBe(buffer);
  });

  // The app hides the page at once, though the catalog lists it until it answers.
  it.each([
    ["the page", "r1"],
    ["a page above it", "top"],
  ])("shows only the typing while this iPad's own request to trash %s waits, and whole again if that is refused", async (_which, target) => {
    const { d, draft } = await buffered();
    const refused = await requestTrash(d, target);
    const before = await kept(d);
    const { tree } = await readSidebarSnapshot(d.replica);
    expect(JSON.stringify([tree.spaces, tree.shared, tree.unlisted ?? []])).not.toContain('"id":"r1"');
    expect(tree.documentRecovery).toEqual(["r1"]);
    expect(await draft.read()).toMatchObject({ text: "mine", issue: "rich" });
    expect(await kept(d)).toEqual(before);
    await refused();
    expect(await draft.text()).toBe(buffer);
  });

  it("the same while the page's body is to be downloaded again", async () => {
    const { d, draft } = await buffered();
    await d.replica.write((tx) => tx.run({ table: "download_pages", key: "r1" }, "DELETE FROM download_pages WHERE page_id = 'r1'"));
    expect(await draft.read()).toEqual({ text: buffer, issue: "rich" });
    await requestTrash(d, "r1");
    expect(await draft.read()).toEqual({ text: "mine", issue: "rich", missing: true });
  });

  it.each([
    ["the account's own space", false],
    ["a shared space", true],
  ])("shows only the typing while the page is locked, changes nothing stored, and shows whole again once unlocked, in %s", async (_space, team) => {
    const { d, draft } = await buffered(team);
    const listed = (locked: boolean) => d.publish([database(), page("top"), { ...page("r1"), parentId: "top", locked } as PageFrame]);
    await listed(true);
    const before = await kept(d);
    expect(await draft.read()).toEqual({ text: "mine", issue: "forbidden", missing: true });
    expect(await kept(d)).toEqual(before);
    await listed(false);
    expect(await draft.read()).toMatchObject({ text: buffer, issue: "rich" });
  });

  it("shows it whole while another page's request waits, and while the app applies none as access is checked again", async () => {
    const { d, draft } = await buffered();
    await requestTrash(d, DB);
    expect(await draft.text()).toBe(buffer);
    await requestTrash(d, "r1");
    expect(await draft.text()).toBe("mine");
    await d.replica.write((tx) => markReset(tx, "grants_changed"));
    expect((await readSidebarSnapshot(d.replica)).tree.grantsPending).toBe(true);
    expect(await draft.text()).toBe(buffer);
  });
});

describe("a refused draft of a database row, whose text is on someone else's line", () => {
  async function refusedRow() {
    const { d, draft } = await row("r1");
    await draft.save(`alpha ${SERVER}r1 omega\nmine`);
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'rejected' WHERE page_id = 'r1'"));
    const whole = { text: `alpha ${SERVER}r1 omega\nmine`, issue: "rejected" };
    expect(await draft.read()).toMatchObject(whole);
    return { d, draft, whole };
  }

  it("shows only the typing while this iPad's own request to trash its database waits", async () => {
    const { d, draft, whole } = await refusedRow();
    const refused = await requestTrash(d, DB);
    expect((await readSidebarSnapshot(d.replica)).tree.documentRecovery).toEqual(["r1"]);
    expect(await draft.read()).toMatchObject({ text: "mine", issue: "rejected" });
    await refused();
    expect(await draft.read()).toMatchObject(whole);
  });

  it("the same when the row cannot be edited, as when it is locked", async () => {
    const { d, draft } = await row("r1");
    await draft.save(`alpha \n${SERVER}r1 omega mine`);
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'rejected' WHERE page_id = 'r1'"));
    await d.publish([database(), { ...page("r1"), kind: "row", parentId: DB, locked: true } as PageFrame]);
    expect(await draft.read()).toEqual({ text: " mine", issue: "rejected", missing: true });
    await requestTrash(d, DB);
    expect(await draft.read()).toEqual({ text: " mine", issue: "rejected", missing: true });
  });

  it("shows whole while a request for the row alone waits: its database still shows it", async () => {
    const { d, draft, whole } = await refusedRow();
    await requestTrash(d, "r1");
    expect(await draft.read()).toMatchObject(whole);
  });
});

it.each([
  ["nothing refused", undefined, true],
  ["a wait for the iPad's clock", "clock", true],
  ["a server that needs an update", "upgrade", false],
] as const)("never shortens the text of a field that can be edited, as a save would take what is left out for deleted: %s", async (_name, issue, supported) => {
  const { d, draft } = await own("r1");
  const whole = `alpha ${SERVER}r1 omega\nmine`;
  await draft.save(whole);
  if (issue === "clock") await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET refusal = 'clock' WHERE page_id = 'r1'"));
  await requestTrash(d, "r1");
  const drafts = new DocumentDrafts(d.replica, () => true, () => "unused", () => supported);
  expect(await drafts.read("r1")).toMatchObject({ text: whole, base: expect.anything(), issue });
  expect((await readSidebarSnapshot(d.replica)).tree.documentRecovery).toBeUndefined();
});

// The catalog still lists the page, so it is in view, but the account cannot edit it now (README, "In view, but not to
// edit now").
it("shows none of someone else's line in a refused draft of a page that is locked", async () => {
  const { d, draft } = await own("r1");
  await draft.save(`alpha \n${SERVER}r1 omega and mine`);
  await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'locked' WHERE page_id = 'r1'"));
  await d.publish([database(), page("top"), { ...page("r1"), parentId: "top", locked: true } as PageFrame]);
  const read = await draft.read();
  expect(read?.text).not.toContain(SERVER);
  expect(read).toEqual({ text: " and mine", issue: "locked", missing: true });
});

it("shows none of someone else's line in a draft of a row that is locked, and says that some typing may be missing", async () => {
  const d = await rows();
  const draft = await draftRow(d, "r1");
  await draft.save(`alpha \n${SERVER}r1 omega`);
  await d.publish([database(), { ...page("r1"), kind: "row", parentId: DB, locked: true } as PageFrame]);
  expect(await draft.read()).toEqual({ text: "", issue: "forbidden", missing: true });
});

describe.each([
  ["the account's own space", false],
  ["a shared space", true],
])("a draft of a page in view that cannot be edited now, in %s", (_space, team) => {
  const theirs = `alpha ${SERVER}r1 omega`;
  const whole = `alpha \n${SERVER}r1 omega and mine`;
  const TYPING = { text: " and mine", missing: true };
  const listed = (d: Rows, id: string, change: object = {}, options?: Parameters<Rows["publish"]>[1]) =>
    d.publish([database(), page("top"), { ...page(id), parentId: "top", ...change } as PageFrame], options);
  const locks = (d: Rows) => d.replica.read("SELECT page_id FROM document_edit_holds");
  /** What the replica keeps of the unsent work, byte for byte. */
  const kept = (d: Rows) =>
    Promise.all(
      ["document_drafts", "document_draft_edits", "document_updates", "sync_detached_updates"].map((table) =>
        d.replica.read(`SELECT * FROM ${table} WHERE page_id = 'r1'`),
      ),
    );
  /** Enter in the middle of someone else's line, which copies its end into the draft's row, then typing at that end. */
  async function entered() {
    const { d, draft } = await own("r1", team);
    expect(await draft.text()).toBe(theirs);
    await draft.save(`alpha \n${SERVER}r1 omega`, whole);
    return { d, draft };
  }

  it("locked: shows the typing alone, refused or not, stores nothing, and says the same after a relaunch", async () => {
    const { d, draft } = await entered();
    await listed(d, "r1", { locked: true });
    // A lock on the page ends nobody's access: nothing is held, and the rule of the reader is all there is.
    expect(await locks(d)).toEqual([]);
    const before = await kept(d);
    expect(await draft.read()).toEqual({ ...TYPING, issue: "forbidden" });
    expect(await kept(d)).toEqual(before);
    await d.replica.write((tx) => tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET blocked = 1, refusal = 'locked' WHERE page_id = 'r1'"));
    expect(await draft.read()).toEqual({ ...TYPING, issue: "locked" });
    await d.replica.close();
    const replica = await d.manager.open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    const again = new DocumentDrafts(replica, () => true, d.newId);
    expect(await again.read("r1")).toEqual({ ...TYPING, issue: "locked" });
  });

  it("locked: sends nothing; unlocked, shows it whole and sends it once", async () => {
    const { d, draft } = await entered();
    await listed(d, "r1", { locked: true });
    await d.flush();
    expect(d.requests).toEqual([]);
    expect(await draft.read()).toEqual({ ...TYPING, issue: "forbidden" });
    await listed(d, "r1");
    expect(await draft.read()).toMatchObject({ text: whole, issue: undefined });
    await d.flush();
    await d.flush();
    expect(d.server.text("r1").split(" and mine")).toHaveLength(2);
    expect(d.server.text("r1").split(`${SERVER}r1`)).toHaveLength(2);
  });

  it("the server was restored: shows the typing alone", async () => {
    const { d, draft } = await entered();
    await listed(d, "r1", {}, { generation: RESTORED });
    expect(await draft.read()).toEqual({ ...TYPING, issue: "generation" });
  });

  it("locked, with saves that recorded nothing (build 11): shows no copy, and says that typing may be missing", async () => {
    const { d, draft } = await entered();
    await d.replica.write((tx) => tx.run({ table: "document_draft_edits", key: "r1" }, "DELETE FROM document_draft_edits WHERE page_id = 'r1'"));
    await listed(d, "r1", { locked: true });
    const read = await draft.read();
    expect(JSON.stringify(read)).not.toMatch(new RegExp(`${SERVER}|alpha|omega`));
    expect(read).toMatchObject({ issue: "forbidden", missing: true });
  });

  it("locked: shows a note that holds nobody else's text as it was left, its last keystrokes included", async () => {
    const { d, draft } = await own("own", team);
    await draft.save("Call Anna at 5", "Call Anton", "Call Anton tomorrow");
    await listed(d, "own", { locked: true });
    expect(await draft.read()).toEqual({ text: "Call Anton tomorrow", issue: "forbidden" });
  });

  it("locked: shows what was typed since the last send, whose text the page itself shows", async () => {
    const { d, draft } = await own("own", team);
    await draft.save("Call Anna at 5");
    await d.flush();
    expect(d.server.text("own")).toContain("Call Anna at 5");
    await draft.save("Call Anna at 5\nBring the contract");
    await listed(d, "own", { locked: true });
    expect(await draft.read()).toEqual({ text: "Bring the contract", issue: "forbidden" });
  });

  it("locked: Discard deletes the draft from the app's files", async () => {
    const { d, draft } = await own("r1", team);
    await draft.save(`alpha \n${SERVER}r1 omega kvwunsent`);
    await listed(d, "r1", { locked: true });
    expect(await draft.text()).toBe(" kvwunsent");
    await d.drafts.discard("r1");
    expect(await draft.read()).toBeUndefined();
    expect(await scanFiles(d.replica, d.root, ["kvwunsent"])).toEqual([]);
  });

  it("refused as locked before the catalog says so, on a page that got formatted text: shows the typing alone", async () => {
    const { d, draft } = await entered();
    d.server.web("r1", below(d.server.snapshot("r1").update, "Their heading", "heading"));
    await d.download(d.server.snapshot("r1").update, "r1");
    d.server.access.set("r1", "locked");
    await d.flush();
    expect(await draft.read()).toEqual({ ...TYPING, issue: "locked" });
  });
});

it("shows none of someone else's line in a draft of the account's own page while access is checked again", async () => {
  const { d, draft } = await own("r1");
  await draft.save(`alpha \n${SERVER}r1 omega`, `alpha \n${SERVER}r1 omega and mine`);
  await d.replica.write((tx) => markReset(tx, "grants_changed"));
  expect(await draft.read()).toEqual({ text: " and mine", issue: "forbidden", missing: true });
});

it("a locked page of a shared space: its draft is offered only until editing is taken away, and a later catalog alone brings nothing back", async () => {
  const { d, draft } = await own("r1", true);
  await draft.save(`alpha \n${SERVER}r1 omega and mine`);
  const listed = (change: object) => d.publish([database(), page("top"), { ...page("r1"), parentId: "top", ...change } as PageFrame]);
  await listed({ locked: true });
  expect(await draft.text()).toBe(" and mine");
  const stored = () => d.replica.read("SELECT operation_id, hex(bytes) AS bytes, acknowledged FROM document_updates WHERE page_id = 'r1' AND origin = 'local'");
  const before = await stored();
  expect(before).toHaveLength(1);
  for (const change of [{ role: "viewer" }, { role: "viewer", locked: true }, { locked: true }, {}]) {
    await listed(change);
    expect(await d.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: "r1" }]);
    expect(await draft.read()).toBeUndefined();
    await expect(d.drafts.discard("r1")).rejects.toMatchObject({ code: "forbidden" });
    expect(await stored()).toEqual(before);
  }
});

it("Discard deletes the unsent rows from the app's files; rows already sent stay until the database's next batch", async () => {
  const d = await rows();
  const draft = await draftRow(d, "r1");
  await draft.save(`alpha \n${SERVER}r1 omega`);
  await d.flush();
  await draft.save(`alpha \n${SERVER}r1 omega kvwunsent`);
  await d.remove("r1");
  await d.drafts.discard("r1");
  expect(await draft.read()).toBeUndefined();
  expect(await d.sidebarRecovery()).toEqual([]);
  expect(await scanFiles(d.replica, d.root, ["kvwunsent"])).toEqual([]);
  // Known limit: the sent row carries a copy of the line's end. Nothing shows it.
  expect(await scanReplica(d.replica, [`${SERVER}r1`])).toEqual(["document_updates.bytes"]);
  await d.remove();
  expect(await scanFiles(d.replica, d.root, [`${SERVER}r1`])).toEqual([]);
});

it("once this iPad deletes the row for good, offers what the saves recorded, as every end of access does", async () => {
  const d = await rows();
  const draft = await draftRow(d);
  await draft.save("Call Anna at 5", "Call Anton tomorrow");
  await d.remove("own");
  await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "own", Date.now()));
  expect(await draft.read()).toEqual({ text: "Call Anna at 5", issue: "gone", recovered: true });
});

/** One character of the field: its Yjs id ("" for a line break). */
function charsOf(state: Uint8Array): { id: string; value: string }[] {
  const doc = new Doc();
  applyUpdate(doc, state);
  const out: { id: string; value: string }[] = [];
  for (const [index, block] of (doc.getXmlFragment("default").toArray() as XmlElement[]).entries()) {
    if (index) out.push({ id: "", value: "\n" });
    for (let item = (block.get(0) as XmlText | undefined)?._start ?? null; item; item = item.right) {
      if (item.deleted || !(item.content instanceof ContentString)) continue;
      for (const [offset, value] of item.content.str.split("").entries()) out.push({ id: `${item.id.client}:${item.id.clock + offset}`, value });
    }
  }
  doc.destroy();
  return out;
}

/** The letters of `text` that `shown` does not hold, each counted. */
function lacking(text: string, shown: string): string {
  const left = [...shown.replaceAll("\n", "")];
  return [...text.replaceAll("\n", "")].filter((letter) => {
    const at = left.indexOf(letter);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  }).join("");
}

/**
 * Someone else and the person both edit a draft, which then goes out of view. When they type different letters (Greek
 * capitals and Latin), the reader shows no Greek letter, whatever the person did to the other's lines. When both type
 * the same three, a letter is often typed over the same one, which nothing records, and the reader shows no letter more
 * often than the person typed it. In both:
 * - unless the reader says that typing may be missing, every letter an unsent save added shows, or the draft as it was
 *   left;
 * - it says so whenever an unsent save after the first deleted text of theirs, or text the person had already sent, but
 *   for a draft shown as it was left;
 * - where nobody else deleted anything, it never does when no save did either and each recorded what it added.
 *
 * What it does not say (README, "A draft out of view", the known limits) is counted, not asserted: with
 * NIBLOFT_HIDDEN_DRAFT_SEEDS set, which makes a longer walk, the counts are printed. No step cuts text in one save and
 * puts it back in another, which counts as typing it. A third of the walks were typed on build 11, which recorded nothing.
 */
const seeds = Number(process.env.NIBLOFT_HIDDEN_DRAFT_SEEDS ?? 20);
describe.each([
  ["letters of their own", false],
  ["the same three letters", true],
] as const)("a random history in which both people type %s", (_name, same) => {
  const count = { histories: 0, shownAsLeft: 0, lacking: 0, silent: 0, said: 0 };
  afterAll(() => {
    if (process.env.NIBLOFT_HIDDEN_DRAFT_SEEDS) console.log(`${_name}: ${JSON.stringify(count)}`);
  });

  it.each(Array.from({ length: seeds }, (_, index) => index + 1))("shows nobody else's letters, and says when some may be missing (seed %i)", async (seed) => {
    let state = seed >>> 0;
    const next = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (n: number) => (next() * n) | 0;
    const letters = (first: number, count: number, length: number) => Array.from({ length }, () => String.fromCharCode(first + pick(count))).join("");
    const mine = (length: number) => letters(97, same ? 3 : 26, length);
    const theirs = (length: number) => (same ? letters(97, 3, length) : letters(0x0391, 16, length));
    /** Every letter typed in an unsent save, those that changed the text, and the ids of those the field still shows. */
    let typed = "";
    let added = "";
    let shows = new Set<string>();
    /** Of each unsent save: whether it deleted text of someone else's or sent before, and whether it is clear what it added. */
    let saves: { cut: boolean; clear: boolean }[] = [];
    const others = new Set<number>();
    const unsent = new Set<number>();
    let shortened = false;
    const deleted = (update: Uint8Array) => {
      const ids = new Set<string>();
      for (const [client, ranges] of decodeUpdate(update).ds.clients) {
        if (others.has(client)) for (const { clock, len } of ranges) for (let id = clock; id < clock + len; id++) ids.add(`${client}:${id}`);
      }
      return ids;
    };
    const clients = (update: Uint8Array) => new Set(decodeUpdate(update).structs.map(({ id }) => id.client));
    const [, open, hide] = hidden[seed % hidden.length]!;
    const { d, draft } = await open("own");
    const web = async () => {
      const doc = new Doc();
      applyUpdate(doc, d.server.snapshot("own").update);
      let update: Uint8Array | undefined;
      doc.on("update", (value: Uint8Array) => (update = value));
      const fragment = doc.getXmlFragment("default");
      const block = fragment.length && next() < 0.5 ? (fragment.get(pick(fragment.length)) as XmlElement) : undefined;
      const text = block?.get(0) as XmlText | undefined;
      others.add(doc.clientID);
      if (seed % 4 > 1 && text?.length && next() < 0.5) {
        text.delete(pick(text.length), 1);
        shortened = true;
      } else if (text) text.insert(pick(text.length + 1), theirs(3 + pick(5)));
      else {
        const line = new XmlElement("paragraph");
        line.insert(0, [new XmlText(theirs(4 + pick(8)))]);
        fragment.insert(pick(fragment.length + 1), [line]);
      }
      d.server.web("own", update!);
      doc.destroy();
      await d.download(d.server.snapshot("own").update, "own");
    };
    const steps: string[] = [];
    if (seed % 2) await web();
    for (let step = 0; step < 4 + pick(8); step++) {
      const kind = pick(9);
      if (kind === 0) await web();
      else if (kind === 1) {
        await d.flush();
        if (!(await d.replica.read("SELECT 1 FROM document_updates WHERE page_id = 'own' AND origin = 'local' AND acknowledged = 0")).length) {
          for (const client of unsent) others.add(client);
          unsent.clear();
          [typed, added, shows, saves] = ["", "", new Set(), []];
          steps.push("sent");
        }
      }
      if (kind < 2) continue;
      const read = await draft.read();
      if (!read || read.issue || read.awaitingBody) continue;
      const field = charsOf(read.base!).map(({ id, value }) => ({ value, unsent: shows.has(id) }));
      const text = field.map(({ value }) => value).join("");
      expect(text).toBe(read.text);
      const at = pick(text.length + 1);
      const to = Math.min(text.length, at + 1 + pick(4));
      const line = text.indexOf("\n");
      const breaks = [...text.matchAll(/\n/g)].map(({ index }) => index);
      /** The field with `typing` typed over the part between two places. */
      const over = (from: number, end: number, typing: string) => {
        typed += typing;
        return [...field.slice(0, from), ...[...typing].map((value) => ({ value, unsent: true })), ...field.slice(end)];
      };
      const before = typed;
      const now =
        kind === 2 ? over(at, at, "\n")
        : kind === 3 ? over(at, at, mine(2 + pick(5)))
        : kind === 4 ? over(at, to, mine(1 + pick(4)))
        : kind === 5 ? over(at, to, "")
        : kind === 6 ? (line < 0 ? field : [...field.slice(line + 1), { value: "\n", unsent: false }, ...field.slice(0, line)])
        : kind === 7 && breaks.length ? ((join) => over(join, join + 1, ""))(breaks[pick(breaks.length)]!)
        : over(text.length, text.length, `${text ? "\n" : ""}${mine(3 + pick(6))}`);
      const value = now.map(({ value }) => value).join("");
      if (value === text) {
        typed = before;
        continue;
      }
      const saved = (await d.drafts.save("own", value, read.base))!;
      const earlier = clients(read.base!);
      for (const client of clients(saved)) if (!earlier.has(client)) unsent.add(client);
      const gone = deleted(read.base!);
      saves.push({ cut: [...deleted(saved)].some((id) => !gone.has(id)), clear: addedText(text, value) !== "" || (kind === 5 && !text.slice(at, to).includes("\n")) });
      shows = new Set(charsOf(saved).flatMap(({ id }, index) => (id && now[index]!.unsent ? [id] : [])));
      added += lacking(value.replace(/[^a-z]/g, ""), text);
      steps.push(`${JSON.stringify(text)} > ${JSON.stringify(value)}`);
    }
    const last = await draft.read();
    if (seed % 3 === 0) await d.replica.write((tx) => tx.run({ table: "document_draft_edits", key: "own" }, "DELETE FROM document_draft_edits WHERE page_id = 'own'"));
    await hide(d, "own");
    expect(await d.replica.readSnapshot((tx) => outOfView(tx, "own"))).toBe(true);
    const { text = "", missing } = (await draft.read()) ?? {};
    const whole = (await d.replica.readSnapshot((tx) => ownDraftText(tx, "own"))) !== undefined;
    const said = `${JSON.stringify({ seed, text, typed, added, missing, whole, shortened, saves })}\n${steps.join("\n")}`;
    if (!same) expect(text, said).not.toMatch(/[\u0391-\u03A9]/);
    else if (!whole && seed % 3) expect(lacking(text, typed), said).toBe("");
    if (!whole && saves.slice(1).some(({ cut }) => cut)) expect(missing, said).toBe(true);
    if (whole || (!shortened && seed % 3 && saves.every(({ cut, clear }) => !cut && clear))) expect(missing, said).toBeUndefined();
    if (!missing && !whole) expect(lacking(added, text), said).toBe("");
    const field = last?.base ? charsOf(last.base).flatMap(({ id, value }) => (shows.has(id) ? [value] : [])).join("") : "";
    count.histories++;
    if (whole) count.shownAsLeft++;
    if (missing) count.said++;
    if (lacking(field, text)) {
      count.lacking++;
      if (!missing) count.silent++;
    }
  });
});
