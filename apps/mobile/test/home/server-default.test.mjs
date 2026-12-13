import { afterEach, expect, it } from "vitest";
import { makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { DEFAULT_HOME_BLOCKS, homeBlocks } from "../../src/home/model";
import { readReferenceDocument } from "../../src/library/document";

const disposers = [];
afterEach(async () => {
  for (const close of disposers.splice(0).reverse()) await close();
});

it("draws a new home page exactly like the default it shows before the body downloads", async () => {
  const app = await makeApp(undefined, { DEMO_PAGE: "false" });
  disposers.push(() => app.close());
  const owner = await setupAdmin(app);
  const response = await owner.get("/api/home");
  expect(response.statusCode, response.body).toBe(200);
  const { pageId } = response.json();
  const { content_state: state } = app.db.$client.prepare("SELECT content_state FROM pages WHERE id = ?").get(pageId);
  // The device reads the same Yjs state the server stores, through the same projection the Library uses.
  const blocks = homeBlocks(readReferenceDocument(new Uint8Array(state)));
  const strip = (list) => list.map(({ key: _key, ...rest }) => rest);
  expect(strip(blocks)).toEqual(strip(DEFAULT_HOME_BLOCKS));
});
