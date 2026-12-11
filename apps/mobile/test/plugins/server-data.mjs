import { randomUUID } from "node:crypto";
import { Client } from "../../../server/test/helpers.ts";
import { writeContent } from "../../../server/src/collab.ts";
import { pages as storedPages } from "../../../server/src/db/schema.ts";

export const opaqueValue = '{ "lat": 52.1, "label": "Café 🗺️", "lng": 4.3, "extra": [null, {"b":2,"a":1}] }';

export function ok(response) {
  if (response.statusCode !== 200) throw new Error(response.body);
  return response.json();
}

export async function seedPluginData(instance, { pages = false, viewSettings = false } = {}) {
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const workspaceId = await browser.personalWorkspace();
  ok(await browser.patch("/api/admin/plugins/rating", { enabled: true }));
  ok(await browser.patch("/api/admin/plugins/map", { enabled: true }));
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Plugin ratings" }));
  const route = "/api/databases/" + database.id;
  const addProperty = async (name, type, config) => ok(await browser.post(route + "/properties", { name, type, config })).property;
  const rating = await addProperty("Rating", "plugin", { plugin: { id: "rating", type: "stars" } });
  const external = await addProperty("Location", "plugin", { plugin: { id: "map", type: "place" } });
  const note = await addProperty("Notes", "text");
  const addRow = async (title, values) => ok(await browser.post(route + "/rows", { title, values })).row;
  const first = await addRow("First observation", { [rating.id]: "3", [external.id]: opaqueValue, [note.id]: "Original" });
  await addRow("Second observation", { [rating.id]: "5" });
  await addRow("Unrated", {});
  const { database: seeded } = ok(await browser.get(route));
  const table = seeded.views[0];
  const config = {
    sorts: [{ propertyId: rating.id, direction: "desc" }],
    filters: [{ propertyId: rating.id, operator: "is_not_empty" }],
    calculations: { [rating.id]: "count_unique" },
  };
  if (viewSettings) ok(await browser.patch(route + "/views/" + table.id, { config }));
  const list = ok(await browser.post(route + "/views", { name: "List", type: "list", config: {} })).view;
  let documentId, pluginPageId;
  if (pages) {
    documentId = await browser.createPage(workspaceId, "Document with a map");
    // This simulates a catalog from a newer server that knows how to open this page type.
    pluginPageId = randomUUID();
    instance.app.db
      .insert(storedPages)
      .values({
        id: pluginPageId,
        workspaceId,
        title: "Plugin page",
        pageType: "partner_calendar",
        position: 99,
        createdBy: await browser.id(),
      })
      .run();
    const paragraph = (text) => ({ type: "paragraph", content: [{ type: "text", text }] });
    await writeContent(instance.app.collab, instance.app.db, documentId, {
      type: "doc",
      content: [
        paragraph("Prose before the plugin block."),
        { type: "plugin_map__map", attrs: { data: opaqueValue } },
        paragraph("Prose after the plugin block."),
      ],
    });
  }
  return { browser, databaseId: database.id, route, rating, external, note, first, table, list, config, documentId, pluginPageId };
}
