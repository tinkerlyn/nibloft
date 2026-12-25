import { useEffect, useRef, useState } from "react";
import { Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { Link } from "react-router-dom";
import { Columns2, Download, FileText } from "lucide-react";
import { fileQuoteAttrs, t, type AnnotationColor } from "@nibloft/shared";
import { ApiError } from "../lib/api";
import { attachmentIdOf, isPdfFile, readerPath, useFileInfo } from "../lib/reader";
import { hasSplitRoom, openBeside, usePane } from "../lib/panes";
import { formatSize } from "./nodes";

/**
 * A passage quoted from a file (the PDF reader's "Quote"): the quote with a bar of its annotation's colour, and its
 * page, which opens the file there. docs/READER.md, "Quotes in pages".
 */
export const FileQuote = Node.create<{ live: boolean }>({
  name: "fileQuote",
  group: "block",
  atom: true,
  draggable: true,
  addOptions() {
    return { live: true };
  },
  addAttributes() {
    const data = (name: string, parse: (v: string | null) => unknown = (v) => v) => ({
      default: null as unknown,
      parseHTML: (el: HTMLElement) => parse(el.getAttribute(`data-${name}`)),
      renderHTML: () => ({}),
    });
    return {
      attachmentId: data("attachment"),
      annotationId: data("annotation"),
      page: { ...data("page", (v) => Number(v) || 0), default: 0 },
      quote: { default: "", parseHTML: (el: HTMLElement) => el.querySelector("p")?.textContent ?? "", renderHTML: () => ({}) },
      color: { ...data("color"), default: "yellow" },
    };
  },
  parseHTML() {
    return [{ tag: "blockquote[data-file-quote]" }];
  },
  renderHTML({ node }) {
    const q = fileQuoteAttrs(node.attrs);
    const page = t("fileQuote.page", { page: (q?.page ?? 0) + 1 });
    return [
      "blockquote",
      {
        "data-file-quote": "",
        "data-attachment": q?.attachmentId ?? "",
        "data-annotation": q?.annotationId ?? "",
        "data-page": String(q?.page ?? 0),
        "data-color": q?.color ?? "yellow",
        class: "file-quote",
        style: `--quote-color: var(--nt-mark-${q?.color ?? "yellow"})`,
      },
      ["p", {}, q?.quote ?? ""],
      ["span", { class: "file-quote-page" }, page],
    ];
  },
  renderText({ node }) {
    return String(node.attrs.quote ?? "");
  },
  addNodeView() {
    return this.options.live ? ReactNodeViewRenderer(FileQuoteView) : null;
  },
});

function FileQuoteView({ node, selected }: NodeViewProps) {
  const q = fileQuoteAttrs(node.attrs);
  const pane = usePane();
  const [hover, setHover] = useState(false);
  // The file's name, once wanted (on hover): one request per file, shared with the other quotes of it.
  const info = useFileInfo(q?.attachmentId ?? "", hover);
  if (!q) return <NodeViewWrapper />;
  const path = readerPath(q.attachmentId, { annotationId: q.annotationId, page: q.page });
  const color: AnnotationColor = q.color;
  return (
    <NodeViewWrapper
      as="blockquote"
      className={`file-quote ${selected ? "is-selected" : ""}`}
      style={{ ["--quote-color" as string]: `var(--nt-mark-${color})` }}
      data-file-quote=""
      contentEditable={false}
    >
      <p>{q.quote}</p>
      <a
        href={path}
        className="file-quote-page"
        title={info.data?.file.filename ?? t("fileQuote.open")}
        onMouseEnter={() => setHover(true)}
        onFocus={() => setHover(true)}
        onClick={(e) => {
          // Ctrl/Cmd or a middle click: a new tab, as for any link of the app.
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
          e.preventDefault();
          openBeside(path, pane);
        }}
        data-file-quote-link
      >
        {t("fileQuote.page", { page: q.page + 1 })} <span aria-hidden>→</span>
      </a>
    </NodeViewWrapper>
  );
}

/** The live view of a file block: a card for a PDF of this server (it opens in the reader), the plain link otherwise. */
export function FileAttachmentView({ node, selected }: NodeViewProps) {
  const { url, name, size, mimeType } = node.attrs as { url: string | null; name: string; size: number; mimeType: string };
  const id = attachmentIdOf(url);
  if (!id || !isPdfFile({ mimeType, name })) {
    const href = typeof url === "string" && /^(\/api\/(attachments|public)\/|https?:\/\/)/i.test(url) ? `${url}?download` : undefined;
    return (
      <NodeViewWrapper>
        <a data-file="" className="file-attachment" href={href} target="_blank" rel="noopener" contentEditable={false} draggable data-drag-handle>
          📎 {name} · {formatSize(size)}
        </a>
      </NodeViewWrapper>
    );
  }
  return <PdfCard id={id} url={url!} name={name} size={size} selected={selected} />;
}

function PdfCard({ id, url, name, size, selected }: { id: string; url: string; name: string; size: number; selected: boolean }) {
  const pane = usePane();
  const box = useRef<HTMLDivElement>(null);
  // Nothing is asked of the server until the card comes near the screen.
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || near) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  const { data: info, error } = useFileInfo(id, near);
  const pages = info?.file.pageCount;
  const path = readerPath(id);
  const side = hasSplitRoom();
  if (error instanceof ApiError && [403, 404].includes(error.status) && error.code !== "offline_access_locked")
    return (
      <NodeViewWrapper data-file="" data-pdf-card="" data-file-missing="">
        <div
          contentEditable={false}
          className="rounded border border-dashed border-neutral-300 px-3 py-2 text-sm text-neutral-500 dark:border-neutral-700"
          draggable
          data-drag-handle
        >
          🔒 {t("reader.notFound")}
        </div>
      </NodeViewWrapper>
    );
  return (
    <NodeViewWrapper data-file="" data-pdf-card="">
      <div
        ref={box}
        contentEditable={false}
        className={`group/pdf relative flex w-full max-w-md items-stretch gap-3 rounded-xl border bg-white p-2 pr-3 transition hover:border-neutral-300 hover:shadow-sm dark:bg-neutral-900 dark:hover:border-neutral-600 ${
          selected ? "border-blue-400 ring-2 ring-blue-400/30" : "border-neutral-200 dark:border-neutral-800"
        }`}
        draggable
        data-drag-handle
      >
        <Link
          to={path}
          className="absolute inset-0 z-0 rounded-xl"
          aria-label={t("fileCard.open", { name })}
          onClick={(e) => {
            if (!e.altKey) return;
            e.preventDefault();
            openBeside(path, pane);
          }}
          draggable={false}
        />
        <Thumbnail id={id} url={url} near={near} />
        <div className="pointer-events-none relative z-[1] flex min-w-0 flex-1 flex-col justify-center py-1">
          <span className="truncate text-sm font-medium text-neutral-800 dark:text-neutral-100" title={name}>
            {name}
          </span>
          <span className="mt-0.5 text-xs text-neutral-500">
            PDF · {formatSize(size)}
            {pages ? ` · ${t("fileCard.pages", { count: pages })}` : ""}
          </span>
        </div>
        <div className="relative z-[1] flex shrink-0 items-center gap-0.5 opacity-100 transition sm:opacity-0 sm:group-hover/pdf:opacity-100 sm:group-focus-within/pdf:opacity-100">
          {side && (
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
              title={t("fileCard.openToSide")}
              aria-label={t("fileCard.openToSide")}
              onClick={() => openBeside(path, pane)}
              data-pdf-card-side
            >
              <Columns2 size={15} />
            </button>
          )}
          <a
            href={`${url}?download`}
            download={name}
            className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
            title={t("reader.download")}
            aria-label={t("reader.download")}
            draggable={false}
          >
            <Download size={15} />
          </a>
        </div>
      </div>
    </NodeViewWrapper>
  );
}

