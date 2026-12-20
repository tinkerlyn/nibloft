// The iPad's sheet rules against the browser's own (apps/web/src/surface): the same notebook gives the same order key
// for a move or an insert, and the same paper for a paper choice. The server's order keys are the only ordering rule.
import { describe, expect, it } from "vitest";
import { keyBetweenLoose as webKeyBetweenLoose } from "../../../web/src/surface/order";
import { paperOf as webPaperOf } from "../../../web/src/surface/notebook/paper";
import {
  applyScopeMutations,
  chosenPaper,
  insertOrder,
  keyBetweenLoose,
  liveSheets,
  moveOrder,
  paperKind,
  paperOf,
  PAPER_KINDS,
  replacePatch,
  sameItemSet,
  wireMutation,
  type LocalMutation,
} from "../../src/ink/sync/sheets";
// The browser's history module pulls in its ID helpers, whose DOM typings this app's TypeScript does not share: it is
// loaded untyped.
const webHistory = new URL("../../../web/src/surface/history.ts", import.meta.url).href;
const { replacePatch: webReplacePatch } = (await import(/* @vite-ignore */ webHistory)) as {
  replacePatch(current: unknown, next: unknown): unknown;
};
import { applyMergePatch, canonicalJson, compareByOrder, validatePaper, type Paper, type SurfaceScope } from "../../src/reuse/surface";

const at = "2026-12-20T00:00:00.000Z";
const sheet = (id: string, order: string, extra: Partial<SurfaceScope> = {}): SurfaceScope => ({
  id,
  kind: "sheet",
  order,
  height: 1414.2,
  paper: { kind: "ruled", spacing: 33.33 },
  rev: 1,
  seq: 1,
  itemSeq: 0,
  itemCount: 0,
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
  ...extra,
});

/** The browser's move (NotebookSurface `actions.move`), written out from its source. */
function webMove(sheets: readonly SurfaceScope[], from: number, to: number) {
  const others = sheets.filter((_, i) => i !== from);
  return webKeyBetweenLoose(others[to - 1]?.order ?? null, others[to]?.order ?? null);
}

/** The browser's paper choice (NotebookSurface `actions.setPaper`), written out from its source. */
function webPaper(current: Paper | null, kind: (typeof PAPER_KINDS)[number]) {
  const { kind: _kind, spacing: _spacing, margin, ...extensions } = current ?? { kind: "ruled", spacing: 33.33 };
  const paper = { ...extensions, ...webPaperOf(kind), ...(kind === "ruled" && margin !== undefined ? { margin } : {}) };
  return canonicalJson(paper) === canonicalJson(current) ? undefined : paper;
}

describe("order keys", () => {
  const notebooks: SurfaceScope[][] = [
    [sheet("a", "a0"), sheet("b", "a1"), sheet("c", "a2"), sheet("d", "a3")],
    [sheet("a", "a0"), sheet("b", "a0V"), sheet("c", "a0k"), sheet("d", "a1")],
    // Equal keys (two devices inserted at the same place): the id decides, and a move still finds a key.
    [sheet("a", "a1"), sheet("b", "a1"), sheet("c", "a1"), sheet("d", "a2")],
    // A key another client made outside the generator.
    [sheet("a", "a0"), sheet("b", "a10"), sheet("c", "zzz")],
  ];

  it("moves a sheet to the key the browser would give it, for every pair of positions", () => {
    for (const sheets of notebooks) {
      for (let from = 0; from < sheets.length; from++) {
        for (let to = 0; to < sheets.length; to++) {
          const key = moveOrder(sheets, from, to);
          if (from === to) {
            expect(key).toBeNull();
            continue;
          }
          expect(key).toBe(webMove(sheets, from, to));
        }
      }
    }
  });

  it("puts a moved sheet where it was asked to go, when its neighbours can be split", () => {
    const sheets = notebooks[0]!;
    for (let from = 0; from < sheets.length; from++) {
      for (let to = 0; to < sheets.length; to++) {
        if (from === to) continue;
        const order = moveOrder(sheets, from, to)!;
        const moved = sheets.map((s, i) => (i === from ? { ...s, order } : s)).sort(compareByOrder);
        expect(moved.findIndex((s) => s.id === sheets[from]!.id)).toBe(to);
      }
    }
  });

  it("refuses moves outside the notebook", () => {
    const sheets = notebooks[0]!;
    expect(moveOrder(sheets, 0, -1)).toBeNull();
    expect(moveOrder(sheets, 3, 4)).toBeNull();
    expect(moveOrder(sheets, 7, 0)).toBeNull();
  });

  it("inserts after a sheet as the browser does, and at the end after the last one", () => {
    for (const sheets of notebooks)
      for (let index = 0; index < sheets.length; index++)
        expect(insertOrder(sheets, index)).toBe(webKeyBetweenLoose(sheets[index]!.order, sheets[index + 1]?.order ?? null));
    expect(keyBetweenLoose("a1", "a1")).toBe(webKeyBetweenLoose("a1", "a1"));
  });
});

