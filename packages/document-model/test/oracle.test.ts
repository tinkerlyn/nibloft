import { expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, type ProjectionChanges, type TextSplice } from "../src/index";
import { body } from "./fixtures";

const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;

/**
 * The splices of every publication against an oracle that aligns units by their Yjs identity: random local edits,
 * undo and redo, a peer's updates, and a type observer that sometimes writes in the same cleanup (deleting a newer unit
 * before an older one, so its transaction's delete set is still unsorted when the binding reads it).
 * `SPLICE_ORACLE_SEEDS` widens the run.
 */

/** Unit identities of a paragraph: one per UTF-16 unit of its live text items, one per live inline element. */
function units(paragraph: Y.XmlElement): string[] {
  const out: string[] = [];
  for (let item = paragraph._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const c = item.content;
    if (c instanceof Y.ContentType && c.type instanceof Y.XmlText) {
      for (let part = c.type._start; part; part = part.right) {
        if (part.deleted || !part.countable) continue;
        for (let i = 0; i < part.length; i++) out.push(`${part.id.client}:${part.id.clock + i}`);
      }
    } else out.push(`${item.id.client}:${item.id.clock}`);
  }
  return out;
}

/** The splices that turn `before` into `after`, aligning units by identity (Yjs never reorders surviving items). */
function oracle(before: readonly string[], after: readonly string[]): TextSplice[] {
  const kept = new Set(after);
  const both = before.filter((unit) => kept.has(unit));
  const keptSet = new Set(both);
  const splices: TextSplice[] = [];
  let i = 0;
  let j = 0;
  for (let k = 0; k <= both.length; k++) {
    const target = both[k];
    let removed = 0;
    let inserted = 0;
    const offset = j;
    while (i < before.length && before[i] !== target) {
      if (!keptSet.has(before[i]!)) removed++;
      i++;
    }
    while (j < after.length && after[j] !== target) {
      inserted++;
      j++;
    }
    if (removed || inserted) splices.push({ offset, removed, inserted });
    i++;
    j++;
  }
  return splices;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let v = s;
    v = Math.imul(v ^ (v >>> 15), v | 1);
    v ^= v + Math.imul(v ^ (v >>> 7), v | 61);
    return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
  };
}

const paragraphs = (doc: Y.Doc) =>
  body(doc)
    .toArray()
    .filter((n): n is Y.XmlElement => n instanceof Y.XmlElement);
const texts = (p: Y.XmlElement) => p.toArray().filter((n): n is Y.XmlText => n instanceof Y.XmlText);

/** One random raw edit inside the paragraphs of `doc`. */
function edit(doc: Y.Doc, random: () => number) {
  const pick = (n: number) => Math.floor(random() * n);
  const ps = paragraphs(doc);
  const p = ps[pick(ps.length)]!;
  const ts = texts(p);
  const roll = random();
  if (roll < 0.3 && ts.length) {
    const t = ts[pick(ts.length)]!;
    // Odd offsets can land between the halves of a surrogate pair.
    t.insert(pick(t.length + 1), ["no ", "n", "😀", "o", "no"][pick(5)]!, random() < 0.2 ? { bold: true } : undefined);
  } else if (roll < 0.5 && ts.some((t) => t.length)) {
    const t = ts.filter((x) => x.length)[pick(ts.filter((x) => x.length).length)]!;
    const at = pick(t.length);
    t.delete(at, 1 + pick(Math.min(4, t.length - at)));
  } else if (roll < 0.6 && ts.some((t) => t.length > 1)) {
    const t = ts.filter((x) => x.length > 1)[0]!;
    const at = pick(t.length - 1);
    t.format(at, 1 + pick(t.length - at), { italic: random() < 0.5 ? true : null });
  } else if (roll < 0.72) {
    const children = p.length;
    const at = pick(children + 1);
    if (random() < 0.5) p.insert(at, [new Y.XmlElement("hardBreak")]);
    else {
      const t = new Y.XmlText();
      p.insert(at, [t]);
      t.insert(0, "no");
    }
  } else if (roll < 0.82 && p.length > 1) {
    p.delete(pick(p.length), 1);
  } else if (roll < 0.9 && ts.length) {
    // Insert and delete in one batch: a remote delete set of items inserted with it.
    const t = ts[pick(ts.length)]!;
    const at = pick(t.length + 1);
    t.insert(at, "zz");
    t.delete(at, 1);
  } else if (ts.length) {
    const t = ts[pick(ts.length)]!;
    t.insert(pick(t.length + 1), "x");
  }
}

