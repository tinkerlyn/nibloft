import type { ProseMirrorNode } from "./collab.js";
import {
  calendarSources,
  drawingStrokes,
  drawingToSvg,
  fileQuoteAttrs,
  linkCards,
  pageReferenceId,
  safeHref,
  t as translate,
  type PageTitleLookup,
} from "@nibloft/shared";

/** How links of an exported page point to the other files of the export. */
export interface MarkdownLinks {
  /** Relative path of an attached file, or null to keep the original address. */
  file: (attachmentId: string) => string | null;
  /** Relative path of another exported page (or database), or null when it isn't in the export. */
  page: (pageId: string) => string | null;
  /** The full address of a page that isn't in the export, where a link to it is to stay one. Else its title alone is left. */
  address?: (pageId: string) => string | null;
  /** The title of a page for whoever reads the text. A link to a page without one leaves a space. */
  pageTitle?: PageTitleLookup;
  /** Where a link in the text leads instead, or null to keep its address. */
  href?: (address: string) => string | null;
}

const ATTACHMENT = /^\/api\/attachments\/([0-9a-f-]{36})/;

function escapeText(s: string): string {
  return s.replace(/([\\`*_[\]<>])/g, "\\$1");
}

/** Link destinations with spaces or parentheses are wrapped in <…> (CommonMark). */
function dest(url: string): string {
  return /[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, encodeURIComponent)}>` : url;
}

function fileUrl(url: unknown, links: MarkdownLinks): string {
  const u = String(url ?? "");
  const m = ATTACHMENT.exec(u);
  return (m && links.file(m[1]!)) ?? u;
}

function inline(nodes: ProseMirrorNode[] | undefined, links: MarkdownLinks): string {
  return (nodes ?? [])
    .map((n) => {
      if (n.type === "hardBreak") return "  \n";
      if (n.type === "pageLink" || n.type === "pageMention") {
        const id = pageReferenceId(n);
        // A broken link has its label only.
        const known = id === undefined ? String(n.attrs?.title ?? "") : links.pageTitle?.(id);
        if (known === undefined) return " ";
        const title = known || translate("common.untitled");
        const target = id === undefined ? null : (links.page(id) ?? links.address?.(id) ?? null);
        return target ? `[${escapeText(title)}](${dest(target)})` : escapeText(title);
      }
      if (n.type === "linkChip") {
        const title = escapeText(String(n.attrs?.title || n.attrs?.href || ""));
        const href = safeHref(n.attrs?.href);
        return href ? `[${title}](${dest(href)})` : title;
      }
      if (n.type === "dateMention") return escapeText(String(n.attrs?.date ?? "").replace("T", " "));
      if (n.type === "userMention") return escapeText(`@${String(n.attrs?.name ?? "")}`);
      if (n.type === "mathInline")
        return n.attrs?.latex
          ? `$${String(n.attrs.latex)
              .replace(/(?<!\s)\s*\n\s*/g, " ")
              .trim()}$`
          : "";
      if (n.type === "image") return `![${escapeText(String(n.attrs?.alt ?? ""))}](${dest(fileUrl(n.attrs?.src, links))})`;
      if (n.type !== "text") return inline(n.content, links);
      const marks = n.marks ?? [];
      const has = (t: string) => marks.find((m) => m.type === t);
      let t = n.text ?? "";
      if (has("code")) t = t.includes("`") ? `\`\` ${t} \`\`` : `\`${t}\``;
      // Two "$" in a text would read back as an equation: they are escaped.
      else t = t.split("$").length > 2 ? escapeText(t).replaceAll("$", "\\$$") : escapeText(t);
      // Keep spaces outside the markers: "** gras**" is not bold in Markdown.
      const wrap = (open: string, close = open) => {
        const inner = t.trim();
        if (inner) t = t.replace(inner, () => `${open}${inner}${close}`);
      };
      if (has("bold")) wrap("**");
      if (has("italic")) wrap("_");
      if (has("strike")) wrap("~~");
      if (has("underline")) wrap("<u>", "</u>");
      if (has("highlight")) wrap("==");
      const address = safeHref(has("link")?.attrs?.href);
      const href = address && (links.href?.(address) ?? address);
      if (href) t = `[${t}](${dest(href)})`;
      return t;
    })
    .join("");
}

const indent = (text: string, prefix: string) =>
  text
    .split("\n")
    .map((line, i) => (i === 0 ? prefix + line : line ? " ".repeat(prefix.length) + line : line))
    .join("\n");

function cellText(cell: ProseMirrorNode, links: MarkdownLinks): string {
  return (cell.content ?? [])
    .map((b) => inline(b.content, links))
    .join("<br>")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
}

function tableSpan(value: unknown, limit: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, limit) : 1;
}

function tableMarkdown(rows: ProseMirrorNode[], links: MarkdownLinks): string {
  // Markdown has no spans. Put the text in the first slot and leave the other covered slots empty.
  const occupiedUntil: number[] = [];
  let width = 0;
  const grid = rows.map((row, rowIndex) => {
    const values: string[] = [];
    let column = 0;
    for (const cell of row.content ?? []) {
      while ((occupiedUntil[column] ?? 0) > rowIndex) column++;
      values[column] = cellText(cell, links);
      const end = column + tableSpan(cell.attrs?.colspan, 1000);
      const nextRow = rowIndex + tableSpan(cell.attrs?.rowspan, rows.length - rowIndex);
      for (; column < end; column++) occupiedUntil[column] = nextRow;
    }
    width = Math.max(width, column);
    return values;
  });
  if (!width) return "";
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
  return [line(grid[0]!), `|${" --- |".repeat(width)}`, ...grid.slice(1).map(line)].join("\n");
}

function block(n: ProseMirrorNode, links: MarkdownLinks): string {
  const children = (sep = "\n\n") =>
    (n.content ?? [])
      .map((c) => block(c, links))
      .filter((s) => s !== "")
      .join(sep);
  switch (n.type) {
    case "doc":
      return children();
    case "paragraph":
      return inline(n.content, links);
    case "heading":
      return `${"#".repeat(Math.min(6, Number(n.attrs?.level ?? 1)))} ${inline(n.content, links)}`;
    case "bulletList":
      return (n.content ?? []).map((li) => indent((li.content ?? []).map((c) => block(c, links)).join("\n"), "- ")).join("\n");
    case "orderedList": {
      const start = Number(n.attrs?.start ?? 1);
      return (n.content ?? []).map((li, i) => indent((li.content ?? []).map((c) => block(c, links)).join("\n"), `${start + i}. `)).join("\n");
    }
    case "taskList":
      return (n.content ?? [])
        .map((li) => indent((li.content ?? []).map((c) => block(c, links)).join("\n"), `- [${li.attrs?.checked ? "x" : " "}] `))
        .join("\n");
    case "blockquote":
      return children()
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    case "callout":
      return `${n.attrs?.emoji === "" ? "" : `${n.attrs?.emoji ?? "💡"} `}${children()}`
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    case "details": {
      // HTML <details>, which most Markdown readers show as a toggle.
      const [summary, body] = n.content ?? [];
      const inner = body ? block(body, links) : "";
      return `<details>\n<summary>${inline(summary?.content, links)}</summary>\n\n${inner}\n\n</details>`;
    }
    case "tabsBlock": {
      // Each tab as a titled section, one after the other: its title as a heading, then its blocks. The HTML comments
      // around them, which Markdown readers don't show, let the import (markdown-in.ts) read them back as tabs.
      const tabs = (n.content ?? []).map((panel, i) => {
        const title = typeof panel.attrs?.title === "string" ? panel.attrs.title.trim() : "";
        const body = (panel.content ?? [])
          .map((c) => block(c, links))
          .filter((s) => s !== "")
          .join("\n\n");
        const heading = `#### ${escapeText(title || translate("tabsBlock.untitled", { number: i + 1 }))}`;
        return `<!-- tab -->\n${heading}${body ? `\n\n${body}` : ""}`;
      });
      return `<!-- tabs -->\n\n${tabs.join("\n\n")}\n\n<!-- /tabs -->`;
    }
    case "codeBlock": {
      const code = (n.content ?? []).map((t) => t.text ?? "").join("");
      const fence = code.includes("```") ? "~~~~" : "```";
      return `${fence}${n.attrs?.language ?? ""}\n${code}\n${fence}`;
    }
    case "mathBlock":
      return n.attrs?.latex ? `$$\n${String(n.attrs.latex).trim()}\n$$` : "";
    case "horizontalRule":
      return "---";
    case "image": {
      // The caption, in italics under the image.
      const caption = typeof n.attrs?.caption === "string" ? n.attrs.caption.trim() : "";
      return caption ? `${inline([n], links)}\n*${escapeText(caption)}*` : inline([n], links);
    }
    case "table":
      return tableMarkdown(n.content ?? [], links);
    case "fileAttachment":
      return `[📎 ${escapeText(String(n.attrs?.name ?? "file"))}](${dest(fileUrl(n.attrs?.url, links))})`;
    case "fileQuote": {
      // A passage quoted from a file: a quote ending with its page, which links to the file.
      const q = fileQuoteAttrs(n.attrs);
      if (!q) return "";
      const label = translate("fileQuote.page", { page: q.page + 1 });
      const target = links.file(q.attachmentId) ?? `/api/attachments/${q.attachmentId}`;
      const lines = q.quote.split(/\r?\n/).map((l) => escapeText(l.trim()));
      lines[lines.length - 1] = `${lines[lines.length - 1]} ([${label}](${dest(target)}))`.trimStart();
      return lines.map((l) => (l ? `> ${l}` : ">")).join("\n");
    }
    case "pageLink":
    case "pageMention":
      return inline([n], links);
    case "databaseBlock": {
      const id = String(n.attrs?.pageId ?? "");
      const target = id ? links.page(id) : null;
      return target ? `[🗃 ${translate("common.database")}](${dest(target)})` : "";
    }
    case "tableOfContents":
      return "";
    case "linkCards":
      // A list of links, each with its description.
      return linkCards(n.attrs?.cards)
        .map((c) => {
          const title = escapeText(c.title || c.href);
          const href = safeHref(c.href);
          return `- ${href ? `[${title}](${dest(href)})` : title}${c.description ? ` — ${escapeText(c.description)}` : ""}`;
        })
        .join("\n");
    case "video": {
      const src = safeHref(n.attrs?.src);
      return src ? `[🎬 ${translate("video.title")}](${dest(fileUrl(src, links))})` : "";
    }
    case "drawing":
      // The drawing goes along as an image, inside the file.
      return drawingStrokes(n.attrs?.strokes).length
        ? `![${translate("drawing.title")}](data:image/svg+xml;base64,${Buffer.from(drawingToSvg(n.attrs?.strokes, n.attrs?.height)).toString("base64")})`
        : "";
    // Written out beforehand by inlineSyncedBlocks (synced-blocks.ts), when the reader may see it.
    case "syncedBlock":
      return "";
    case "calendarBlock":
      return calendarSources(n.attrs?.sources)
        .map((s) => links.page(s.databaseId))
        .filter((target): target is string => !!target)
        .map((target) => `[📅 ${translate("common.database")}](${dest(target)})`)
        .join("\n\n");
    default: {
      // Plugin blocks keep a link when their data has one (embeds…).
      if (n.type.startsWith("plugin_")) {
        try {
          const data = JSON.parse(String(n.attrs?.data ?? "{}")) as { url?: unknown; title?: unknown };
          const href = safeHref(data.url);
          if (href) return `[${escapeText(String(data.title || href))}](${dest(href)})`;
        } catch {
          // Unreadable data: nothing to export.
        }
        return "";
      }
      return n.content ? (n.content.some((c) => c.type === "text") ? inline(n.content, links) : children()) : "";
    }
  }
}

/** Markdown of a page body (ProseMirror JSON). */
export function toMarkdown(doc: ProseMirrorNode | null | undefined, links: MarkdownLinks): string {
  if (!doc) return "";
  return block(doc, links)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** YAML front matter: values are written as JSON, which YAML reads as-is. */
export function frontMatter(fields: Record<string, unknown>): string {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && !v.length))
    .map(([k, v]) => `${/^[\p{L}_][\p{L}\p{N}_-]*$/u.test(k) ? k : JSON.stringify(k)}: ${JSON.stringify(v)}`);
  return `---\n${lines.join("\n")}\n---\n`;
}
