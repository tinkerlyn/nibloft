import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, enter, schema, serialized, webPeer } from "../documentModelHarness";
import { canon, frag, nativeTextblocks, normalizedWire, textblockStart } from "./gen";
vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
test.each([
  ["bulletList", 0, false],
  ["bulletList", 1, false],
  ["bulletList", 2, false],
  ["orderedList", 2, false],
  ["orderedList", 2, true],
] as const)("heading in %s, offset %i of 2, following child %s", (type, offset, following) => {
  const heading = schema.node("heading", { level: 2 }, [schema.text("ab")]);
  const children = [schema.node("paragraph", null, [schema.text("head")]), heading];
  if (following) children.push(schema.node("paragraph", null, [schema.text("tail")]));
  const doc = schema.node("doc", null, [schema.node(type, type === "orderedList" ? { start: 5 } : null, [schema.node("listItem", null, children)])]);
  const base = serialized(doc, 19);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const model = bindDocument(frag(native));
  const view = webPeer(web);
  expect(apply(model, { type: "splitBlock", block: nativeTextblocks(model.project().blocks)[1].ref, offset })).toMatchObject({ ok: true });
  view.dispatch(enter(view.state, textblockStart(view.state.doc, 1) + offset)!);
  const n = canon(normalizedWire(frag(native)));
  const w = canon(normalizedWire(frag(web)));
  if (n !== w) process.stderr.write(`\noffset ${offset}\n N ${n}\n W ${w}\n`);
  expect(n).toBe(w);
});
