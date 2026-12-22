import { createInterface } from "node:readline";
import { Client } from "../../../../server/test/helpers.ts";
import { mobileApiPrefix } from "../../../src/connection/client.ts";
import { startConnectionServers } from "../../connection/real-server.mjs";
import { longDocument } from "../../../src/document/input/longDocument.ts";

/**
 * The server for the Document editor's simulator check (`scripts/ios-document-editor-check.mjs`): a throwaway Nibloft
 * on loopback with the browser consent page, signed in as its admin. It prints one JSON line (issuer, CA path, the
 * pages it made), then answers one JSON command per stdin line with one JSON line on stdout.
 */

const fixture = await startConnectionServers({ browserConsent: true });
const instance = fixture.instances[0];
const admin = new Client(instance.app);
admin.cookie = instance.cookie;

const ok = (response) => {
  if (response.statusCode !== 200) throw new Error(`${response.statusCode} ${response.body}`);
  return response.json();
};
// While set, the server refuses the iPad's Document updates as malformed, as it does `invalid_input`: the sender's
// "rejected" block, with its banner and actions.
let rejectUpdates = false;
const emit = instance.app.server.emit.bind(instance.app.server);
instance.app.server.emit = (event, req, res, ...rest) => {
  if (event === "request" && rejectUpdates && req.method === "POST" && req.url.split("?")[0] === `${mobileApiPrefix}/documents/updates`) {
    req.resume();
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "invalid_input" }));
    return true;
  }
  return emit(event, req, res, ...rest);
};

const paragraph = (text) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : undefined });
const setContent = async (id, content) => ok(await admin.put(`/api/pages/${id}/content`, { content: { type: "doc", content } }));

/** Plain text of ProseMirror JSON, one line per text block, with the block types around each line. */
function lines(node, path = [], out = []) {
  const text = (node.content ?? [])
    .filter((child) => child.type === "text")
    .map((child) => child.text)
    .join("");
  if (text) out.push({ text, path: [...path, node.type].join(" > ") });
  for (const child of node.content ?? []) if (child.type !== "text") lines(child, [...path, node.type], out);
  return out;
}

try {
  const workspaceId = await admin.personalWorkspace();
  const { database } = ok(await admin.post("/api/databases", { workspaceId, parentId: null, title: "Field notes" }));
  const { property } = ok(await admin.post(`/api/databases/${database.id}/properties`, { name: "Place", type: "text" }));
  const { row } = ok(await admin.post(`/api/databases/${database.id}/rows`, { title: "Heron count", values: { [property.id]: "Willow bend" } }));
  await setContent(row.id, [paragraph("Twelve herons by the reed bed."), paragraph("Count again at dusk.")]);
  // A favourite, so that the catalog lists the row and the editor opens it as a full page.
  ok(await admin.put(`/api/favorites/${row.id}`, {}));

  const editorPage = await admin.createPage(workspaceId, "Editor check");
  // Lists to type into: Enter at the end of an item makes the next one. The bulleted list comes last, so that a tap
  // below the text puts the caret at its end.
  await setContent(editorPage, [
    paragraph("Body token EditorCheckBody01."),
    { type: "databaseBlock", attrs: { pageId: database.id } },
    { type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [paragraph("First to-do")] }] },
    { type: "bulletList", content: [{ type: "listItem", content: [paragraph("First bullet")] }] },
  ]);
  const offlinePage = await admin.createPage(workspaceId, "Offline check");
  await setContent(offlinePage, [paragraph("Typed while the server is unreachable:"), paragraph("")]);
  const longPage = await admin.createPage(workspaceId, "Gauge readings");
  await setContent(longPage, longDocument(5_000));

  console.log(
    JSON.stringify({
      issuer: instance.issuer,
      caPath: fixture.caPath,
      pages: { editor: editorPage, offline: offlinePage, long: longPage, database: database.id, row: row.id },
    }),
  );

  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const command = JSON.parse(line);
    if (command.op === "quit") break;
    let reply = {};
    try {
      if (command.op === "text") {
        const { markdown, content } = ok(await admin.get(`/api/pages/${command.id}/content`));
        reply = { markdown, lines: lines(content) };
      } else if (command.op === "append") {
        ok(await admin.post(`/api/pages/${command.id}/content`, { content: { type: "doc", content: [paragraph(command.text)] } }));
      } else if (command.op === "lock") {
        ok(await admin.patch(`/api/pages/${command.id}`, { locked: command.locked }));
      } else if (command.op === "trash") {
        ok(await admin.delete(`/api/pages/${command.id}`));
      } else if (command.op === "purge") {
        ok(await admin.delete(`/api/pages/${command.id}/permanent`));
      } else if (command.op === "content") {
        await setContent(command.id, command.content);
      } else if (command.op === "reject") {
        rejectUpdates = command.value;
      } else if (command.op === "offline") {
        instance.setOffline(command.value);
      } else throw new Error(`Unknown command ${command.op}`);
    } catch (error) {
      reply = { error: error instanceof Error ? error.message : String(error) };
    }
    console.log(JSON.stringify(reply));
  }
  input.close();
} finally {
  await fixture.close();
}
