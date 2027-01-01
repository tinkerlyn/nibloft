// What an iPad says was written on a new row (`newRows`). Anything left out here would give way to the template of its database.
import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { Doc, encodeStateAsUpdate, encodeStateVector, XmlElement, XmlText } from "yjs";
import { appendDocumentUpdate } from "../../src/storage/base/documents";
import { writtenOnRow } from "../../src/sync/newRows";
import { newPage } from "../document/new-page/fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

let p: Awaited<ReturnType<typeof newPage>>;
beforeEach(async () => {
  p = await newPage();
});
const written = async () => (await p.d.replica.readSnapshot((tx) => writtenOnRow(tx, p.id)))?.written;
/** An edit of the row waits to be sent. */
const edit = (type: string, payload: object) =>
  p.d.replica.write((tx) =>
    tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET command = ?", [JSON.stringify({ type, payload: { id: p.id, ...payload } })]),
  );
const store = (bytes: Uint8Array) => p.d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: p.id, operationId: randomUUID(), bytes, origin: "local" }));
function block(doc: Doc, name: string, text: string) {
  const element = new XmlElement(name);
  if (text) element.insert(0, [new XmlText(text)]);
  doc.getXmlFragment("default").push([element]);
}

it("names nothing on a row that was only made", async () => {
  expect(await written()).toEqual([]);
});

it("names a title, as its own command or as the cell it also is, and cells that were emptied", async () => {
  await edit("page.rename", { title: "" });
  expect(await written()).toEqual(["title"]);
  await edit("row.setCells", { values: { name: "", kind: null } });
  expect(await written()).toEqual(["p:name", "p:kind"]);
});

it("names no more fields than the server takes, and then leaves the row without a template", async () => {
  const cells = (count: number) => ({ values: Object.fromEntries(Array.from({ length: count }, (_, index) => ["c" + index, "x"])) });
  await edit("row.setCells", cells(1000));
  expect(await written()).toHaveLength(1000);
  await edit("row.setCells", cells(1001));
  expect(await written()).toBeUndefined();
});

it("names text that was typed, and none for empty lines", async () => {
  const base = await p.type(["\n"]);
  expect(await written()).toEqual([]);
  await p.type(["\nMine"], base);
  expect(await written()).toEqual(["text"]);
});

it("names text that is only there to be copied", async () => {
  const keep = (text: string) =>
    p.d.replica.write((tx) => tx.run({ table: "document_drafts", key: p.id }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = ?", [text, p.id]));
  await p.type(["x", ""]);
  await keep("\n");
  expect(await written()).toEqual([]);
  await keep("Typed");
  expect(await written()).toEqual(["text"]);
});

it("names a page with something else than plain lines, also when that has no text", async () => {
  const doc = new Doc();
  block(doc, "horizontalRule", "");
  await store(encodeStateAsUpdate(doc));
  expect(await written()).toEqual(["text"]);
});

it.each([
  [
    "lacks an earlier change",
    () => {
      const doc = new Doc();
      block(doc, "paragraph", "");
      const before = encodeStateVector(doc);
      block(doc, "paragraph", "");
      return encodeStateAsUpdate(doc, before);
    },
  ],
  ["can't be read", () => Uint8Array.from([255, 255, 255])],
])("names a page whose stored text %s", async (_name, bytes) => {
  await store(bytes());
  expect(await written()).toEqual(["text"]);
});
