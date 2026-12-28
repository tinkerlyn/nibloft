import { expect, it } from "vitest";
import { mixedWorld } from "./harness.mjs";
import { waitUntil } from "./wait.mjs";

// Not about the iPad: a synced block in the web app when its details can't be read again. They are asked for once more
// four seconds after the block opens, and tried twice after that.
const ASKED_AGAIN = 9_000;
const INNER = "[data-synced-inner] .ProseMirror";

async function opened() {
  const w = await mixedWorld();
  const outer = await w.owner.createPage(w.workspaceId, "Around");
  const content = [{ type: "paragraph", content: [{ type: "text", text: "Start" }] }];
  const { id } = (await w.owner.post(`/api/pages/${outer}/synced-blocks`, { content })).json();
  await w.owner.put(`/api/pages/${outer}/content`, {
    content: { type: "doc", content: [{ type: "syncedBlock", attrs: { sourceId: id } }, { type: "paragraph" }] },
  });
  const page = await w.web.context.newPage();
  await page.goto(`/page/${outer}`);
  const line = page.locator(`${INNER} p`, { hasText: "Start" });
  await line.waitFor();
  return { w, id, page, line, missing: page.locator("[data-synced-block-missing]") };
}

it("a synced block stays and takes typing without a connection, and sends it afterwards", async () => {
  const { w, id, page, line, missing } = await opened();
  await line.click();
  await page.keyboard.press("End");
  await w.web.context.setOffline(true);
  await page.keyboard.type(" one");
  await page.waitForTimeout(ASKED_AGAIN);
  expect(await missing.count()).toBe(0);
  await page.keyboard.type(" two");
  expect(await line.innerText()).toBe("Start one two");
  await w.web.context.setOffline(false);
  await waitUntil(() => w.storedText(id).includes("Start one two"), { what: "the typing to reach the server", timeout: 60_000 });
  expect(await line.innerText()).toBe("Start one two");
  expect(w.web.errors).toEqual([]);
});

it("a synced block that is refused goes, and stays gone when asking again fails", async () => {
  const { id, page, missing } = await opened();
  const details = `**/api/synced-blocks/${id}`;
  await page.route(details, (route) => route.fulfill({ status: 403, json: { error: "forbidden" } }));
  await missing.waitFor();
  expect(await page.locator(INNER).count()).toBe(0);
  await page.unroute(details);
  let failed = 0;
  await page.route(details, (route) => (failed++, route.abort()));
  // Everything on screen is asked for again when the network comes back.
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await waitUntil(() => failed >= 3, { what: "the block to be asked for again, and twice more", timeout: 30_000 });
  await page.waitForTimeout(500);
  expect(await missing.count()).toBe(1);
  expect(await page.locator(INNER).count()).toBe(0);
});
