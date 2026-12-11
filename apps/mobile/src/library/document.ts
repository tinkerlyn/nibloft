import { documentLinkedIds, type ProseMirrorNode } from "../reuse/discovery";
import * as Y from "yjs";
import { DOCUMENT_FIELD } from "../reuse/document";

function project(node: Y.XmlElement | Y.XmlText | Y.XmlFragment): ProseMirrorNode[] {
  if (node instanceof Y.XmlText) {
    return (node.toDelta() as { insert: unknown; attributes?: Record<string, Record<string, unknown> | null> }[]).flatMap(({ insert, attributes }) =>
      typeof insert === "string" && insert
        ? [
            {
              type: "text",
              text: insert,
              marks: Object.entries(attributes ?? {}).map(([name, attrs]) => ({ type: name.split("--")[0]!, attrs: attrs ?? undefined })),
            },
          ]
        : [],
    );
  }
  const content = node.toArray().flatMap((child) => project(child as Y.XmlElement | Y.XmlText));
  return node instanceof Y.XmlElement ? [{ type: node.nodeName, attrs: node.getAttributes(), content }] : content;
}

export function projectDocumentReferences(doc: Y.Doc) {
  return { type: "doc", content: project(doc.getXmlFragment(DOCUMENT_FIELD)) };
}

export function readReferenceDocument(bytes: Uint8Array): ProseMirrorNode | undefined {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
    return projectDocumentReferences(doc);
  } catch {
    return undefined;
  } finally {
    doc.destroy();
  }
}

export function documentTargets(doc: Y.Doc) {
  return [...documentLinkedIds(projectDocumentReferences(doc))];
}
