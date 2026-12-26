import { Extension, getMarkRange, mergeAttributes, Node } from "@tiptap/core";
import Link from "@tiptap/extension-link";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { ReactNodeViewRenderer } from "@tiptap/react";
import {
  customIconId,
  customIconUrl,
  displayHref,
  isBareUrl,
  linkCards,
  linkHref,
  safeHref,
  t,
  videoSource,
  type LinkCard,
  type LinkStyle,
} from "@nibloft/shared";
import { preservePastedLink } from "./pageLinks";
import { LinkCardsView } from "./LinkCardsView";
import { brandingNow } from "../lib/branding";

/*
 * Links come in three styles (see LinkStyle): text with a link mark (which may start with an icon), a chip (an inline
 * box with an icon and a name) and cards (a grid of cards with an image, a title and a description). Each can be
 * turned into the others from the link's toolbar or its dialog (LinkEditor.tsx).
 */

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    linkCards: { insertLinkCards: (cards: LinkCard[]) => ReturnType };
  }
}

/** The link's icon as a DOM element: an emoji, an uploaded icon or the site's icon (a web address). Null for none. */
export function iconElement(icon: string | null | undefined, className: string): HTMLElement | null {
  if (!icon) return null;
  const custom = customIconId(icon);
  const src = custom ? customIconUrl(custom) : /^(https?:\/\/|\/)/.test(icon) ? icon : null;
  const el = document.createElement("span");
  el.className = className;
  el.contentEditable = "false";
  if (src) {
    const img = document.createElement("img");
    img.src = src;
    img.alt = "";
    img.draggable = false;
    img.referrerPolicy = "no-referrer";
    // A site without an icon shows nothing rather than a broken image.
    img.onerror = () => el.remove();
    el.append(img);
  } else el.textContent = icon;
  return el;
}

const linkIconsKey = new PluginKey<DecorationSet>("linkIcons");

/** An icon before each link that has one. */
function linkIconDecorations(doc: PMNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let previous: Mark | null = null;
    node.forEach((child, offset) => {
      const link = child.marks.find((m) => m.type.name === "link") ?? null;
      if (link?.attrs.icon && !(previous && previous.eq(link))) {
        const icon = String(link.attrs.icon);
        decorations.push(
          Decoration.widget(pos + 1 + offset, () => iconElement(icon, "link-icon") ?? document.createElement("span"), {
            side: 1,
            marks: [link],
            key: `link-icon-${icon}`,
          }),
        );
      }
      previous = link;
    });
    return false;
  });
  return DecorationSet.create(doc, decorations);
}

/** The text link: a link mark that may carry an icon, drawn before its text. */
export const NibloftLink = Link.extend({
  addOptions() {
    return { ...this.parent!(), isAllowedUri: (href) => !!linkHref(href) };
  },
  renderHTML(props) {
    return this.parent!({ ...props, HTMLAttributes: { ...props.HTMLAttributes, href: safeHref(props.HTMLAttributes.href) ?? "" } });
  },
  addAttributes() {
    return {
      ...this.parent?.(),
      icon: {
        default: null,
        parseHTML: (el: HTMLElement) => el.dataset.icon || null,
        renderHTML: (attrs: { icon?: string | null }) => (attrs.icon ? { "data-icon": attrs.icon } : {}),
      },
    };
  },
  addKeyboardShortcuts() {
    return {
      // Ctrl/Cmd+K: the link's dialog, for the selected text or the link under the cursor.
      "Mod-k": () => {
        const open = (this.editor.storage as { linkEditor?: LinkEditorStorage }).linkEditor?.open;
        if (!open || !this.editor.isEditable) return false;
        open(targetAtSelection(this.editor.state));
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        key: linkIconsKey,
        state: {
          init: (_, state) => linkIconDecorations(state.doc),
          apply: (tr, old) => (tr.docChanged ? linkIconDecorations(tr.doc) : old),
        },
        props: { decorations: (state) => linkIconsKey.getState(state) },
      }),
    ];
  },
});

/** Opens a link in a new tab, or a page of this site in the app. */
export function openHref(href: string, navigate?: ((path: string) => void) | null, newTab = false) {
  const safe = safeHref(href);
  if (!safe) return;
  let url: URL;
  try {
    url = new URL(safe, location.href);
  } catch {
    return;
  }
  if (!/^(https?|mailto|tel):$/.test(url.protocol)) return;
  if (navigate && url.origin === location.origin && !newTab) navigate(url.pathname + url.search + url.hash);
  else window.open(url.href, "_blank", "noopener,noreferrer");
}

