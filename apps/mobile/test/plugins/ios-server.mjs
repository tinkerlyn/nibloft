import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { startConnectionServers } from "../connection/real-server.mjs";
import { ok, seedPluginData } from "./server-data.mjs";

const fixture = await startConnectionServers();
try {
  const [instance] = fixture.instances;
  const { browser, route, databaseId, first, rating, documentId, pluginPageId } = await seedPluginData(instance, { pages: true });
  const pluginRowId = randomUUID();
  instance.app.db.$client
    .prepare(
      `
    INSERT INTO pages (id, workspace_id, parent_id, kind, page_type, title, created_by, position, props)
    SELECT ?, workspace_id, parent_id, kind, 'partner_calendar', 'Plugin-type observation', created_by, 99, props FROM pages WHERE id = ?
  `,
    )
    .run(pluginRowId, first.id);
  console.log(
    JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath, databaseId, documentId, pluginPageId, pluginRowId, first: first.id, rating: rating.id }),
  );
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    if (line === "quit") break;
    if (line === "offline" || line === "online") instance.setOffline(line === "offline");
    if (line === "state") {
      const row = ok(await browser.get(route + "/rows/" + first.id)).row;
      console.log(JSON.stringify(row.values));
    } else console.log(line);
  }
  input.close();
} finally {
  await fixture.close();
}
