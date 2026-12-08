import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, PenLine, SquareDashed, StickyNote, X } from "lucide-react";
import { ANNOTATION_COLORS, t, type AnnotationColor, type FileAnnotation, type TextAnchor } from "@nibloft/shared";
import { ColorDot, colorLabel } from "../components/AnnotationColors";
import { Avatar } from "../components/Avatar";
import { useAnnotationReferences } from "../lib/reader";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { useReader } from "./context";
import { computeLayout, visibleRange, type PageSize } from "./layout";
import { resolveDest } from "./PdfPage";
import { formatWhen, useAvatar } from "./AnnotationPopover";

export type PanelTab = "annotations" | "pages" | "outline";

/**
 * The reader's side panel (closed until asked for): the annotations, page by page; small pictures of the pages; the
 * PDF's own outline. Beside the pages on a wide screen, over them on a narrow one.
 */
export function SidePanel({
  tab,
  onTab,
  onClose,
  overlay,
  annotations,
  sizes,
  currentPage,
  onOpenAnnotation,
  onPage,
}: {
  tab: PanelTab;
  onTab: (tab: PanelTab) => void;
  onClose: () => void;
  overlay: boolean;
  annotations: FileAnnotation[];
  sizes: PageSize[];
  currentPage: number;
  onOpenAnnotation: (a: FileAnnotation) => void;
  onPage: (page: number, offset?: number) => void;
}) {
  const tabs: { id: PanelTab; label: string }[] = [
    { id: "annotations", label: t("reader.annotations") },
    { id: "pages", label: t("reader.pages") },
    { id: "outline", label: t("reader.outline") },
  ];
  return (
    <aside
      className={`nt-slide flex w-[300px] max-w-[85%] shrink-0 flex-col border-l border-neutral-200 bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-950 ${
        overlay ? "absolute inset-y-0 right-0 z-30 shadow-xl" : ""
      }`}
      style={{ ["--nt-slide" as string]: "12px" }}
      aria-label={t("reader.panel")}
      data-reader-panel
      onKeyDown={(e) => {
        if (e.key === "Escape" && overlay) {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-neutral-200 px-2 dark:border-neutral-800">
        <div className="flex flex-1 rounded-lg bg-neutral-200/60 p-0.5 dark:bg-neutral-800/80" role="tablist">
          {tabs.map((x) => (
            <button
              key={x.id}
              type="button"
              role="tab"
              aria-selected={tab === x.id}
              onClick={() => onTab(x.id)}
              className={`flex-1 rounded-md px-2 py-1 text-xs font-medium outline-none transition focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
                tab === x.id
                  ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-900 dark:text-neutral-100"
                  : "text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
              }`}
              data-panel-tab={x.id}
            >
              {x.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-1 text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
          title={t("common.close")}
          aria-label={t("common.close")}
        >
          <X size={15} />
        </button>
      </div>
      <div className="min-h-0 flex-1">
        {tab === "annotations" && <AnnotationList annotations={annotations} onOpen={onOpenAnnotation} />}
        {tab === "pages" && <Thumbnails sizes={sizes} annotations={annotations} currentPage={currentPage} onPage={onPage} />}
        {tab === "outline" && <Outline onPage={onPage} />}
      </div>
    </aside>
  );
}

const kindIcon = (a: FileAnnotation) =>
  a.kind === "note" ? <StickyNote size={12} /> : a.kind === "ink" ? <PenLine size={12} /> : a.kind === "region" ? <SquareDashed size={12} /> : null;

function AnnotationList({ annotations, onOpen }: { annotations: FileAnnotation[]; onOpen: (a: FileAnnotation) => void }) {
  const r = useReader();
  const [color, setColor] = useState<AnnotationColor | null>(null);
  const [mine, setMine] = useState(false);
  const references = useAnnotationReferences(r.attachmentId).data?.references;
  const quotedIn = useMemo(() => new Map((references ?? []).map((x) => [x.annotationId, x.pages])), [references]);
  const used = useMemo(() => ANNOTATION_COLORS.filter((c) => annotations.some((a) => a.color === c)), [annotations]);
  const list = annotations
    .filter((a) => (!color || a.color === color) && (!mine || a.createdBy === r.me.id))
    .sort((a, b) => a.page - b.page || firstTop(a) - firstTop(b) || a.createdAt.localeCompare(b.createdAt));
  const groups = new Map<number, FileAnnotation[]>();
  for (const a of list) groups.set(a.page, [...(groups.get(a.page) ?? []), a]);

  const chip = (on: boolean) =>
    `rounded-md px-2 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${on ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-800 dark:text-neutral-100" : "text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"}`;

  return (
    <div className="h-full overflow-y-auto" data-annotation-list>
      {annotations.length > 0 && (
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-1 border-b border-neutral-200/70 bg-neutral-50/95 px-3 py-2 backdrop-blur dark:border-neutral-800 dark:bg-neutral-950/95">
          <button type="button" className={chip(!mine)} onClick={() => setMine(false)} aria-pressed={!mine}>
            {t("reader.everyone")}
          </button>
          <button type="button" className={chip(mine)} onClick={() => setMine(true)} aria-pressed={mine} data-filter-mine>
            {t("reader.mine")}
          </button>
          {used.length > 1 && (
            <span className="ml-auto flex items-center gap-0.5" role="group" aria-label={t("reader.filterColor")}>
              {used.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor((x) => (x === c ? null : c))}
                  aria-pressed={color === c}
                  title={colorLabel(c, r.settings)}
                  aria-label={colorLabel(c, r.settings)}
                  className={`rounded-full p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${color === c ? "ring-2 ring-neutral-400 dark:ring-neutral-500" : color ? "opacity-40" : ""}`}
                >
                  <ColorDot color={c} size={12} />
                </button>
              ))}
            </span>
          )}
        </div>
      )}
      {!list.length && (
        <p className="px-4 py-8 text-center text-sm leading-relaxed text-neutral-500">{annotations.length ? t("reader.noneFiltered") : t("reader.noneYet")}</p>
      )}
      {[...groups.entries()].map(([page, items]) => (
        <section key={page} className="px-2 pt-3">
          <h3 className="px-2 pb-1 text-[11px] font-medium tracking-wide text-neutral-400 uppercase">{t("reader.pageN", { page: page + 1 })}</h3>
          <ul className="space-y-0.5">
            {items.map((a) => (
              <AnnotationItem key={a.id} a={a} onOpen={onOpen} quotedIn={quotedIn.get(a.id) ?? []} />
            ))}
          </ul>
        </section>
      ))}
      <div className="h-4" />
    </div>
  );
}

/** How far down its page an annotation starts, to list it in reading order. */
function firstTop(a: FileAnnotation) {
  const p = a.anchor.pages[0] as { rects?: number[][]; point?: number[] } | undefined;
  return p?.rects?.[0]?.[1] ?? p?.point?.[1] ?? 0;
}

const AnnotationItem = memo(function AnnotationItem({
  a,
  onOpen,
  quotedIn,
}: {
  a: FileAnnotation;
  onOpen: (a: FileAnnotation) => void;
  quotedIn: { id: string; title: string; icon: string | null }[];
}) {
  const r = useReader();
  const mine = a.createdBy === r.me.id;
  const avatar = useAvatar(mine ? null : a.createdBy);
  const quote = (a.anchor as TextAnchor).text?.quote;
  return (
    <li>
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpen(a)}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), onOpen(a))}
        className="group block w-full cursor-pointer rounded-lg px-2 py-2 text-left outline-none hover:bg-white focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-900"
        data-annotation-item={a.id}
      >
        <div className="flex items-center gap-1.5 text-xs text-neutral-500">
          <ColorDot color={a.color} size={10} />
          <span className="truncate">{colorLabel(a.color, r.settings)}</span>
          {kindIcon(a) && <span className="text-neutral-400">{kindIcon(a)}</span>}
          <span className="ml-auto flex shrink-0 items-center gap-1 text-neutral-400">
            {!mine && <Avatar name={a.createdByName} url={avatar} size={16} />}
            <span title={a.createdByName}>{formatWhen(a.createdAt)}</span>
          </span>
        </div>
        {quote && (
          <p
            className="mt-1 line-clamp-3 border-l-2 pl-2 text-[13px] leading-snug text-neutral-700 dark:text-neutral-300"
            style={{ borderColor: `var(--nt-mark-${a.color})` }}
          >
            {quote}
          </p>
        )}
        {a.comment && <p className="mt-1 line-clamp-4 text-[13px] leading-snug whitespace-pre-wrap text-neutral-900 dark:text-neutral-100">{a.comment}</p>}
        {!quote && !a.comment && <p className="mt-1 text-[13px] text-neutral-400">{t(`reader.kind.${a.kind}`)}</p>}
        {quotedIn.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px] text-neutral-500">
            <span>{t("reader.quotedInLabel")}</span>
            {quotedIn.map((p) => (
              <Link
                key={p.id}
                to={`/page/${p.id}`}
                onClick={(e) => e.stopPropagation()}
                className="flex max-w-40 items-center gap-1 truncate rounded bg-neutral-200/60 px-1.5 py-0.5 text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700"
              >
                <PageGlyph icon={p.icon} kind="page" generic={false} /> <span className="truncate">{pageTitle(p.title)}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
    </li>
  );
});

/** Pictures of the server's for the pages, unless it can't draw them: then drawn here. */
const serverThumbs = new Map<string, boolean>();
const THUMB_WIDTH = 132;

function Thumbnails({
  sizes,
  annotations,
  currentPage,
  onPage,
}: {
  sizes: PageSize[];
  annotations: FileAnnotation[];
  currentPage: number;
  onPage: (page: number) => void;
}) {
  const r = useReader();
  const box = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 600 });
  // The usual page is THUMB_WIDTH wide (a page turned sideways is wider).
  const usual = [...sizes.slice(0, 60).map((s) => s.width)].sort((a, b) => a - b)[Math.min(sizes.length, 60) >> 1] ?? 1;
  const layout = useMemo(() => computeLayout(sizes, THUMB_WIDTH / usual, 30, 14), [sizes, usual]);
  const marked = useMemo(() => {
    const map = new Map<number, AnnotationColor[]>();
    for (const a of annotations) for (const p of new Set(a.anchor.pages.map((x) => x.page))) map.set(p, [...new Set([...(map.get(p) ?? []), a.color])]);
    return map;
  }, [annotations]);
  // Opens at the page being read.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.scrollTop = Math.max(0, (layout.tops[currentPage] ?? 0) - el.clientHeight / 3);
    setScroll({ top: el.scrollTop, height: el.clientHeight });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Then follows it, when the page being read leaves the list's view.
  useEffect(() => {
    const el = box.current;
    const top = layout.tops[currentPage];
    if (!el || top === undefined) return;
    const bottom = top + layout.heights[currentPage]!;
    if (top < el.scrollTop || bottom > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, top - el.clientHeight / 3);
  }, [currentPage, layout]);
  const [first, last] = visibleRange(layout, scroll.top, scroll.top + scroll.height, 2);
  const [server, setServer] = useState(serverThumbs.get(r.attachmentId) ?? true);
  return (
    <div
      ref={box}
      className="h-full overflow-y-auto"
      onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}
      data-thumbnails
    >
      <div className="relative" style={{ height: layout.total }}>
        {Array.from({ length: Math.max(0, last - first + 1) }, (_, k) => {
          const i = first + k;
          const colors = marked.get(i);
          return (
            <button
              key={i}
              type="button"
              onClick={() => onPage(i)}
              className="group absolute left-1/2 -translate-x-1/2 outline-none"
              style={{ top: layout.tops[i], width: layout.widths[i] }}
              aria-label={t("reader.pageN", { page: i + 1 })}
              aria-current={i === currentPage ? "page" : undefined}
              data-thumbnail={i}
            >
              <span
                className={`relative block overflow-hidden rounded bg-white shadow-sm ring-1 transition group-focus-visible:ring-2 ${
                  i === currentPage ? "ring-2 ring-blue-500" : "ring-neutral-200 group-hover:ring-neutral-400 dark:ring-neutral-800"
                }`}
                style={{ height: layout.heights[i] }}
              >
                {server ? (
                  <img
                    src={`/api/attachments/${r.attachmentId}/thumbnail?page=${i}&width=${THUMB_WIDTH * 2}`}
                    alt=""
                    loading="lazy"
                    className="nt-reader-thumb h-full w-full object-cover"
                    onError={() => {
                      serverThumbs.set(r.attachmentId, false);
                      setServer(false);
                    }}
                  />
                ) : (
                  <ThumbCanvas index={i} width={layout.widths[i]!} />
                )}
                {colors && (
                  <span
                    className="absolute top-1 right-1 flex gap-0.5 rounded-full bg-white/90 p-0.5 shadow-sm dark:bg-neutral-900/90"
                    title={t("reader.hasAnnotations")}
                  >
                    {colors.slice(0, 3).map((c) => (
                      <ColorDot key={c} color={c} size={7} />
                    ))}
                  </span>
                )}
              </span>
              <span
                className={`mt-1 block text-center text-[11px] tabular-nums ${i === currentPage ? "font-medium text-blue-600 dark:text-blue-400" : "text-neutral-500"}`}
              >
                {i + 1}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** A page's picture drawn by PDF.js, small. */
function ThumbCanvas({ index, width }: { index: number; width: number }) {
  // Not the whole context: it changes at every click, and the thumbnail would be drawn again each time.
  const { queue, getPage } = useReader();
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    let task: { cancel: () => void } | null = null;
    const stop = queue.schedule({
      page: index,
      cancel: () => task?.cancel(),
      run: async () => {
        const page = await getPage(index);
        const canvas = ref.current;
        if (cancelled || !canvas) return;
        const vp1 = page.getViewport({ scale: 1 });
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const vp = page.getViewport({ scale: (width / vp1.width) * ratio });
        canvas.width = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        const render = page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport: vp });
        task = render;
        await render.promise;
      },
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [index, width, queue, getPage]);
  return <canvas ref={ref} className="nt-reader-thumb h-full w-full" />;
}

interface OutlineNode {
  title: string;
  dest: unknown;
  url?: string | null;
  items: OutlineNode[];
}

function Outline({ onPage }: { onPage: (page: number, offset?: number) => void }) {
  const r = useReader();
  const [outline, setOutline] = useState<OutlineNode[] | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    void r.doc
      .getOutline()
      .then((o) => alive && setOutline((o as OutlineNode[] | null) ?? null))
      .catch(() => alive && setOutline(null));
    return () => {
      alive = false;
    };
  }, [r.doc]);
  if (outline === undefined) return null;
  if (!outline?.length) return <p className="px-4 py-8 text-center text-sm text-neutral-500">{t("reader.noOutline")}</p>;
  const go = (n: OutlineNode) => {
    if (n.url) return void window.open(n.url, "_blank", "noopener");
    void resolveDest(r.doc, n.dest).then((to) => to && onPage(to.page, to.offset));
  };
  return (
    <div className="h-full overflow-y-auto px-2 py-2" data-outline>
      <OutlineList nodes={outline} go={go} depth={0} />
    </div>
  );
}

function OutlineList({ nodes, go, depth }: { nodes: OutlineNode[]; go: (n: OutlineNode) => void; depth: number }) {
  return (
    <ul>
      {nodes.map((n, i) => (
        <OutlineItem key={i} node={n} go={go} depth={depth} />
      ))}
    </ul>
  );
}

function OutlineItem({ node, go, depth }: { node: OutlineNode; go: (n: OutlineNode) => void; depth: number }) {
  const [open, setOpen] = useState(depth < 1);
  return (
    <li>
      <div className="flex items-center" style={{ paddingLeft: depth * 12 }}>
        {node.items.length > 0 ? (
          <button
            type="button"
            onClick={() => setOpen(!open)}
            className="rounded p-0.5 text-neutral-400 hover:bg-neutral-200/70 dark:hover:bg-neutral-800"
            aria-label={open ? t("reader.collapse") : t("reader.expand")}
            aria-expanded={open}
          >
            <ChevronRight size={13} className={`transition ${open ? "rotate-90" : ""}`} />
          </button>
        ) : (
          <span className="w-[17px]" />
        )}
        <button
          type="button"
          onClick={() => go(node)}
          className="min-w-0 flex-1 truncate rounded px-1.5 py-1 text-left text-[13px] text-neutral-700 hover:bg-white dark:text-neutral-300 dark:hover:bg-neutral-900"
          title={node.title}
        >
          {node.title}
        </button>
      </div>
      {open && node.items.length > 0 && <OutlineList nodes={node.items} go={go} depth={depth + 1} />}
    </li>
  );
}
