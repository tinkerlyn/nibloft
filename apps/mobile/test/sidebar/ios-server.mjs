import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { pages } from "../../../server/src/db/schema.ts";
import { Client } from "../../../server/test/helpers.ts";
import { startConnectionServers } from "../connection/real-server.mjs";

const fixture = await startConnectionServers();
try {
  const instance = fixture.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const personal = await browser.personalWorkspace();
  const root = await browser.createPage(personal, "Biology");
  const first = await browser.createPage(personal, "Cell biology", root);
  const second = await browser.createPage(personal, "Reading notes", root);
  const third = await browser.createPage(personal, "Lab notes", root);
  const notebook = randomUUID();
  instance.app.db
    .insert(pages)
    .values({ id: notebook, workspaceId: personal, parentId: root, position: 3, title: "Course notebook", pageType: "notebook" })
    .run();
  const response = await browser.post("/api/workspaces", { name: "Study group" });
  const group = response.json().workspace.id;
  await browser.createPage(group, "Field journal");
  await browser.put(`/api/favorites/${root}`, {});
  const deep = [];
  if (process.argv.includes("--deep")) {
    deep.push(await browser.createPage(personal, "Field guide"));
    for (let level = 1; level <= 8; level++) {
      deep.push(await browser.createPage(personal, "Level " + level, deep.at(-1)));
    }
  }
  console.log(JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath, root, first, second, third, notebook, deep }));
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    if (line.trim() === "quit") break;
    if (line.trim() === "offline" || line.trim() === "online") {
      instance.setOffline(line.trim() === "offline");
      console.log(line.trim());
    }
    if (line.trim() === "bulk") {
      const insert = instance.app.db.insert(pages);
      instance.app.db.$client.transaction(() => {
        for (let i = 0; i < 4_995 - deep.length; i++) {
          insert.values({ id: randomUUID(), workspaceId: personal, parentId: root, position: i + 10, title: "Reading " + (i + 1) }).run();
        }
      })();
      console.log(`Added ${4_995 - deep.length} pages to Biology`);
    }
    if (line.trim() === "state") {
      console.log(
        JSON.stringify(
          (await browser.get(`/api/workspaces/${personal}/pages`)).json().pages.map(({ id, title, parentId, position }) => ({ id, title, parentId, position })),
        ),
      );
    }
  }
  input.close();
} finally {
  await fixture.close();
}