/** Where chips are in the page, for the link toolbar (their DOM element → their position). */
export const chipPositions = new WeakMap<HTMLElement, () => number | undefined>();

/** A link drawn as a small box, inside the text: its icon (the site's by default) and its name. */
export const LinkChip = Node.create<{ navigate: ((path: string) => void) | null }>({
  name: "linkChip",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: true,
  addOptions() {
    return { navigate: null };
  },
  addAttributes() {
    return { href: { default: "" }, title: { default: "" }, icon: { default: null } };
  },
  parseHTML() {
    return [
      {
        tag: "a[data-link-chip]",
        priority: 100,
        getAttrs: (el) => {
          const a = el as HTMLElement;
          return { href: a.getAttribute("href") ?? "", title: a.dataset.title ?? a.textContent ?? "", icon: a.dataset.icon || null };
        },
      },
    ];
  },
  renderHTML({ node, HTMLAttributes }) {
    const { href, title, icon } = node.attrs as { href: string; title: string; icon: string | null };
    return [
      "a",
      mergeAttributes(HTMLAttributes, {
        "data-link-chip": "",
        "data-title": title,
        ...(icon ? { "data-icon": icon } : {}),
        class: "link-chip",
        href: safeHref(href),
        target: "_blank",
        rel: "noopener noreferrer nofollow",
      }),
      title || displayHref(href),
    ];
  },
  renderText({ node }) {
    return String(node.attrs.title || node.attrs.href);
  },
  addNodeView() {
    const navigate = this.options.navigate;
    return ({ node: initial, getPos, editor }) => {
      let node = initial;
      const dom = document.createElement("a");
      dom.className = "link-chip";
      dom.dataset.linkChip = "";
      dom.target = "_blank";
      dom.rel = "noopener noreferrer nofollow";
      dom.draggable = false;
      chipPositions.set(dom, () => (typeof getPos === "function" ? getPos() : undefined));
      const draw = () => {
        const { href, title, icon } = node.attrs as { href: string; title: string; icon: string | null };
        const safe = safeHref(href);
        if (safe) dom.href = safe;
        else dom.removeAttribute("href");
        dom.title = href;
        const label = document.createElement("span");
        label.className = "link-chip-title";
        label.textContent = title || displayHref(href) || t("link.untitled");
        const glyph = iconElement(icon, "link-chip-icon");
        dom.replaceChildren(...(glyph ? [glyph] : []), label);
      };
      draw();
      // A link in an editable page does nothing on its own: it opens here (Alt or Shift+click selects it instead).
      dom.addEventListener("click", (e) => {
        if (e.altKey || e.shiftKey) {
          e.preventDefault();
          const pos = typeof getPos === "function" ? getPos() : undefined;
          if (pos !== undefined) editor.commands.setNodeSelection(pos);
          return;
        }
        if (!editor.isEditable) return;
        e.preventDefault();
        const href = safeHref(node.attrs.href);
        if (href) openHref(href, navigate, e.ctrlKey || e.metaKey);
      });
      return {
        dom,
        update: (next) => {
          if (next.type !== node.type) return false;
          node = next;
          draw();
          return true;
        },
        ignoreMutation: () => true,
        destroy: () => chipPositions.delete(dom),
      };
    };
  },
});

