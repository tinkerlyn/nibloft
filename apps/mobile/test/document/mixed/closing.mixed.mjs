import { expect, it } from "vitest";
import { mixedWorld, paragraph } from "./harness.mjs";
import { waitUntil } from "./wait.mjs";

// The last keys typed in the browser before its page is closed, without a moment between: the browser drops the writes to
// its database, and what the socket has not sent (apps/web/src/editor/document-journal.ts). Whether it does is a matter of
// milliseconds, so each scenario tries several times: `MIXED_CLOSE_TRIES=100` for a thorough look. Without the repair
// some tries fail, more of them while the server is unreachable. A title waits a moment before it is saved, so closing at
// once lost it every time (saveSoon in apps/web/src/lib/editedText.ts). Not about the iPad: its own is last-keystroke.test.ts.

const tries = Number(process.env.MIXED_CLOSE_TRIES ?? 10);
const AT_ONCE = 4;

for (const offline of [false, true]) {
  it(`the last keys typed before the browser's page is closed are there when it is opened again${offline ? ", the server unreachable meanwhile" : ""}`, async () => {
    const w = await mixedWorld();
    const lost = [];
    const attempt = async (n) => {
      const id = await w.page([paragraph("Start")]);
      const typed = ` last${n}words`;
      const tab = await w.web.open(id);
      if (offline) {
        await tab.page.evaluate(() => {
          const caret = document.querySelector(".ProseMirror").editor.extensionManager.extensions.find(({ name }) => name === "collaborationCaret");
          caret.options.provider.configuration.websocketProvider.disconnect();
        });
      }
      await tab.typeAt("Start", typed);
      await tab.close();
      if (offline) expect(w.storedText(id)).not.toContain(typed);

      const again = await w.web.open(id);
      if (!(await again.plain()).includes(`Start${typed}`)) lost.push(await again.plain());
      else await waitUntil(() => w.storedText(id).includes(`Start${typed}`), { what: "the last keys to reach the server" });
      await again.close();
    };
    for (let from = 0; from < tries; from += AT_ONCE) {
      await Promise.all(Array.from({ length: Math.min(AT_ONCE, tries - from) }, (_, k) => attempt(from + k)));
    }
    expect(lost).toEqual([]);
    expect(w.web.errors).toEqual([]);
  });
}

it.each(["document", "notebook"])("the title of a %s typed before its page is closed is saved when the app is opened again", async (pageType) => {
  const w = await mixedWorld();
  expect((await w.owner.put("/api/admin/settings", { pageTypes: { notebook: true } })).statusCode).toBe(200);
  const lost = [];
  const open = async (id) => {
    const page = await w.web.context.newPage();
    await page.goto(`/page/${id}`);
    const title = page.getByLabel("Page title", { exact: true });
    // While a notebook opens, its page takes the place of a first one, and the title field being typed in goes with it.
    if (pageType === "notebook") await page.locator("canvas").first().waitFor({ state: "attached" });
    await title.waitFor();
    return { page, title };
  };
  for (let n = 0; n < tries; n++) {
    const created = await w.owner.post("/api/pages", { workspaceId: w.workspaceId, title: "Start", parentId: null, pageType });
    expect(created.statusCode, created.body).toBe(200);
    const { id } = created.json().page;
    const stored = () => w.sqlite.prepare("SELECT title FROM pages WHERE id = ?").get(id).title;
    const { page, title } = await open(id);
    await title.press("End");
    await page.keyboard.type(` last${n}`);
    await page.close();

    const again = await open(id);
    await waitUntil(() => stored() === `Start last${n}`, { what: "the title to reach the server" }).catch(() => lost.push(stored()));
    await again.page.close();
  }
  expect(lost).toEqual([]);
});
