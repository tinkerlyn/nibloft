import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { InlineAtomName, TextRange } from "../src/index";
import { base, field, ipad, pull, ref, replica, send, typeAt } from "./moves-fixture";

/**
 * A mention chosen on the iPad while a browser types in the same line, neither having seen the other's edit. Nothing the
 * browser types is lost, whichever edit arrives first. The text after the mention in its run is written again behind it,
 * and the emptied characters stay before it: what the browser types there meanwhile shows right before the mention, as
 * with a line break, and as on the web, which writes a mention in the same way.
 */

const mention = { name: "userMention" as InlineAtomName, attrs: { id: "m1", userId: "u1", groupId: null, name: "Ann", by: "u2" } };
const line = (doc: Y.Doc) =>
  (doc.getXmlFragment(field).get(0) as Y.XmlElement)
    .toArray()
    .map((part) =>
      part instanceof Y.XmlText
        ? part
            .toDelta()
            .map(({ insert }: { insert: string }) => insert)
            .join("")
        : "<Ann>",
    )
    .join("");

function scene(text: string) {
  const origin = base(text, "tail");
  const [server, web, device] = [replica(origin), replica(origin), ipad(origin)];
  return {
    choose() {
      const block = ref(device, 0);
      const from = text.indexOf("@an");
      const range: TextRange = { from: { block, offset: from }, to: { block, offset: from + 3 } };
      expect(device.model.apply({ type: "insertInline", range, ...mention, text: " " }, device.model.project().revision)).toMatchObject({ ok: true });
    },
    types: (needle: string, typed: string) => typeAt(web, 0, line(web).indexOf(needle) + needle.length, typed),
    /** The browser's edit is on the server when the iPad reads and sends. */
    browserFirst() {
      send(web, server);
      pull(device, server);
      send(device.doc, server);
      send(server, web);
    },
    /** The iPad's edit is on the server when the browser's arrives, and the iPad reads that later. */
    ipadFirst() {
      send(device.doc, server);
      send(web, server);
      send(server, web);
      pull(device, server);
      send(device.doc, server);
      send(server, web);
    },
    /** The line, the same on every side. */
    line() {
      expect(line(web)).toBe(line(server));
      expect(line(device.doc)).toBe(line(server));
      return line(server);
    },
  };
}

describe.each(["browserFirst", "ipadFirst"] as const)("%s", (order) => {
  it("what the browser types before and after the word stays, once", () => {
    const page = scene("start one @an two end");
    page.choose();
    page.types("start", " before");
    page.types("two", " after");
    page[order]();
    expect(page.line()).toBe("start before one  after<Ann>  two end");
  });

  it("at the end of the line, where nothing is written again", () => {
    const page = scene("start one @an");
    page.choose();
    page.types("start", " before");
    page.types("@an", " after");
    page[order]();
    expect(page.line()).toBe("start before one  after<Ann> ");
  });

  it("at the start of the line, where nothing is written again", () => {
    const page = scene("@an two end");
    page.choose();
    page.types("two", " after");
    page[order]();
    expect(page.line()).toBe("<Ann>  two after end");
  });

  it("what the browser types into the word itself stays beside the mention", () => {
    const page = scene("start @an end");
    page.choose();
    page.types("@a", "X");
    page[order]();
    expect(page.line()).toBe("start X<Ann>  end");
  });
});
