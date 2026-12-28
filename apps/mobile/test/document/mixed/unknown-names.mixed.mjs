import { expect, it } from "vitest";
import * as Y from "yjs";
import { mixedWorld, paragraph } from "./harness.mjs";
import { waitUntil } from "./wait.mjs";

// Not about the iPad: blocks that the web editor doesn't know, under names that another client chose. It lives here
// because only a real browser makes the editor again, and keeps what it met from one page to the next.

/** One block of that name between two lines, as a client with rights on the page can write it. */
function bodyWith(name) {
  const doc = new Y.Doc();
  try {
    const line = (text) => {
      const el = new Y.XmlElement("paragraph");
      el.insert(0, [new Y.XmlText(text)]);
      return el;
    };
    const block = new Y.XmlElement(name);
    block.setAttribute("data", "{}");
    doc.getXmlFragment("default").insert(0, [line("above it"), block, line("below it")]);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}
/** Another page in the same tab, without loading the app anew. */
async function follow(tab, pageId, words) {
  await tab.page.evaluate((path) => {
    history.pushState({}, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/page/${pageId}`);
  await tab.ready();
  await waitUntil(async () => (await tab.dom()).includes(words), { what: `the page with "${words}"` });
}

it("a block's name that means something to the editor harms neither its page, nor the next one, nor the app", async () => {
  const w = await mixedWorld();
  const web = await w.freshWeb();
  for (const name of ["inline", "block", "bold", "7"]) {
    const shared = await w.page([], undefined, `Shared ${name}`);
    w.installBody(shared, bodyWith(name));
    // Ends in a line of text: after a list, any browser adds one.
    const list = { type: "bulletList", content: [{ type: "listItem", content: [paragraph("an item")] }] };
    const next = await w.page([paragraph("private words"), list, paragraph("the end")], undefined, name);
    const before = [shared, next].map((id) => Buffer.from(w.contentState(id)));

    const tab = await web.open(shared);
    await tab.page.locator('[data-editor-state="unknown"]').waitFor();
    expect(await tab.dom(), name).toContain("below it");
    await tab.page.locator(".nibloft-content p").first().click();
    await tab.page.keyboard.type("nope");
    expect(await tab.wrote(), name).toBe(false);

    await follow(tab, next, "an item");
    expect(await tab.dom(), name).toContain("private words");
    expect(await tab.page.locator('[data-unknown-shown], [data-editor-state="unknown"]').count(), name).toBe(0);
    expect(await tab.wrote(), name).toBe(false);
    await tab.page.close();
    expect(Buffer.from(w.contentState(shared)).equals(before[0]), name).toBe(true);
    expect(Buffer.from(w.contentState(next)).equals(before[1]), name).toBe(true);
  }
  expect(web.errors).toEqual([]);
});

it("a page that holds an unknown block from the start shows a placeholder for it and takes typing", async () => {
  const w = await mixedWorld();
  const pageId = await w.page([], undefined, "Newer");
  w.installBody(pageId, bodyWith("future"));
  const tab = await (await w.freshWeb()).open(pageId);
  await tab.page.locator('[data-unknown-shown="future"]').waitFor();
  await tab.typeAt("below it", " typed");
  await w.waitStored(pageId, ["below it typed"]);
  const doc = w.storedDoc(pageId);
  expect(doc.getXmlFragment("default").get(1).toString()).toBe('<future data="{}"></future>');
  doc.destroy();
});
