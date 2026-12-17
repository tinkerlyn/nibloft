import { diffArrays, diffChars } from "diff";
import { Doc, XmlElement, XmlText } from "yjs";

export function draftParagraphs(doc: Doc) {
  const blocks = doc.getXmlFragment("default").toArray();
  return blocks.every((node): node is XmlElement => node instanceof XmlElement && node.nodeName === "paragraph" &&
    !Object.keys(node.getAttributes()).length && node.length <= 1 &&
    node.toArray().every((child) => child instanceof XmlText && !Object.keys(child.getAttributes()).length &&
      child.toDelta().every((part: { insert: unknown; attributes?: unknown }) => typeof part.insert === "string" && !part.attributes)))
    ? blocks : undefined;
}

const lineOf = (paragraph: XmlElement) => paragraph.get(0)?.toString() ?? "";
export const draftText = (paragraphs: XmlElement[]) => paragraphs.map(lineOf).join("\n");

function editParagraph(block: XmlElement, line: string) {
  let text = block.get(0) as XmlText | undefined;
  if (!text && line) {
    text = new XmlText();
    block.push([text]);
  }
  if (!text) return;
  let offset = 0;
  for (const change of diffChars(text.toString(), line)) {
    if (change.removed) text.delete(offset, change.value.length);
    else {
      if (change.added) text.insert(offset, change.value);
      offset += change.value.length;
    }
  }
}

export function editDraft(doc: Doc, paragraphs: XmlElement[], value: string) {
  const fragment = doc.getXmlFragment("default");
  const script = diffArrays(paragraphs.map(lineOf), value.split("\n"));
  doc.transact(() => {
    let index = 0;
    for (let i = 0; i < script.length; i++) {
      const change = script[i]!;
      if (!change.added && !change.removed) {
        index += change.value.length;
        continue;
      }
      const removed = change.removed ? change.value.length : 0;
      const replacement = change.removed ? script[i + 1] : change;
      const lines = replacement?.added ? replacement.value : [];
      if (change.removed && replacement?.added) i++;
      const reused = Math.min(removed, lines.length);
      for (const line of lines.slice(0, reused)) editParagraph(fragment.get(index++) as XmlElement, line);
      if (removed > reused) fragment.delete(index, removed - reused);
      for (const line of lines.slice(reused)) {
        const block = new XmlElement("paragraph");
        fragment.insert(index++, [block]);
        editParagraph(block, line);
      }
    }
  });
}
