import type Database from "better-sqlite3";
import type { ProseMirrorNode } from "@nibloft/shared";
import * as Y from "yjs";

/** Pages as versions up to 0.4 stored them: with the titles of the pages they link to in the text. */

export const text = (value: string): ProseMirrorNode => ({ type: "text", text: value });
export const line = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "paragraph", content });
export const body = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content });
/** A link with a title, as the editor and the server wrote it. Without an id it is broken: its page is gone or was never found. */
export const titled = (pageId: string | null, title: string, type = "pageLink"): ProseMirrorNode => ({ type, attrs: { pageId, title } });

/** The editing document of a text, written without the server's own writer, which leaves titles out. */
export function editingState(content: ProseMirrorNode): Buffer {
  const doc = new Y.Doc();
  const write = (parent: Y.XmlFragment | Y.XmlElement, nodes: ProseMirrorNode[]) =>
    parent.insert(
      0,
      nodes.map((node) => {
        if (node.type === "text") return new Y.XmlText(node.text);
        const element = new Y.XmlElement(node.type);
        for (const [name, value] of Object.entries(node.attrs ?? {})) if (value !== null) element.setAttribute(name, value as string);
        if (node.content) write(element, node.content);
        return element;
      }),
    );
  write(doc.getXmlFragment("default"), content.content ?? []);
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();
  return state;
}

/** Stores a text as an older version left it, and nothing else of the page. */
export function storeText(db: Database.Database, pageId: string, content: ProseMirrorNode, searched = "") {
  db.prepare("UPDATE pages SET content_json = ?, content_state = ?, content_text = ? WHERE id = ?").run(
    JSON.stringify(content),
    editingState(content),
    searched,
    pageId,
  );
}

/** Where in a database some words are: every value of every table, as its bytes. */
export function placesOf(db: Database.Database, words: string): string[] {
  const wanted = Buffer.from(words);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").pluck().all() as string[];
  return tables.flatMap((table) => {
    const found = new Set<string>();
    for (const row of db.prepare<[], Record<string, unknown>>(`SELECT * FROM "${table}"`).iterate()) {
      for (const [column, value] of Object.entries(row)) {
        if (value !== null && Buffer.from(Buffer.isBuffer(value) ? value : String(value)).includes(wanted)) found.add(`${table}.${column}`);
      }
    }
    return [...found];
  });
}