/** Cards that link to web pages, side by side like a gallery: image, icon and title, description. */
export const LinkCards = Node.create({
  name: "linkCards",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,
  addAttributes() {
    return {
      cards: {
        default: [],
        parseHTML: (el) => {
          try {
            return linkCards(JSON.parse((el as HTMLElement).dataset.cards ?? "[]"));
          } catch {
            return [];
          }
        },
        renderHTML: (attrs) => ({ "data-cards": JSON.stringify(linkCards(attrs.cards)) }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "div[data-link-cards]", priority: 100 }];
  },
  renderHTML({ node, HTMLAttributes }) {
    // Outside the editor (copied as HTML…), a list of links.
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-link-cards": "", class: "link-cards" }),
      ...linkCards(node.attrs.cards).map((c) => [
        "p",
        {},
        ["a", { href: safeHref(c.href), target: "_blank", rel: "noopener noreferrer nofollow" }, c.title || c.href],
      ]),
    ];
  },
  addNodeView() {
    return ReactNodeViewRenderer(LinkCardsView, {
      // The cards handle their own clicks and are moved by dragging them; around them, the block is the editor's (to
      // select it, or drop something on it).
      stopEvent: ({ event }) => {
        if (!(event.target as Element | null)?.closest?.("[data-link-card], .link-card-add")) return false;
        if (event.type.startsWith("drag") || event.type === "drop")
          return event.type === "dragstart" || !!(event as DragEvent).dataTransfer?.types.includes("application/x-nibloft-link-card");
        return true;
      },
    });
  },
  addCommands() {
    return {
      insertLinkCards:
        (cards) =>
        ({ commands }) =>
          commands.insertContent([{ type: this.name, attrs: { cards } }, { type: "paragraph" }]),
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Which link is being edited, and changing it.

/** A link of the page: text with a link mark (or text to make one), a chip, or one card of a cards block. */
export type LinkTarget =
  | { kind: "mark"; from: number; to: number }
  | { kind: "chip"; pos: number }
  | { kind: "card"; pos: number; index: number }
  /** A new link, inserted at `pos`. */
  | { kind: "insert"; pos: number; style?: LinkStyle };

/** Everything a link can have; each style uses its part of it. */
export interface LinkDraft {
  style: LinkStyle;
  href: string;
  /** The link's text, the chip's name or the card's title. */
  text: string;
  icon: string | null;
  description: string;
  image: string | null;
}

export interface LinkEditorStorage {
  /** Opens the link's dialog (set by LinkEditorHost). */
  open: ((target: LinkTarget) => void) | null;
}

/** Holds the dialog's opener, for Ctrl/Cmd+K, the menus and the cards. */
export const LinkEditing = Extension.create<object, LinkEditorStorage>({
  name: "linkEditor",
  addStorage() {
    return { open: null };
  },
});

/** The link the selection is in or on; else the selected text (or the cursor) for a new link. */
export function targetAtSelection(state: EditorState): LinkTarget {
  const { selection, schema } = state;
  const node = "node" in selection ? (selection.node as PMNode) : null;
  if (node?.type.name === "linkChip") return { kind: "chip", pos: selection.from };
  const type = schema.marks.link!;
  const range = getMarkRange(selection.$from, type);
  if (range && (selection.empty || (selection.from >= range.from && selection.to <= range.to))) return { kind: "mark", ...range };
  return selection.empty ? { kind: "insert", pos: selection.from } : { kind: "mark", from: selection.from, to: selection.to };
}

/** What the target link is now, for the dialog. */
export function readTarget(state: EditorState, target: LinkTarget): LinkDraft {
  const empty: LinkDraft = { style: "link", href: "", text: "", icon: null, description: "", image: null };
  const { doc, schema } = state;
  if (target.kind === "insert") return { ...empty, style: target.style ?? "link" };
  if (target.kind === "mark") {
    const text = doc.textBetween(target.from, target.to, " ");
    let mark: Mark | undefined;
    doc.nodesBetween(target.from, target.to, (n) => {
      mark ??= n.marks.find((m) => m.type === schema.marks.link);
    });
    return { ...empty, text, href: String(mark?.attrs.href ?? ""), icon: (mark?.attrs.icon as string | null) ?? null };
  }
  const node = doc.nodeAt(target.pos);
  if (target.kind === "chip")
    return { ...empty, style: "chip", href: String(node?.attrs.href ?? ""), text: String(node?.attrs.title ?? ""), icon: node?.attrs.icon ?? null };
  const card = linkCards(node?.attrs.cards)[target.index];
  return card
    ? { style: "card", href: card.href, text: card.title, icon: card.icon, description: card.description, image: card.image }
    : { ...empty, style: "card" };
}

const cardOf = (d: LinkDraft): LinkCard => ({ href: d.href, title: d.text, description: d.description, image: d.image, icon: d.icon });

/**
 * Writes the link back, in the style picked: the link is changed where it is, or turned into another style. Cards go
 * into the cards block next to the line when there is one (several links turned into cards make one grid).
 * `remove`: the link is taken out (its text stays, without the link).
 */
export function applyLink(view: EditorView, target: LinkTarget, draft: LinkDraft | null) {
  const { state } = view;
  const { schema } = state;
  const tr = state.tr;
  const linkType = schema.marks.link!;
  const cardsType = schema.nodes.linkCards!;
  const chipType = schema.nodes.linkChip!;
  const text = draft ? draft.text.trim() || displayHref(draft.href) : "";

  /** The link as inline content (text with the mark, or a chip). */
  const inline = (d: LinkDraft) =>
    d.style === "chip"
      ? chipType.create({ href: d.href, title: d.text.trim(), icon: d.icon })
      : schema.text(text, [linkType.create({ href: d.href, icon: d.icon })]);

  // Taking a link out.
  if (!draft) {
    if (target.kind === "mark") tr.removeMark(target.from, target.to, linkType);
    else if (target.kind === "chip") {
      const node = state.doc.nodeAt(target.pos);
      tr.replaceWith(target.pos, target.pos + (node?.nodeSize ?? 1), schema.text(String(node?.attrs.title || node?.attrs.href || " ")));
    } else if (target.kind === "card") removeCard(tr, target);
    return view.dispatch(tr.scrollIntoView());
  }

  // A card stays in its block; a card turned into a link goes on a line of its own after the block.
  if (target.kind === "card") {
    const node = state.doc.nodeAt(target.pos);
    if (!node) return;
    const cards = linkCards(node.attrs.cards);
    if (draft.style === "card") {
      cards[target.index] = cardOf(draft);
      tr.setNodeMarkup(target.pos, undefined, { ...node.attrs, cards });
    } else {
      const line = schema.nodes.paragraph!.create(null, inline(draft));
      cards.splice(target.index, 1);
      if (cards.length) {
        tr.setNodeMarkup(target.pos, undefined, { ...node.attrs, cards });
        tr.insert(target.pos + node.nodeSize, line);
      } else tr.replaceWith(target.pos, target.pos + node.nodeSize, line);
    }
    return view.dispatch(tr.scrollIntoView());
  }

  // Text, a chip or a new link: the range it takes in its line.
  let from: number;
  let to: number;
  if (target.kind === "insert") from = to = target.pos;
  else if (target.kind === "chip") {
    from = target.pos;
    to = target.pos + (state.doc.nodeAt(target.pos)?.nodeSize ?? 1);
  } else ({ from, to } = target);

  if (draft.style !== "card") {
    // A text link keeps its marks (bold…) when only its address or icon changes.
    if (draft.style === "link" && target.kind === "mark" && state.doc.textBetween(from, to, " ") === text) {
      tr.removeMark(from, to, linkType).addMark(from, to, linkType.create({ href: draft.href, icon: draft.icon }));
      tr.setSelection(TextSelection.create(tr.doc, to));
    } else {
      const node = inline(draft);
      tr.replaceWith(from, to, node);
      const end = from + node.nodeSize;
      tr.setSelection(TextSelection.create(tr.doc, end));
      // After a chip, a space to go on writing.
      const $end = tr.doc.resolve(end);
      const next = end < $end.end() ? tr.doc.textBetween(end, end + 1, "\0", "\0") : "";
      if (draft.style === "chip" && !/^\s/.test(next)) {
        tr.insertText(" ", end);
        tr.setSelection(TextSelection.create(tr.doc, end + 1));
      }
    }
    return view.dispatch(tr.scrollIntoView());
  }

  // Into a card: out of the line, which goes away when nothing else is left in it.
  const $from = state.doc.resolve(from);
  if (!$from.parent.isTextblock) return;
  const card = cardOf(draft);
  const lineStart = $from.before();
  const lineEnd = $from.after();
  const before = neighbour(state.doc, lineStart, -1);
  const after = neighbour(state.doc, lineEnd, 1);
  tr.delete(from, to);
  const line = tr.doc.nodeAt(tr.mapping.map(lineStart));
  const lineEmpty = !!line && line.content.size === 0;
  const start = tr.mapping.map(lineStart);
  const end = start + (line?.nodeSize ?? 0);
  if (before?.node.type === cardsType) {
    tr.setNodeMarkup(before.pos, undefined, { ...before.node.attrs, cards: [...linkCards(before.node.attrs.cards), card] });
    if (lineEmpty && after) tr.delete(start, end);
  } else if (after?.node.type === cardsType) {
    const pos = tr.mapping.map(after.pos);
    tr.setNodeMarkup(pos, undefined, { ...after.node.attrs, cards: [card, ...linkCards(after.node.attrs.cards)] });
    if (lineEmpty) tr.delete(start, end);
  } else if (lineEmpty) tr.replaceWith(start, end, [cardsType.create({ cards: [card] }), schema.nodes.paragraph!.create()]);
  else tr.insert(end, cardsType.create({ cards: [card] }));
  view.dispatch(tr.scrollIntoView());
}

/** Puts a block where a text link is alone on its line, else under that line (under the toggle when in its title), without the link. */
export function replaceLinkWithBlock(view: EditorView, { from, to }: { from: number; to: number }, block: PMNode) {
  const tr = view.state.tr.delete(from, to);
  const start = tr.doc.resolve(from).before();
  const line = tr.doc.nodeAt(start)!;
  const end = start + line.nodeSize;
  const $end = tr.doc.resolve(end);
  if (!$end.parent.canReplaceWith($end.index(), $end.index(), block.type)) tr.insert($end.after(), block);
  else if (line.content.size) tr.insert(end, block);
  else tr.replaceWith(start, end, [block, view.state.schema.nodes.paragraph!.create()]);
  view.dispatch(tr.scrollIntoView());
}

/** The block next to the one at `pos` (before it, or after `pos` when it ends a block), in the same parent. */
function neighbour(doc: PMNode, pos: number, dir: -1 | 1): { node: PMNode; pos: number } | null {
  const $pos = doc.resolve(pos);
  if (dir < 0) {
    const node = $pos.nodeBefore;
    return node ? { node, pos: pos - node.nodeSize } : null;
  }
  const node = $pos.nodeAfter;
  return node ? { node, pos } : null;
}

function removeCard(tr: Transaction, target: { pos: number; index: number }) {
  const node = tr.doc.nodeAt(target.pos);
  if (!node) return;
  const cards = linkCards(node.attrs.cards);
  cards.splice(target.index, 1);
  if (cards.length) tr.setNodeMarkup(target.pos, undefined, { ...node.attrs, cards });
  else tr.replaceWith(target.pos, target.pos + node.nodeSize, tr.doc.type.schema.nodes.paragraph!.create());
}

// ---------------------------------------------------------------------------------------------------------------------
// Pasting a web address: it becomes a link, and a small menu offers to show it as a chip or a card.

export interface PastedLink {
  from: number;
  to: number;
  href: string;
}

export const linkPasteKey = new PluginKey<PastedLink | null>("linkPaste");

export const LinkPaste = Extension.create({
  name: "linkPaste",
  // Before the link's own paste handling.
  priority: 1100,
  addProseMirrorPlugins() {
    return [
      new Plugin<PastedLink | null>({
        key: linkPasteKey,
        state: {
          init: () => null,
          apply: (tr, value) => {
            const meta = tr.getMeta(linkPasteKey) as PastedLink | null | undefined;
            if (meta !== undefined) return meta;
            if (!value) return null;
            // Anything else done (typing, moving the cursor) puts the menu away.
            if (tr.docChanged || (tr.selectionSet && tr.selection.head !== value.to)) return null;
            return value;
          },
        },
        props: {
          handlePaste: (view, event, slice) => {
            const text = event.clipboardData?.getData("text/plain")?.trim() ?? "";
            if (!view.editable || !isBareUrl(text) || event.clipboardData?.files.length || preservePastedLink(slice, text)) return false;
            const { state } = view;
            const { $from, empty } = state.selection;
            if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code) return false;
            // A video's address in an empty line becomes the video (see the Video block).
            if (
              $from.parent.type.name === "paragraph" &&
              !$from.parent.content.size &&
              videoSource(text, location.hostname, brandingNow().peertubeOrigins)?.kind === "player"
            )
              return false;
            const href = safeHref(text);
            if (!href) return false;
            const from = $from.pos;
            const tr = state.tr.insert(
              from,
              state.schema.text(text, [
                ...(state.storedMarks ?? $from.marks()).filter((m) => m.type.name !== "link"),
                state.schema.marks.link!.create({ href }),
              ]),
            );
            const to = from + text.length;
            tr.setSelection(TextSelection.create(tr.doc, to)).removeStoredMark(state.schema.marks.link!);
            tr.setMeta(linkPasteKey, { from, to, href });
            view.dispatch(tr.scrollIntoView());
            return true;
          },
          handleKeyDown: (view, event) => {
            if (event.key !== "Escape" || !linkPasteKey.getState(view.state)) return false;
            view.dispatch(view.state.tr.setMeta(linkPasteKey, null));
            return true;
          },
        },
      }),
    ];
  },
});
