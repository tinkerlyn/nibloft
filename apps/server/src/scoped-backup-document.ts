import { calendarSources, fileQuoteAttrs, type ProseMirrorNode } from "@nibloft/shared";
import { ScopedBackupError, type ScopedBackupLimitation } from "./scoped-backup-source.js";

const structuralNodes = new Set([
  "doc",
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "blockquote",
  "callout",
  "details",
  "detailsSummary",
  "detailsContent",
  "tabsBlock",
  "tabsPanel",
  "columns",
  "column",
  "codeBlock",
  "mathBlock",
  "mathInline",
  "horizontalRule",
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
  "hardBreak",
  "dateMention",
  "drawing",
  "text",
]);
const portableMarks = new Set(["bold", "italic", "strike", "underline", "highlight", "code"]);
const attachmentPath = /^\/api\/attachments\/([0-9a-f-]{36})$/;

interface DocumentScope {
  pageTitle(id: string): string | undefined;
  syncedBlock(id: string): ProseMirrorNode | undefined;
  attachment(id: string): string | undefined;
  limit(code: ScopedBackupLimitation): void;
}

/** Copy only explicitly supported Document nodes. Structured references never discover more pages or files. */
export function scopedDocument(body: ProseMirrorNode, scope: DocumentScope): ProseMirrorNode {
  const { limit } = scope;
  let visited = 0;
  function visit(node: ProseMirrorNode, depth: number, sources: ReadonlySet<string>): ProseMirrorNode[] {
    if (++visited > 100_000 || depth > 100 || !node || typeof node.type !== "string") throw new ScopedBackupError("unsupported_content");
    const attrs = node.attrs;
    switch (node.type) {
      case "syncedBlock": {
        const id = typeof attrs?.sourceId === "string" ? attrs.sourceId : "";
        const block = scope.syncedBlock(id);
        if (!block || sources.has(id)) {
          limit("out_of_archive_reference");
          return [];
        }
        limit("flattened_synced_block");
        return visit(block, depth + 1, new Set([...sources, id]))[0]?.content ?? [];
      }
      case "pageMention":
      case "pageLink":
      case "databaseBlock": {
        const id = typeof attrs?.pageId === "string" ? attrs.pageId : "";
        const title = scope.pageTitle(id);
        if (title === undefined) {
          limit("out_of_archive_reference");
          return [];
        }
        if (node.type !== "pageLink") limit("document_formatting");
        return [{ type: node.type, attrs: { pageId: id, title } }];
      }
      case "calendarBlock": {
        const sources = calendarSources(attrs?.sources);
        const visible = sources.filter(({ databaseId }) => scope.pageTitle(databaseId) !== undefined);
        if (visible.length !== sources.length) limit("out_of_archive_reference");
        limit("document_formatting");
        return visible.map(({ databaseId }) => ({ type: "databaseBlock", attrs: { pageId: databaseId } }));
      }
      case "fileQuote": {
        const quote = fileQuoteAttrs(attrs);
        if (!quote || !scope.attachment(quote.attachmentId)) {
          limit("out_of_archive_reference");
          return [];
        }
        limit("flattened_file_quote");
        return [{ type: node.type, attrs: { ...quote } }];
      }
      case "image":
      case "video":
      case "fileAttachment": {
        const target = node.type === "fileAttachment" ? attrs?.url : attrs?.src;
        const id = typeof target === "string" ? attachmentPath.exec(target)?.[1] : undefined;
        const filename = id ? scope.attachment(id) : undefined;
        if (!filename) {
          limit(id ? "out_of_archive_reference" : "external_target");
          return [];
        }
        const url = `/api/attachments/${id}`;
        return [
          {
            type: node.type,
            attrs: {
              url,
              src: url,
              name: filename,
              alt: typeof attrs?.alt === "string" ? attrs.alt : "",
              caption: typeof attrs?.caption === "string" ? attrs.caption : "",
            },
          },
        ];
      }
      case "linkChip":
      case "linkCards":
        limit("external_target");
        return [];
    }
    if (!structuralNodes.has(node.type)) {
      limit("unsupported_document_node");
      return [];
    }
    const pageLink = node.marks?.find(({ type }) => type === "link")?.attrs?.href;
    if (node.type === "text" && typeof pageLink === "string") {
      const target = /^\/page\/([0-9a-f-]{36})$/.exec(pageLink)?.[1];
      if (target && scope.pageTitle(target) !== undefined) {
        return [{ type: "pageLink", attrs: { pageId: target, title: node.text } }];
      }
    }
    const marks = node.marks?.flatMap((mark) => {
      if (portableMarks.has(mark.type)) return [{ type: mark.type }];
      if (mark.type === "link") {
        const target = typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
        const id = attachmentPath.exec(target)?.[1];
        if (id && scope.attachment(id)) limit("document_formatting");
        else if (target.startsWith("/") && !target.startsWith("//")) limit("out_of_archive_reference");
        else limit("external_target");
      } else limit("document_formatting");
      return [];
    });
    return [{ type: node.type, attrs, text: node.text, marks, content: node.content?.flatMap((child) => visit(child, depth + 1, sources)) }];
  }
  if (body.type !== "doc") throw new ScopedBackupError("unsupported_content");
  return visit(body, 0, new Set())[0]!;
}