/** Servers that can't draw a page (no pdftoppm): the browser draws the first page itself, for the next cards too. */
let serverDraws = true;

function Thumbnail({ id, url, near }: { id: string; url: string; near: boolean }) {
  const [mode, setMode] = useState<"server" | "browser" | "none">(serverDraws ? "server" : "browser");
  const [drawn, setDrawn] = useState<string | null>(null);
  useEffect(() => {
    if (!near || mode !== "browser") return;
    let alive = true;
    let made: string | null = null;
    void import("../reader/pdf")
      .then(({ firstPageImage }) => firstPageImage(url, 80))
      .then((u) => {
        made = u;
        if (alive) setDrawn(u);
        else URL.revokeObjectURL(u);
      })
      .catch(() => alive && setMode("none"));
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url, near, mode]);
  const src = !near ? null : mode === "server" ? `/api/attachments/${id}/thumbnail?page=0&width=160` : mode === "browser" ? drawn : null;
  return (
    <span className="pointer-events-none relative z-[1] flex h-[72px] w-[54px] shrink-0 items-center justify-center overflow-hidden rounded-md border border-neutral-200 bg-neutral-50 text-neutral-400 dark:border-neutral-700 dark:bg-neutral-800">
      {src ? (
        <img
          src={src}
          alt=""
          className="h-full w-full bg-white object-cover object-top"
          onError={() => {
            if (mode === "server") serverDraws = false;
            setMode(mode === "server" ? "browser" : "none");
          }}
        />
      ) : (
        <FileText size={20} />
      )}
    </span>
  );
}
