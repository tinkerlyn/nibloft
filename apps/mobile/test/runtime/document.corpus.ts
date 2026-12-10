import * as Y from "yjs";
import { bindDocument, type EditIntent } from "../../src/reuse/document";
import {
  body,
  check,
  close,
  element,
  equalBytes,
  fixture,
  fixtures,
  fresh,
  load,
  paragraph,
  range,
  remember,
  snapshot,
  text,
  visible,
} from "./documentFixtures";
import { documentAncestorCases } from "./documentAncestor.corpus";
import { documentAtomReconcileCases } from "./documentAtomReconcile.corpus";
import { documentAtomCases } from "./documentAtoms.corpus";
import { documentAtomSplitCases } from "./documentAtomSplit.corpus";
import { documentIncrementalCases } from "./documentIncremental.corpus";
import { documentProtectionCases } from "./documentProtection.corpus";
import { documentStructureCases } from "./documentStructure.corpus";
import { documentTransactionCases } from "./documentTransaction.corpus";
import { defineCorpus, toHex } from "./suite";

const interopCases = defineCorpus("Document model", (test) => {
  test("web updates converge in both merge orders, including delete-only", () => {
    const initial = fixture("interop");
    const a = load(initial, 617);
    const b = load(initial, 618);
    const model = bindDocument(body(a));
    try {
      const verify = remember(element(body(a), 1));
      const {
        blocks: [block],
        revision,
      } = model.project();
      const vector = Y.encodeStateVector(a);
      check(model.apply({ type: "replaceText", range: range(block.ref, 8), text: "📝" }, revision).ok, "Native typing refused");
      const native = Y.encodeStateAsUpdate(a, vector);
      const web = fixture("webInsert");
      Y.applyUpdate(a, web);
      Y.applyUpdate(b, web);
      Y.applyUpdate(b, native);
      equalBytes(Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b), "Insert updates did not converge");
      equalBytes(Y.encodeStateVector(a), Y.encodeStateVector(b), "Insert state vectors did not converge");
      check(visible(model.project().blocks[0]) === "WEB alpha br📝avo", "Merged text is wrong");
      const mergedVector = Y.encodeStateVector(a);
      const beforeDelete = model.project().revision;
      const deletion = fixture("webDelete");
      check(Y.decodeUpdate(deletion).structs.length === 0, "Expected a delete-only update");
      Y.applyUpdate(a, deletion);
      Y.applyUpdate(b, deletion);
      check(model.project().revision === beforeDelete + 1, "Delete-only update did not advance revision");
      equalBytes(Y.encodeStateVector(a), mergedVector, "Delete-only update changed the state vector");
      equalBytes(Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b), "Delete updates did not converge");
      check(visible(model.project().blocks[0]) === "alpha br📝avo", "Deleted text is wrong");
      return { native: toHex(native), web: toHex(web), deletion: toHex(deletion), protectedItems: verify(a) + verify(b), ...snapshot(a) };
    } finally {
      model.destroy();
      close(a);
      close(b);
    }
  });

  test("five mixed and unsigned high client IDs converge in several orders", () => {
    const initial = fixture("interop");
    const base = load(initial, 77);
    const vector = Y.encodeStateVector(base);
    const verify = remember(element(body(base), 1));
    const ids = [4_294_967_290, 2_147_483_648, 2_147_483_647, 3, 1_000_000_007];
    let protectedItems = 0;
    try {
      const deltas = ids.map((id, index) => {
        const doc = load(initial, id);
        const model = bindDocument(body(doc));
        try {
          const {
            blocks: [block],
            revision,
          } = model.project();
          const offset = 1 + index * 2;
          check(model.apply({ type: "replaceText", range: range(block.ref, offset), text: index % 2 ? "😀" : "é" }, revision).ok, "Typing refused");
          check(model.apply({ type: "splitBlock", block: block.ref, offset: 2 }, model.project().revision).ok, "Split refused");
          protectedItems += verify(doc);
          return Y.encodeStateAsUpdate(doc, vector);
        } finally {
          model.destroy();
          close(doc);
        }
      });
      const orders = [
        [0, 1, 2, 3, 4],
        [4, 3, 2, 1, 0],
        [2, 4, 0, 3, 1],
      ];
      const results = orders.map((order) => {
        const doc = load(initial, 42);
        try {
          for (const index of order) Y.applyUpdate(doc, deltas[index]);
          protectedItems += verify(doc);
          return snapshot(doc);
        } finally {
          close(doc);
        }
      });
      check(
        results.every(({ update, vector }) => update === results[0].update && vector === results[0].vector),
        "High-ID merges diverged",
      );
      return { deltas: deltas.map(toHex), protectedItems, ...results[0] };
    } finally {
      close(base);
    }
  });

  test("local edits at every UTF-16 boundary preserve the pair and combining sequence", () => {
    const source = fresh(17);
    const value = "A😀e\u0301Z";
    body(source).insert(0, [paragraph(value)]);
    const initial = Y.encodeStateAsUpdate(source);
    try {
      const operations = ["replaceText", "splitBlock", "insertHardBreak"] as const;
      const outcomes = operations.flatMap((type) =>
        Array.from({ length: value.length + 1 }, (_, offset) => {
          const doc = load(initial, 42);
          const model = bindDocument(body(doc));
          try {
            const {
              blocks: [block],
              revision,
            } = model.project();
            const intent: EditIntent = type === "replaceText" ? { type, range: range(block.ref, offset), text: "x" } : { type, block: block.ref, offset };
            const result = model.apply(intent, revision);
            if (offset === 2) {
              check(!result.ok && result.reason === "invalid-range", `${type} accepted a mid-pair offset`);
              equalBytes(Y.encodeStateAsUpdate(doc), initial, "Refused edit changed bytes");
            } else {
              check(result.ok, `${type} refused the offset ${offset}`);
              const pieces = model.project().blocks.map(visible);
              const left = value.slice(0, offset);
              const right = value.slice(offset);
              if (type === "splitBlock") {
                check(pieces.length === 2 && pieces[0] === left && pieces[1] === right, "Unexpected UTF-16 split");
              } else {
                check(pieces[0] === left + (type === "replaceText" ? "x" : "\ufffc") + right, "Unexpected UTF-16 edit");
              }
            }
            return { type, offset, result: result.ok ? "applied" : result.reason, state: snapshot(doc) };
          } finally {
            model.destroy();
            close(doc);
          }
        }),
      );
      const model = bindDocument(body(source));
      try {
        const {
          blocks: [block],
          revision,
        } = model.project();
        const invalid = model.apply({ type: "replaceText", range: range(block.ref, 3), text: "\ud800" }, revision);
        check(!invalid.ok && invalid.reason === "invalid-text", "A lone surrogate was accepted");
        equalBytes(Y.encodeStateAsUpdate(source), initial, "Refused lone surrogate changed bytes");
      } finally {
        model.destroy();
      }
      return outcomes;
    } finally {
      close(source);
    }
  });

  const remoteCases = [
    { name: "insert inside a surrogate pair", offset: 2, insert: true, expected: "A�x�e\u0301Z", caret: 4, end: 6 },
    { name: "delete half a surrogate pair", offset: 1, insert: false, expected: "A�e\u0301Z", caret: 2, end: 4 },
    { name: "insert inside a combining sequence", offset: 4, insert: true, expected: "A😀ex\u0301Z", caret: 3, end: 6 },
    { name: "delete a combining character", offset: 4, insert: false, expected: "A😀eZ", caret: 3, end: 4 },
  ] as const;
  for (const { name, offset, insert, expected, caret, end } of remoteCases) {
    test(`remote Unicode / ${name} beside a selection and inside an anchor`, () => {
      const doc = fresh(17);
      body(doc).insert(0, [paragraph("A😀e\u0301Z")]);
      const peer = load(Y.encodeStateAsUpdate(doc), 42);
      const model = bindDocument(body(doc));
      try {
        const block = model.project().blocks[0].ref;
        const selection = model.createSelection(range(block, 3));
        const passage = model.createAnchor(range(block, 1, 6));
        check(selection && passage, "Expected local relative positions");
        const remote = text(element(body(peer), 0));
        if (insert) remote.insert(offset, "x");
        else remote.delete(offset, 1);
        const update = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc));
        Y.applyUpdate(doc, update);
        check(visible(model.project().blocks[0]) === expected, "Unexpected remote Unicode result");
        const resolved = model.resolveSelection(selection);
        const anchor = model.resolveAnchor(passage.anchor);
        check(resolved?.from.offset === caret && resolved.to.offset === caret, `Unexpected selection: ${JSON.stringify(resolved)}`);
        check(
          anchor?.source === "relative" && anchor.range.from.offset === 1 && anchor.range.to.offset === end + 1,
          `Unexpected anchor: ${JSON.stringify(anchor)}`,
        );
        equalBytes(Y.encodeStateAsUpdate(doc), Y.encodeStateAsUpdate(peer), "Remote Unicode bytes diverged");
        return { resolved: JSON.stringify(resolved), anchor: JSON.stringify(anchor), delta: toHex(update), ...snapshot(doc) };
      } finally {
        model.destroy();
        close(doc);
        close(peer);
      }
    });
  }

  test("web comment anchors survive typing before, inside and after", () => {
    const doc = load(fixture("interop"), 617);
    const model = bindDocument(body(doc));
    try {
      const block = model.project().blocks[0].ref;
      const verify = remember(element(body(doc), 1));
      const { anchor, quote } = fixtures.anchor;
      const created = model.createAnchor(range(block, 6, 11));
      check(created?.anchor.start === anchor.start && created.anchor.end === anchor.end && created.quote === quote, "Native anchor differs from web");
      const positions = [
        [6, 11],
        [7, 12],
        [7, 13],
        [7, 13],
      ];
      const resolved = positions.map(([from, to], step) => {
        if (step > 0) {
          const offset = [6, 9, 13][step - 1];
          const value = ["[", "•", "]"][step - 1];
          check(model.apply({ type: "replaceText", range: range(block, offset), text: value }, model.project().revision).ok, "Typing refused");
        }
        const result = model.resolveAnchor(anchor);
        check(result?.source === "relative", "Relative anchor stopped resolving");
        check(
          result.range.from.block === block && result.range.to.block === block && result.range.from.offset === from && result.range.to.offset === to,
          "Relative anchor resolved at the wrong offset",
        );
        return [result.range.from.offset, result.range.to.offset];
      });
      return { anchor, quote, resolved, protectedItems: verify(doc), ...snapshot(doc) };
    } finally {
      model.destroy();
      close(doc);
    }
  });

  test("a passage resolves by quote after split and join and disappears after block deletion", () => {
    const doc = load(fixture("interop"), 617);
    const model = bindDocument(body(doc));
    try {
      const { anchor, quote } = fixtures.anchor;
      const verify = remember(element(body(doc), 1));
      const original = model.project().blocks[0].ref;
      check(model.apply({ type: "splitBlock", block: original, offset: 6 }, model.project().revision).ok, "Split refused");
      const tail = model.project().blocks[1].ref;
      const split = model.resolveAnchor(anchor, quote);
      check(split?.source === "quote" && split.range.from.block === tail, "Split lost the quote fallback");
      check(model.apply({ type: "joinBlocks", block: original, next: tail }, model.project().revision).ok, "Join refused");
      const joined = model.resolveAnchor(anchor, quote);
      check(joined?.source === "quote" && joined.range.from.block === original, "Join lost the quote fallback");
      check(model.apply({ type: "deleteBlock", block: original }, model.project().revision).ok, "Delete refused");
      check(model.resolveAnchor(anchor, quote) === null, "Deleted passage still resolved");
      return { split: JSON.stringify(split), joined: JSON.stringify(joined), protectedItems: verify(doc), ...snapshot(doc) };
    } finally {
      model.destroy();
      close(doc);
    }
  });
});

export const documentCorpus = [
  ...documentProtectionCases,
  ...documentAncestorCases,
  ...interopCases,
  ...documentTransactionCases,
  ...documentStructureCases,
  ...documentAtomCases,
  ...documentAtomReconcileCases,
  ...documentAtomSplitCases,
  ...documentIncrementalCases,
];
