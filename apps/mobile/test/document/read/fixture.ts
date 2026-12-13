import * as Y from "yjs";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import type { ProseMirrorNode } from "../../../src/reuse/discovery";
import everyBlock from "./every-block.json";

export const ids = {
  page: "0b7c1f7e-3f43-4a2b-9a51-0f1e2d3c4b5a",
  database: "6a1d0c39-9f0e-4c0a-8a5e-2c7b3d1e0f9a",
  attachment: "att-lake",
};

/** The fixture's JSON with real IDs in place of its placeholders. */
export function everyBlockJson(replace = ids): ProseMirrorNode {
  return JSON.parse(
    JSON.stringify(everyBlock)
      .replaceAll("PAGE_LINK_ID", replace.page)
      .replaceAll("DATABASE_ID", replace.database)
      .replaceAll("ATTACHMENT_ID", replace.attachment),
  ) as ProseMirrorNode;
}

/**
 * Writes TipTap JSON into a Y.Doc the way y-tiptap stores it: one XmlElement per node with its non-null attributes,
 * and the adjacent text of a block in one XmlText whose formatting keys are the mark names.
 */
function write(parent: Y.XmlElement | Y.XmlFragment, nodes: readonly ProseMirrorNode[]) {
  let text: Y.XmlText | undefined;
  for (const node of nodes) {
    if (node.type === "text") {
      if (!text) parent.insert(parent.length, [(text = new Y.XmlText())]);
      const marks = Object.fromEntries((node.marks ?? []).map((mark) => [mark.type, mark.attrs ?? {}]));
      text.insert(text.length, node.text ?? "", marks);
      continue;
    }
    text = undefined;
    const element = new Y.XmlElement(node.type);
    parent.insert(parent.length, [element]);
    for (const [key, value] of Object.entries(node.attrs ?? {})) if (value !== null && value !== undefined) element.setAttribute(key, value as string);
    if (node.content?.length) write(element, node.content);
  }
}

export function documentBytes(json: ProseMirrorNode = everyBlockJson()): Uint8Array {
  const doc = new Y.Doc();
  try {
    // Text formatting must be applied on integrated types, so build inside the document.
    doc.transact(() => write(doc.getXmlFragment(DOCUMENT_FIELD), json.content ?? []));
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** A long page: the fixture repeated, for scrolling and load-time checks. */
export function longDocumentJson(copies: number, replace = ids): ProseMirrorNode {
  const one = everyBlockJson(replace).content ?? [];
  return { type: "doc", content: Array.from({ length: copies }, () => one).flat() };
}
