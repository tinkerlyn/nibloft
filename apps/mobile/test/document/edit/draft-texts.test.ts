import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector } from "yjs";
import { draftParagraphs, editDraft } from "../../../src/document/draftText";
import { draftTexts, exportedDraftTexts, recordDraftText } from "../../../src/document/edit/access";
import { ownRowTexts } from "../../../src/document/edit/typed";
import { appendDocumentUpdate } from "../../../src/storage";
import { device } from "./access-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
// Counts the runs of the rule for rows written before migration 604, which reads every row of the page.
vi.mock("../../../src/document/edit/typed", async (original) => {
  const real = await original<typeof import("../../../src/document/edit/typed")>();
  return { ...real, ownRowTexts: vi.fn(real.ownRowTexts) };
});
afterEach(() => vi.mocked(ownRowTexts).mockClear());

/** `count` saves of one keystroke each, as the draft's save writes them: one row each, on the text before it. */
function keystrokeRows(count: number) {
  let state = encodeStateAsUpdate(new Doc());
  const rows: Uint8Array[] = [];
  let text = "";
  for (let i = 0; i < count; i++) {
    const doc = new Doc();
    applyUpdate(doc, state);
    const vector = encodeStateVector(doc);
    text += i % 40 === 39 ? "\n" : String.fromCharCode(97 + (i % 26));
    editDraft(doc, draftParagraphs(doc)!, text);
    rows.push(encodeStateAsUpdate(doc, vector));
    state = encodeStateAsUpdate(doc);
    doc.destroy();
  }
  return rows;
}

describe("the typed text of a page's draft rows", () => {
  it("reads 4,000 recorded rows without the rule for earlier rows, in a few milliseconds, and runs it once a row has no record", async () => {
    const d = await device([]);
    const rows = keystrokeRows(4_000);
    const ids = rows.map(() => d.newId());
    await d.replica.write(function* (tx) {
      for (const [index, bytes] of rows.entries()) {
        yield* appendDocumentUpdate(tx, { pageId: "p", operationId: ids[index]!, bytes, origin: "local" });
        yield* recordDraftText(tx, "p", ids[index]!, "x");
      }
    });
    let best = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      const texts = await d.replica.readSnapshot((tx) => draftTexts(tx, "p"));
      best = Math.min(best, performance.now() - start);
      expect(texts.size).toBe(4_000);
    }
    expect((await d.replica.readSnapshot((tx) => exportedDraftTexts(tx))).length).toBe(4_000);
    expect(ownRowTexts).not.toHaveBeenCalled();
    // Measured: about 320 ms with the rule, a few ms without it.
    expect(best).toBeLessThan(100);
    await d.replica.write((tx) => tx.run({ table: "document_draft_edits" }, "DELETE FROM document_draft_edits WHERE operation_id = ?", [ids[0]!]));
    const texts = await d.replica.readSnapshot((tx) => draftTexts(tx, "p"));
    expect(ownRowTexts).toHaveBeenCalledTimes(1);
    expect(texts.get(ids[0]!)).toBe("a");
    expect(texts.get(ids[1]!)).toBe("x");
  }, 180_000);
});
