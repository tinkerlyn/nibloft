import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { useEditorState, type Editor } from "@tiptap/react";
import { getMarkRange } from "@tiptap/core";
import { NodeSelection } from "@tiptap/pm/state";
import { autoUpdate, computePosition, flip, offset, shift } from "@floating-ui/dom";
import {
  Check,
  CirclePlay,
  Copy,
  Globe,
  ImagePlus,
  LayoutGrid,
  Link2,
  Loader2,
  Pencil,
  RectangleHorizontal,
  SmilePlus,
  Unlink,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { displayHref, normalizeHref, safeHref, t, type LinkPreview, type LinkStyle, type PageSummary } from "@nibloft/shared";
import { api } from "../lib/api";
import { PageGlyph } from "../lib/icons";
import { pageIdOf } from "../lib/panes";
import { keys } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { hasTypedBody } from "../page-types/type";
import { copyText } from "../lib/browser";
import { Button, CancelButton, Modal } from "../components/ui";
import { IconPanel, remember } from "../components/IconPicker";
import { pickFiles } from "./upload";
import { UploadRecoveryActions, useUploadRecovery, useUploadState } from "./UploadRecovery";
import { LinkIcon } from "./LinkIcon";
import { blockWorkspace, type PluginNodeOptions } from "../plugins/PluginBlockView";
import { findEmbed } from "../plugins/embeds";
import { capturePluginAccess, useAppPluginsVersion } from "../plugins/registry";
import {
  applyLink,
  chipPositions,
  linkPasteKey,
  openHref,
  readTarget,
  replaceLinkWithBlock,
  targetAtSelection,
  type LinkDraft,
  type LinkEditorStorage,
  type LinkTarget,
} from "./links";

// ---------------------------------------------------------------------------------------------------------------------
// Previews of links, read by the server (GET /api/link-preview).

const previews = new Map<string, Promise<LinkPreview | null>>();

export function fetchPreview(href: string): Promise<LinkPreview | null> {
  if (!/^https?:\/\//i.test(href)) return Promise.resolve(null);
  let found = previews.get(href);
  if (!found) {
    found = api<{ preview: LinkPreview }>(`/link-preview?url=${encodeURIComponent(href)}`)
      .then((r) => r.preview)
      .catch(() => {
        previews.delete(href);
        return null;
      });
    previews.set(href, found);
  }
  return found;
}

/** What the link lacks, taken from its page: the title (when its text is only its address), description, image, icon. */
export function fillFromPreview(d: LinkDraft, p: LinkPreview | null, force = false): LinkDraft {
  if (!p) return d;
  const text = d.text.trim();
  const onlyAddress = !text || text === d.href || normalizeHref(text) === d.href || text === displayHref(d.href);
  return {
    ...d,
    text: force || onlyAddress ? p.title : d.text,
    description: force || !d.description ? p.description : d.description,
    image: force || !d.image ? p.image : d.image,
    // A text link gets an icon only when asked; chips and cards show the site's.
    icon: force ? (p.icon ?? d.icon) : (d.icon ?? (d.style === "link" ? null : p.icon)),
  };
}

const storage = (editor: Editor) => (editor.storage as unknown as { linkEditor?: LinkEditorStorage }).linkEditor;

/** Opens the link's dialog: for the link at the selection, or `target`. */
export function openLinkEditor(editor: Editor, target?: LinkTarget) {
  storage(editor)?.open?.(target ?? targetAtSelection(editor.state));
}

/** Shows a link in another style; chips and cards fill in their title, image… from the linked page. */
async function convertLink(editor: Editor, target: LinkTarget, style: LinkStyle) {
  const draft = { ...readTarget(editor.state, target), style };
  if (!draft.href) return;
  const filled = style === "link" ? draft : fillFromPreview(draft, await fetchPreview(draft.href));
  // The page may have changed while the preview was read: only the same link is changed.
  if (editor.isDestroyed || readTarget(editor.state, target).href !== draft.href) return;
  applyLink(editor.view, target, filled);
  editor.commands.focus();
}

/** The link drawn by an element of the page (a text link or a chip). */
function targetOf(editor: Editor, el: HTMLElement): LinkTarget | null {
  const chip = chipPositions.get(el)?.();
  if (chip !== undefined) return { kind: "chip", pos: chip };
  if (!editor.view.dom.contains(el)) return null;
  const type = editor.schema.marks.link!;
  try {
    const pos = editor.view.posAtDOM(el, 0);
    const range =
      getMarkRange(editor.state.doc.resolve(pos), type) ?? getMarkRange(editor.state.doc.resolve(Math.min(pos + 1, editor.state.doc.content.size)), type);
    return range ? { kind: "mark", ...range } : null;
  } catch {
    return null;
  }
}

/** The page's element that draws a link. */
function elementOf(editor: Editor, target: LinkTarget): HTMLElement | null {
  if (target.kind === "chip") return (editor.view.nodeDOM(target.pos) as HTMLElement | null) ?? null;
  if (target.kind !== "mark") return null;
  try {
    const { node } = editor.view.domAtPos(target.from + 1);
    const el = node instanceof HTMLElement ? node : node.parentElement;
    return el?.closest<HTMLElement>("a") ?? el;
  } catch {
    return null;
  }
}

/** Links that the toolbar is for: text links and chips, not page links, files or blocks with their own links. */
function linkElement(view: HTMLElement, target: EventTarget | null): HTMLElement | null {
  const el = (target as HTMLElement | null)?.closest?.<HTMLElement>("a[data-link-chip], a[href]");
  // Not the links of an editor inside this one (a synced block), which has its own toolbar.
  if (!el || el.closest(".ProseMirror") !== view) return null;
  if (el.matches("[data-link-chip]")) return el;
  if (el.matches(".page-link, [data-file]") || el.closest('[contenteditable="false"]')) return null;
  return el;
}

/** Everything about links in the editable page: their toolbar, the menu after pasting one, and their dialog. */
export function LinkEditorHost({ editor, pageId }: { editor: Editor; pageId: string }) {
  const [target, setTarget] = useState<LinkTarget | null>(null);
  useEffect(() => {
    const s = storage(editor);
    if (!s) return;
    s.open = (next) => setTarget(next);
    return () => {
      s.open = null;
    };
  }, [editor]);
  return (
    <>
      <LinkToolbar editor={editor} hidden={!!target} />
      <LinkPasteMenu editor={editor} />
      {target && <LinkDialog key={JSON.stringify(target)} editor={editor} pageId={pageId} target={target} onClose={() => setTarget(null)} />}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Floating bits next to a link.

/** A panel floating under an element of the page, following it as the page scrolls. */
function Floating({ anchor, children, onEnter, onLeave }: { anchor: HTMLElement; children: ReactNode; onEnter?: () => void; onLeave?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    return autoUpdate(anchor, el, () => {
      void computePosition(anchor, el, { strategy: "fixed", placement: "bottom-start", middleware: [offset(6), flip(), shift({ padding: 8 })] }).then(
        ({ x, y }) => {
          Object.assign(el.style, { left: `${x}px`, top: `${y}px` });
        },
      );
    });
  }, [anchor]);
  return createPortal(
    <div
      ref={ref}
      data-link-toolbar
      style={{ left: -9999, top: -9999 }}
      // Clicking it keeps the cursor in the page.
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      className="nt-pop-up fixed z-40 flex max-w-[calc(100vw-16px)] items-center gap-0.5 rounded-lg border border-neutral-200 bg-white p-1 text-sm shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
    >
      {children}
    </div>,
    document.body,
  );
}

const toolButton = (active = false) =>
  `flex items-center gap-1 rounded px-1.5 py-1 ${active ? "bg-neutral-200 dark:bg-neutral-700" : "text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"}`;
const Divider = () => <span className="mx-0.5 h-5 w-px shrink-0 bg-neutral-200 dark:bg-neutral-700" />;

const STYLES: { style: LinkStyle; icon: ReactNode; label: () => string }[] = [
  { style: "link", icon: <Link2 size={15} />, label: () => t("link.style.link") },
  { style: "chip", icon: <RectangleHorizontal size={15} />, label: () => t("link.style.chip") },
  { style: "card", icon: <LayoutGrid size={15} />, label: () => t("link.style.card") },
];

/** Buttons to show a link as text, a chip or a card. */
function StyleButtons({ current, onPick, labels }: { current: LinkStyle; onPick: (style: LinkStyle) => Promise<void>; labels?: boolean }) {
  const [busy, setBusy] = useState<LinkStyle | null>(null);
  return (
    <>
      {STYLES.map((s) => (
        <button
          key={s.style}
          type="button"
          className={toolButton(current === s.style)}
          title={t("link.showAs", { style: s.label() })}
          aria-label={t("link.showAs", { style: s.label() })}
          aria-pressed={current === s.style}
          disabled={!!busy}
          onClick={async () => {
            if (s.style === current) return;
            setBusy(s.style);
            try {
              await onPick(s.style);
            } finally {
              setBusy(null);
            }
          }}
        >
          {busy === s.style ? <Loader2 size={15} className="animate-spin" /> : s.icon}
          {labels && <span>{s.label()}</span>}
        </button>
      ))}
    </>
  );
}

/** The link the cursor is in (or the chip that is selected), while the page has the focus. */
export function caretTarget(editor: Editor): LinkTarget | null {
  const { selection } = editor.state;
  // A new editor renders before it is on the page (a reader who becomes an editor): it has no view to ask then.
  if (editor.isDestroyed || !editor.view.hasFocus()) return null;
  if (selection instanceof NodeSelection) return selection.node.type.name === "linkChip" ? { kind: "chip", pos: selection.from } : null;
  if (!selection.empty) return null;
  const range = getMarkRange(selection.$from, editor.schema.marks.link!);
  return range ? { kind: "mark", ...range } : null;
}

/** Metadata already in the tree or an open page makes a local link's hover useful without recording a visit. */
function cachedTypedPage(qc: QueryClient, href: string | undefined) {
  if (!href) return;
  let url: URL;
  try {
    url = new URL(href, window.location.origin);
  } catch {
    return;
  }
  const id = url.origin === window.location.origin ? pageIdOf(url.pathname) : null;
  if (!id) return;
  const page =
    qc.getQueryData<PageSummary>(keys.page(id)) ??
    qc.getQueryData<PageSummary[]>(keys.shared)?.find((item) => item.id === id) ??
    qc
      .getQueriesData<PageSummary[]>({ queryKey: ["pages"] })
      .flatMap(([, list]) => list ?? [])
      .find((item) => item.id === id);
  return page && hasTypedBody(page) ? page : undefined;
}

/**
 * Over a link (or with the cursor in it): its address, to open it, and buttons to edit it, copy it, take it out or show
 * it as a chip or a card.
 */
function LinkToolbar({ editor, hidden }: { editor: Editor; hidden: boolean }) {
  const qc = useQueryClient();
  const [hovered, setHovered] = useState<HTMLElement | null>(null);
  const [copied, setCopied] = useState(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const caret = useEditorState({ editor, selector: ({ editor: e }) => (e.isEditable ? caretTarget(e) : null) });
  const pasting = useEditorState({ editor, selector: ({ editor: e }) => !!linkPasteKey.getState(e.state) });

  useEffect(() => {
    // Made again as this was first shown: the next one is on its way.
    if (editor.isDestroyed) return;
    const dom = editor.view.dom;
    const onOver = (e: MouseEvent) => {
      const el = linkElement(dom, e.target);
      if (!el) return;
      window.clearTimeout(hideTimer.current);
      // Shown after a moment, not while the pointer only passes over the link.
      hideTimer.current = window.setTimeout(() => setHovered(el), hovered ? 0 : 350);
    };
    const onOut = (e: MouseEvent) => {
      if (!linkElement(dom, e.target)) return;
      window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setHovered(null), 300);
    };
    dom.addEventListener("mouseover", onOver);
    dom.addEventListener("mouseout", onOut);
    return () => {
      dom.removeEventListener("mouseover", onOver);
      dom.removeEventListener("mouseout", onOut);
      window.clearTimeout(hideTimer.current);
    };
  }, [editor, hovered]);

  // The link hovered, else the one the cursor is in.
  const target = useMemo(() => {
    if (hovered?.isConnected) {
      const found = targetOf(editor, hovered);
      if (found) return { target: found, el: hovered };
    }
    if (caret) {
      const el = elementOf(editor, caret);
      if (el) return { target: caret, el };
    }
    return null;
    // The page's state: the link may have moved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, hovered, caret, editor.state.doc]);

  useEffect(() => setCopied(false), [target?.el]);

  if (hidden || pasting || !target || !editor.isEditable) return null;
  const draft = readTarget(editor.state, target.target);
  const href = safeHref(draft.href);
  const linkedPage = cachedTypedPage(qc, href);
  const done = () => setHovered(null);
  return (
    <Floating
      anchor={target.el}
      onEnter={() => window.clearTimeout(hideTimer.current)}
      onLeave={() => {
        window.clearTimeout(hideTimer.current);
        hideTimer.current = window.setTimeout(() => setHovered(null), 300);
      }}
    >
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        title={t("link.open")}
        onClick={(e) => {
          e.preventDefault();
          if (href) openHref(href, null, true);
        }}
        className="flex min-w-0 max-w-64 items-center gap-1.5 rounded px-1.5 py-1 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        {linkedPage ? (
          <span className="shrink-0">
            <PageGlyph icon={linkedPage.icon} kind={linkedPage.kind} pageType={linkedPage.pageType} />
          </span>
        ) : (
          <Globe size={14} className="shrink-0" />
        )}
        <span className="truncate">{linkedPage ? pageTitle(linkedPage.title) : draft.href ? displayHref(draft.href) : t("link.noAddress")}</span>
      </a>
      <Divider />
      <StyleButtons
        current={draft.style}
        onPick={async (style) => {
          await convertLink(editor, target.target, style);
          done();
        }}
      />
      <Divider />
      <button
        type="button"
        className={toolButton()}
        title={t("link.edit")}
        aria-label={t("link.edit")}
        onClick={() => {
          done();
          openLinkEditor(editor, target.target);
        }}
      >
        <Pencil size={15} />
      </button>
      <button
        type="button"
        className={toolButton()}
        title={copied ? t("common.copied") : t("link.copy")}
        aria-label={t("link.copy")}
        onClick={async () => setCopied(await copyText(draft.href))}
      >
        {copied ? <Check size={15} /> : <Copy size={15} />}
      </button>
      <button
        type="button"
        className={toolButton()}
        title={t("link.remove")}
        aria-label={t("link.remove")}
        onClick={() => {
          done();
          applyLink(editor.view, target.target, null);
        }}
      >
        <Unlink size={15} />
      </button>
    </Floating>
  );
}

/** Shows a pasted link in a block of the Embeds plugin: offered when a provider allowed in the page's space knows the address. */
function EmbedButton({ editor, target, href }: { editor: Editor; target: { from: number; to: number }; href: string }) {
  useAppPluginsVersion();
  const options = editor.extensionManager.extensions.find((e) => e.name === "plugin_embed__embed")?.options as PluginNodeOptions | undefined;
  if (!options) return null;
  const { pageId, pluginCanWrite } = options;
  const workspace = blockWorkspace(options);
  const allowed = capturePluginAccess("embed", workspace, pageId ?? undefined);
  const embed = allowed() ? findEmbed(href, { workspaceId: workspace, pageId: pageId ?? undefined }) : null;
  if (!embed) return null;
  return (
    <button
      type="button"
      className={toolButton()}
      title={embed.name}
      onClick={() => {
        if (!editor.isEditable || !allowed() || pluginCanWrite?.() === false) return;
        const data = JSON.stringify({ url: href, kind: "frame", provider: embed.name });
        replaceLinkWithBlock(editor.view, target, editor.schema.nodes.plugin_embed__embed!.create({ data }));
        editor.commands.focus();
      }}
    >
      {embed.icon ?? <CirclePlay size={15} />} {t("video.embed")}
    </button>
  );
}

/** Right after pasting a web address: show it as a link (as it is), a chip, a card or an embed. */
function LinkPasteMenu({ editor }: { editor: Editor }) {
  const pasted = useEditorState({ editor, selector: ({ editor: e }) => linkPasteKey.getState(e.state) ?? null });
  if (!pasted) return null;
  const target: LinkTarget = { kind: "mark", from: pasted.from, to: pasted.to };
  const el = elementOf(editor, target);
  if (!el) return null;
  return (
    <Floating anchor={el}>
      <span className="px-1.5 text-xs text-neutral-500">{t("link.pasteAs")}</span>
      <StyleButtons current="link" labels onPick={(style) => convertLink(editor, target, style)} />
      <EmbedButton editor={editor} target={pasted} href={pasted.href} />
      <button
        type="button"
        className={toolButton()}
        title={t("common.close")}
        aria-label={t("common.close")}
        onClick={() => editor.view.dispatch(editor.state.tr.setMeta(linkPasteKey, null))}
      >
        <X size={14} />
      </button>
    </Floating>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// The dialog.

function StylePicker({ value, onChange }: { value: LinkStyle; onChange: (style: LinkStyle) => void }) {
  return (
    <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label={t("link.style")}>
      {STYLES.map((s) => (
        <button
          key={s.style}
          type="button"
          role="radio"
          aria-checked={value === s.style}
          onClick={() => onChange(s.style)}
          className={`flex flex-col items-start gap-1 rounded-lg border p-2 text-left transition ${
            value === s.style
              ? "border-neutral-900 bg-neutral-50 dark:border-neutral-200 dark:bg-neutral-800"
              : "border-neutral-200 hover:border-neutral-400 dark:border-neutral-700 dark:hover:border-neutral-500"
          }`}
        >
          <span className="flex items-center gap-1.5 text-sm font-medium">
            {s.icon} {s.label()}
          </span>
          <span className="text-xs text-neutral-500">{t(`link.styleHelp.${s.style}`)}</span>
        </button>
      ))}
    </div>
  );
}

const input =
  "w-full rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-neutral-500 focus:ring-2 focus:ring-neutral-200 dark:border-neutral-700 dark:bg-neutral-800 dark:focus:ring-neutral-700";
const label = "mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300";
const small =
  "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-neutral-600 hover:bg-neutral-100 disabled:opacity-50 dark:text-neutral-300 dark:hover:bg-neutral-800";

/** Edits a link: its address, its text, its icon, its style; a card's description and image. */
function LinkDialog({ editor, pageId, target, onClose }: { editor: Editor; pageId: string; target: LinkTarget; onClose: () => void }) {
  const initial = useMemo(() => readTarget(editor.state, target), [editor, target]);
  const [draft, setDraft] = useState<LinkDraft>(initial);
  const [href, setHref] = useState(initial.href);
  const [preview, setPreview] = useState<LinkPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [openedDoc] = useState(() => editor.state.doc);
  const targetCurrent = useEditorState({ editor, selector: ({ editor }) => editor.isEditable && editor.state.doc === openedDoc });
  const card = draft.style === "card";
  const recovery = useUploadRecovery(pageId, targetCurrent && card, editor);
  const { busy: uploading, count: refused, locked, checking } = useUploadState(recovery);
  const [brokenImage, setBrokenImage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [iconAnchor, setIconAnchor] = useState<HTMLElement | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const existing = !!initial.href && target.kind !== "insert";
  const set = (part: Partial<LinkDraft>) => setDraft((d) => ({ ...d, ...part }));

  /** Reads the linked page; `force` takes all it has, else only what the link lacks. */
  async function load(force: boolean, style = draft.style) {
    const url = normalizeHref(href);
    if (!url) {
      if (force) setError(t("link.invalid"));
      return;
    }
    setLoading(true);
    const p = await fetchPreview(url);
    setLoading(false);
    setPreview(p);
    if (p)
      setDraft((d) => {
        const filled = fillFromPreview({ ...d, style, href: url }, p, force);
        // A preview request can finish after the user picks a new image.
        return d.image === draft.image ? filled : { ...filled, image: d.image };
      });
    else if (force) setError(t("link.previewFailed"));
  }

  function save(e: FormEvent) {
    e.preventDefault();
    if (uploading || !targetCurrent || editor.isDestroyed || editor.state.doc !== openedDoc) return;
    const url = normalizeHref(href);
    if (!url) return setError(t("link.invalid"));
    applyLink(editor.view, target, { ...draft, href: url });
    closeRef.current?.();
    editor.commands.focus();
  }

  function upload() {
    setError(null);
    void recovery?.start(() => pickFiles("image/png,image/jpeg,image/gif,image/webp,image/avif,.webp", false), {
      kind: "card-image",
      valid: () => !editor.isDestroyed && editor.isEditable && editor.state.doc === openedDoc,
      apply: ([file]) => {
        if (file) set({ image: file.url });
      },
    });
  }

  return (
    <Modal title={existing ? t("link.edit") : t("link.add")} onClose={onClose} closeRef={closeRef} wide>
      <form onSubmit={save} className="space-y-4" data-link-dialog>
        <label className="block">
          <span className={label}>{t("link.url")}</span>
          <input
            className={input}
            value={href}
            onChange={(e) => {
              setHref(e.target.value);
              setError(null);
            }}
            // Once the address is in, what the link lacks comes from its page.
            onBlur={() => (draft.style !== "link" || !draft.text.trim()) && void load(false)}
            placeholder={t("link.urlPlaceholder")}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
          />
        </label>

        <div>
          <span className={label}>{t("link.style")}</span>
          <StylePicker
            value={draft.style}
            onChange={(style) => {
              set({ style });
              if (style !== "link" && (!draft.icon || !draft.text.trim() || (style === "card" && !draft.image && !draft.description))) void load(false, style);
            }}
          />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className={label.replace("mb-1 ", "")}>{card ? t("link.title") : t("link.text")}</span>
            <button type="button" className={small} onClick={() => void load(true)} disabled={loading || uploading || !href.trim()} title={t("link.fillHelp")}>
              {loading ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />} {t("link.fill")}
            </button>
          </div>
          <input
            className={input}
            value={draft.text}
            onChange={(e) => set({ text: e.target.value })}
            placeholder={href ? displayHref(normalizeHref(href) ?? href) : t("link.textPlaceholder")}
            aria-label={card ? t("link.title") : t("link.text")}
          />
        </div>

        {card && (
          <label className="block">
            <span className={label}>{t("link.description")}</span>
            <textarea
              className={`${input} resize-y`}
              rows={2}
              value={draft.description}
              onChange={(e) => set({ description: e.target.value })}
              placeholder={t("link.descriptionPlaceholder")}
            />
          </label>
        )}

        <div>
          <span className={label}>{t("link.icon")}</span>
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={(e) => setIconAnchor(iconAnchor ? null : e.currentTarget)}
              className="flex h-9 min-w-9 items-center justify-center gap-1.5 rounded-md border border-neutral-300 px-2 text-sm hover:bg-neutral-50 dark:border-neutral-700 dark:hover:bg-neutral-800"
              aria-label={t("link.chooseIcon")}
              title={t("link.chooseIcon")}
            >
              {draft.icon ? <LinkIcon icon={draft.icon} className="h-5 w-5 text-lg leading-none" /> : <SmilePlus size={16} className="text-neutral-400" />}
              {!draft.icon && <span className="text-neutral-500">{t("link.chooseIcon")}</span>}
            </button>
            <button
              type="button"
              className={small}
              disabled={loading || !href.trim()}
              onClick={async () => {
                const url = normalizeHref(href);
                const p = preview?.url === url ? preview : url ? await fetchPreview(url) : null;
                if (p?.icon) set({ icon: p.icon });
                else setError(t("link.previewFailed"));
              }}
            >
              <Globe size={13} /> {t("link.siteIcon")}
            </button>
            {draft.icon && (
              <button type="button" className={small} onClick={() => set({ icon: null })}>
                <X size={13} /> {t("link.noIcon")}
              </button>
            )}
          </div>
          {iconAnchor && (
            <IconPanel
              anchor={iconAnchor}
              hasIcon={!!draft.icon}
              onClose={() => setIconAnchor(null)}
              onPick={(icon) => {
                if (icon) remember(icon);
                set({ icon });
                setIconAnchor(null);
              }}
            />
          )}
        </div>

        {card && (
          <div>
            <span className={label}>{t("link.image")}</span>
            <div className="flex flex-wrap items-start gap-3">
              {draft.image && draft.image !== brokenImage ? (
                <img
                  key={draft.image}
                  src={draft.image}
                  alt=""
                  referrerPolicy="no-referrer"
                  onError={() => setBrokenImage(draft.image)}
                  className="aspect-[1.91/1] w-40 rounded-md border border-neutral-200 object-cover dark:border-neutral-700"
                />
              ) : (
                <span className="flex aspect-[1.91/1] w-40 items-center justify-center rounded-md border border-dashed border-neutral-300 text-neutral-400 dark:border-neutral-700">
                  <ImagePlus size={20} />
                </span>
              )}
              <div className="flex flex-col items-start gap-1">
                <button type="button" className={small} onClick={upload} disabled={!recovery || uploading || !!refused || locked || checking}>
                  {uploading ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />} {t("link.imageUpload")}
                </button>
                <button
                  type="button"
                  className={small}
                  disabled={loading || uploading || !href.trim()}
                  onClick={async () => {
                    recovery?.reset();
                    const url = normalizeHref(href);
                    const p = preview?.url === url ? preview : url ? await fetchPreview(url) : null;
                    if (p?.image) setDraft((d) => (d.image === draft.image ? { ...d, image: p.image } : d));
                    else setError(t("link.noPageImage"));
                  }}
                >
                  <Globe size={13} /> {t("link.imageFromPage")}
                </button>
                {draft.image && (
                  <button
                    type="button"
                    className={small}
                    onClick={() => {
                      recovery?.reset();
                      set({ image: null });
                    }}
                    disabled={uploading}
                  >
                    <X size={13} /> {t("link.imageRemove")}
                  </button>
                )}
              </div>
            </div>
            <UploadRecoveryActions recovery={recovery} />
          </div>
        )}

        {(!targetCurrent || error) && <p className="text-sm text-red-600">{targetCurrent ? error : t("mobileSidebar.syncConflicted")}</p>}

        <div className="flex items-center justify-between gap-2 pt-1">
          {existing ? (
            <Button
              type="button"
              variant="danger"
              disabled={!targetCurrent}
              onClick={() => {
                applyLink(editor.view, target, null);
                closeRef.current?.();
                editor.commands.focus();
              }}
            >
              <Unlink size={15} /> {target.kind === "card" ? t("link.removeCard") : t("link.remove")}
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <CancelButton onClose={onClose} />
            <Button type="submit" disabled={!targetCurrent || uploading || !href.trim()}>
              {t("common.save")}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
