import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Client } from "../../../server/test/helpers.ts";
import { startConnectionServers } from "../connection/real-server.mjs";

const fixture = await startConnectionServers();
try {
  const instance = fixture.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const workspaceId = await browser.personalWorkspace();
  const ok = (response) => {
    if (response.statusCode !== 200) throw new Error(response.body);
    return response.json();
  };
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Field journal" }));
  const db = "/api/databases/" + database.id;
  const option = (name, color) => ({ id: randomUUID(), name, color });
  const forest = option("Forest", "green");
  const coast = option("Coast", "blue");
  const planned = { ...option("Planned", "gray"), group: "todo" };
  const complete = { ...option("Complete", "green"), group: "done" };
  const properties = [
    ["Notes", "text"],
    ["Count", "number"],
    ["Verified", "checkbox"],
    ["Habitat", "select", { options: [forest, coast] }],
    ["Tags", "multi_select", { options: [forest, coast] }],
    ["Status", "status", { options: [planned, complete] }],
    ["Observed", "date"],
    ["Website", "url"],
    ["Contact", "email"],
    ["Phone", "phone"],
    ["Recorded", "created_time"],
    ["Twice the count", "formula", { expression: 'prop("Count") * 2' }],
  ];
  const ids = {};
  for (const [name, type, config] of properties) {
    const { property } = ok(await browser.post(db + "/properties", { name, type, config }));
    ids[name] = property.id;
  }
  const { views } = ok(await browser.get(db)).database;
  ok(await browser.patch(db + "/views/" + views[0].id, { config: { calculations: { [ids.Count]: "sum" } } }));
  ok(await browser.post(db + "/views", { name: "List", type: "list", config: { groupBy: ids.Habitat } }));
  ok(await browser.post(db + "/views", { name: "Board", type: "board", config: { groupBy: ids.Status } }));
  let first;
  const count = Number(process.argv[2] ?? 320);
  for (let i = 1; i <= count; i++) {
    const { row } = ok(
      await browser.post(db + "/rows", {
        title: "Observation " + String(i).padStart(3, "0"),
        values: {
          [ids.Notes]: "Field notes",
          [ids.Count]: i,
          [ids.Verified]: i % 2 === 0,
          [ids.Habitat]: i % 2 ? forest.id : coast.id,
          [ids.Tags]: [forest.id],
          [ids.Status]: planned.id,
          [ids.Observed]: { start: "2026-03-28", end: null },
          [ids.Website]: "https://example.com",
          [ids.Contact]: "field@example.com",
          [ids.Phone]: "+31 20 123 4567",
        },
      }),
    );
    first ??= row.id;
  }
  if (process.argv.includes("--review")) {
    ok(
      await browser.patch(db + "/views/" + views[0].id, {
        config: { filters: [{ propertyId: ids.Observed, operator: "on_or_before", value: "today" }] },
      }),
    );
    ok(await browser.patch("/api/pages/" + database.id, { locked: true }));
    for (let i = 1; i < 20; i++) {
      const title = "Review database " + String(i).padStart(2, "0");
      const { database: extra } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title }));
      ok(await browser.post("/api/databases/" + extra.id + "/rows", { title: "Loaded " + title }));
    }
  }
  console.log(JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath, databaseId: database.id, first, count }));
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const command = line.trim();
    if (command === "quit") break;
    if (command === "offline" || command === "online") instance.setOffline(command === "offline");
    if (command === "lock") ok(await browser.patch("/api/pages/" + first, { locked: true }));
    if (command === "state") {
      const { rows } = ok(await browser.get(db)).database;
      console.log(JSON.stringify({ count: rows.length, first: rows[0], last: rows.at(-1) }));
    } else console.log(command);
  }
  input.close();
} finally {
  await fixture.close();
}