for (const gc of [true, false]) {
  test(`splices equal an identity oracle across local edits, undo, a peer and an observer that writes (gc ${gc})`, () => {
    const mismatches: string[] = [];
    let compared = 0;
    let observerWrites = 0;
    for (let seed = 1; seed <= Number(env.SPLICE_ORACLE_SEEDS ?? 300) && mismatches.length < 5; seed++) {
      const random = rng(seed);
      const doc = new Y.Doc({ gc });
      doc.clientID = 10;
      const fragment = body(doc);
      doc.transact(() => {
        for (const text of ["no no no", "ab😀cd no"]) {
          const p = new Y.XmlElement("paragraph");
          fragment.push([p]);
          const t = new Y.XmlText();
          p.insert(0, [t]);
          t.insert(0, text);
          p.insert(1, [new Y.XmlElement("hardBreak")]);
          const u = new Y.XmlText();
          p.insert(2, [u]);
          u.insert(0, "no no");
        }
      });
      const peer = new Y.Doc({ gc });
      peer.clientID = 20;
      body(peer);
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      // A type observer that sometimes writes during cleanup: deletes two of this client's units, newer clock first.
      let armed = false;
      fragment.observeDeep(() => {
        if (!armed) return;
        armed = false;
        for (const p of paragraphs(doc)) {
          for (const t of texts(p)) {
            const own: { clock: number; index: number }[] = [];
            let index = 0;
            for (let it = t._start; it; it = it.right) {
              if (it.deleted || !it.countable) continue;
              if (it.id.client === doc.clientID && !(it.content instanceof Y.ContentEmbed))
                for (let k = 0; k < it.length; k++) own.push({ clock: it.id.clock + k, index: index + k });
              index += it.length;
            }
            const sorted = [...own].sort((a, b) => b.clock - a.clock);
            const newer = sorted[0];
            const older = sorted.find((u) => u.index < (newer?.index ?? -1) - 1 || u.index > (newer?.index ?? 0) + 1);
            if (newer && older && newer.clock > older.clock) {
              observerWrites++;
              doc.transact(() => {
                // The newer unit first, then the older one, whose index moves down if it came after.
                t.delete(newer.index, 1);
                t.delete(older.index > newer.index ? older.index - 1 : older.index, 1);
              }, "observer");
              return;
            }
          }
        }
      });
      const binding = bindDocument(fragment);
      const manager = new Y.UndoManager(fragment, { trackedOrigins: new Set(["edit"]), captureTimeout: 0 });
      let previous = new Map<Y.XmlElement, string[]>(paragraphs(doc).map((p) => [p, units(p)]));
      let refs = new Map<Y.XmlElement, string>();
      const refresh = () => {
        const blocks = binding.project().blocks;
        refs = new Map(paragraphs(doc).map((p, i) => [p, blocks[i]!.ref]));
      };
      refresh();
      binding.subscribe((projection, changes: ProjectionChanges) => {
        const now = new Map<Y.XmlElement, string[]>(paragraphs(doc).map((p) => [p, units(p)]));
        const expected = new Map<string, TextSplice[]>();
        for (const [p, after] of now) {
          const before = previous.get(p);
          if (!before) continue;
          const splices = oracle(before, after);
          // A unit replaced by an identical one leaves the view (and the display) as it was: nothing to place.
          if (splices.length && changes.changed.some((c) => c.ref === refs.get(p))) expected.set(refs.get(p)!, splices);
        }
        const actual = new Map(changes.text.map((c) => [c.ref, [...c.splices]]));
        compared++;
        const e = JSON.stringify([...expected].sort());
        const a = JSON.stringify([...actual].sort());
        if (e !== a) {
          const textOf = (p: Y.XmlElement) =>
            p
              .toArray()
              .map((n) => (n instanceof Y.XmlText ? n.toString() : "<br>"))
              .join("");
          const missing = [...expected.keys()]
            .filter((ref) => !actual.has(ref))
            .map((ref) => {
              const p = [...refs].find(([, r]) => r === ref)![0];
              return `${ref} now "${textOf(p)}" changedListed=${changes.changed.some((c) => c.ref === ref)}`;
            });
          mismatches.push(`seed ${seed} rev ${projection.revision}: expected ${e} got ${a} | missing: ${missing.join(", ")}`);
        }
        previous = now;
        refresh();
      });
      for (let step = 0; step < 30; step++) {
        const roll = random();
        if (roll < 0.3) doc.transact(() => edit(doc, random), "edit");
        else if (roll < 0.4) {
          armed = true;
          doc.transact(() => edit(doc, random), "edit");
          armed = false;
        } else if (roll < 0.5) manager.undo();
        else if (roll < 0.55) manager.redo();
        else if (roll < 0.8) {
          const count = 1 + Math.floor(random() * 3);
          const sv = Y.encodeStateVector(doc);
          for (let k = 0; k < count; k++) peer.transact(() => edit(peer, random));
          if (random() < 0.5) armed = true;
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, sv), "remote");
          armed = false;
        } else Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(peer)));
      }
      manager.destroy();
      binding.destroy();
      doc.destroy();
      peer.destroy();
    }
    if (env.SPLICE_ORACLE_SEEDS) console.log(`gc ${gc}: compared ${compared} publications, ${observerWrites} observer writes`);
    expect(mismatches).toEqual([]);
    expect(compared).toBeGreaterThan(1_000);
    expect(observerWrites).toBeGreaterThan(0);
  });
}
