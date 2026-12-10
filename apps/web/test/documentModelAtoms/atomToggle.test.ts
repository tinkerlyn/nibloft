// toggleMark over every range across atoms vs TipTap's toggleMark.
import { CommandManager, commands, type Editor } from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, normalizedWire, range, schema, serialized, webPeer } from "../documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
const frag = (doc: Y.Doc) => doc.getXmlFragment("default");
const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x,
  );
const A = () => schema.node("pageLink", { pageId: "a", title: "A" });
const H = () => schema.node("hardBreak");
const b = schema.mark("bold");
const i = schema.mark("italic");
const t = (s: string, m: ReturnType<typeof schema.mark>[] = []) => schema.text(s, m);
const shapes: Record<string, () => PMNode[]> = {
  plain: () => [t("ab"), A(), t("cd"), A(), t("e")],
  boldLeft: () => [t("ab", [b]), A(), t("cd")],
  boldAll: () => [t("ab", [b]), A(), t("cd", [b])],
  mixed: () => [t("a", [b, i]), A(), A(), t("c", [i]), H(), t("d", [b])],
  atomsOnly: () => [A(), A()],
};
for (const [name, make] of Object.entries(shapes))
  for (const mark of ["bold", "italic", "code"] as const)
    test(`${name}: toggle ${mark} on every range`, () => {
      const pdoc = schema.node("doc", null, [schema.node("paragraph", null, make())]);
      const len = pdoc.child(0).content.size;
      const fails: string[] = [];
      for (let f = 0; f < len; f++)
        for (let e = f + 1; e <= len; e++) {
          const base = serialized(pdoc, 19);
          const native = clone(base, 20);
          const web = clone(base, 21);
          const model = bindDocument(frag(native));
          const view = webPeer(web);
          const r = apply(model, { type: "toggleMark", range: range(model.project().blocks[0].ref, f, e), mark });
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, f + 1, e + 1)));
          const manager = new CommandManager({
            editor: {
              view,
              schema,
              extensionManager: { commands },
              get state() {
                return view.state;
              },
            } as unknown as Editor,
          });
          manager.commands.toggleMark(mark);
          const nw = stable(normalizedWire(frag(native)));
          const ww = stable(normalizedWire(frag(web)));
          if (!r.ok) fails.push(`[${f},${e}) refused ${r.reason}`);
          else if (nw !== ww) fails.push(`[${f},${e}) native=${nw} web=${ww}`);
          model.destroy();
          view.destroy();
          for (const doc of [base, native, web]) doc.destroy();
        }
      expect(fails).toEqual([]);
    });