describe("paper", () => {
  const papers: (Paper | null)[] = [
    null,
    { kind: "ruled", spacing: 33.33 },
    { kind: "ruled", spacing: 40, margin: 120, color: "blue" },
    { kind: "grid", spacing: 23.81 },
    { kind: "dotted", spacing: 10, color: "#ff0000ff" },
    { kind: "blank" },
    // Fields and kinds this app does not know stay as they are.
    { kind: "hexagonal", spacing: 12, lineWeight: 2, extra: { nested: true } },
    { kind: "ruled", spacing: 33.33, margin: 80, futureField: "kept" },
  ];

  it("gives a sheet the paper the browser would give it, for every kind", () => {
    for (const current of papers) for (const kind of PAPER_KINDS) expect(chosenPaper(current, kind)).toEqual(webPaper(current, kind));
  });

  it("sends a merge patch that turns the paper into exactly the chosen one, as the browser's", () => {
    for (const current of papers) {
      for (const kind of PAPER_KINDS) {
        const wanted = chosenPaper(current, kind);
        if (!wanted) continue;
        const patch = replacePatch(current, wanted);
        expect(patch).toEqual(webReplacePatch(current, wanted));
        expect(applyMergePatch((current ?? {}) as Record<string, unknown>, patch)).toEqual(wanted);
        expect(validatePaper(wanted).ok).toBe(true);
        expect(new TextEncoder().encode(JSON.stringify(wanted)).length).toBeLessThanOrEqual(2048);
      }
    }
  });

  it("keeps unknown fields and the margin on ruled paper only", () => {
    expect(chosenPaper({ kind: "ruled", spacing: 40, margin: 120, color: "blue", x: 1 }, "grid")).toEqual({ kind: "grid", spacing: 23.81, color: "blue", x: 1 });
    expect(chosenPaper({ kind: "grid", spacing: 23.81, margin: 120 }, "ruled")).toEqual({ kind: "ruled", spacing: 33.33, margin: 120 });
    expect(chosenPaper({ kind: "ruled", spacing: 33.33 }, "ruled")).toBeUndefined();
    expect(paperKind({ kind: "hexagonal" })).toBe("blank");
    expect(paperOf("blank")).toEqual({ kind: "blank" });
  });
});

describe("queued sheet changes", () => {
  it("predicts each revision in order and draws what the server will have", () => {
    const scopes = new Map([sheet("a", "a0"), sheet("b", "a1", { rev: 4 }), sheet("c", "a2", { paper: { kind: "ruled", spacing: 33.33, odd: [1] } })].map((s) => [s.id, s]));
    const queued: LocalMutation[] = [
      { op: "updateScope", id: "b", baseRev: 4, order: "Zz" },
      { op: "updateScope", id: "c", baseRev: 1, paper: { kind: "dotted", spacing: 23.81 } },
      { op: "addScope", scope: { id: "d", kind: "sheet", order: "a3", height: 1414.2, paper: { kind: "blank" } } },
      { op: "deleteScope", id: "a", baseRev: 1, baseItemSeq: 0, expect: { items: [] } },
      { op: "updateScope", id: "d", baseRev: 1, order: "a4" },
    ];
    applyScopeMutations(scopes, queued, at);
    expect(liveSheets(scopes.values()).map((s) => [s.id, s.rev])).toEqual([["b", 5], ["c", 2], ["d", 2]]);
    expect(scopes.get("c")!.paper).toEqual({ kind: "dotted", spacing: 23.81, odd: [1] });
    expect(scopes.get("a")).toMatchObject({ rev: 2, deletedAt: at });
    applyScopeMutations(scopes, [{ op: "restoreScope", id: "a", baseRev: 2 }], at);
    expect(scopes.get("a")).toMatchObject({ rev: 3, deletedAt: null });
  });

  it("leaves a sheet as the server has it when a change cannot apply there", () => {
    const deleted = sheet("a", "a0", { deletedAt: at, rev: 2 });
    const scopes = new Map([deleted, sheet("b", "a1")].map((s) => [s.id, s]));
    applyScopeMutations(scopes, [
      { op: "updateScope", id: "a", baseRev: 1, order: "a5" },
      { op: "deleteScope", id: "a", baseRev: 2, baseItemSeq: 0 },
      { op: "restoreScope", id: "b", baseRev: 1 },
      { op: "updateScope", id: "missing", baseRev: 1, order: "a2" },
    ], at);
    expect(scopes.get("a")).toEqual(deleted);
    expect(scopes.get("b")!.rev).toBe(1);
    expect(scopes.has("missing")).toBe(false);
  });

  it("never sends what only this iPad keeps with a delete", () => {
    const local: LocalMutation = { op: "deleteScope", id: "a", baseRev: 1, baseItemSeq: 3, expect: { items: ["x"] } };
    expect(wireMutation(local)).toEqual({ op: "deleteScope", id: "a", baseRev: 1, baseItemSeq: 3 });
    const plain: LocalMutation = { op: "updateScope", id: "a", baseRev: 1, order: "a1" };
    expect(wireMutation(plain)).toBe(plain);
    expect(sameItemSet(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameItemSet(["a", "b"], ["a"])).toBe(false);
    expect(sameItemSet(["a"], ["a", "c"])).toBe(false);
  });
});
