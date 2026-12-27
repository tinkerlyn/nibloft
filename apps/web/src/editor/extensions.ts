import { Extension, getSchema, type AnyExtension, type JSONContent } from "@tiptap/core";
import { columnResizing } from "@tiptap/pm/tables";
import StarterKit from "@tiptap/starter-kit";
import { TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions";
import type { ClientPluginInfo } from "@nibloft/shared";
import { DetailsContent, DetailsSummary } from "@tiptap/extension-details";
import {
  ButtonBlock,
  CalendarBlock,
  Callout,
  DateMention,
  Drawing,
  Column,
  Columns,
  DatabaseBlock,
  WIDGETS,
  WidgetCommands,
  FileAttachment,
  PageLink,
  TableOfContents,
  Toggle,
  UserMention,
  Video,
} from "./nodes";
import { pluginNodes } from "../plugins/nodes";
import type { EmbedProvider } from "../plugins/embeds";
import { AcceptUnknownBlocks, unknownBlocksIn, unknownNodes, type UnknownBlock } from "./unknownBlocks";
import { BlockAttributes } from "./blockAttrs";
import { HandleTargets } from "./handleTargets";
import { ColumnResize } from "./columnResize";
import { LinkClicks } from "./linkClicks";
import { LinkCards, LinkChip, LinkEditing, LinkPaste, NibloftLink } from "./links";
import { ImageViewer } from "./imageViewer";
import { NibloftImage } from "./imageBlock";
import { Highlight, TextColor } from "./textColors";
import { TextAlign } from "./textAlign";
import { NibloftCodeBlock } from "./codeBlock";
import { MathBlock, MathInline } from "./mathNodes";
import { RepeatingTaskItem, TaskRepeatExtension } from "./taskRepeat";
import { SyncedBlock } from "./syncedBlock";
import { TabsBlock, TabsPanel } from "./tabsBlock";
import { TabsBlockView } from "./TabsBlockView";
import { FileAttachmentView, FileQuote } from "./fileBlocks";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { t } from "@nibloft/shared";

/** Tiptap leaves this out of an editor opened read-only (`resizable`), but a page opened locked can be unlocked. */
const TableResizing = Extension.create({
  name: "tableResizing",
  addProseMirrorPlugins: () => [columnResizing({ View: null, defaultCellMinWidth: 25 })],
});

/** Extensions shared by the collaborative editor and the read-only public view. Keep both schemas identical. */
export function baseExtensions(opts: {
  collaborative: boolean;
  plugins: ClientPluginInfo[];
  pageLink?: Parameters<typeof PageLink.configure>[0];
  publicToken?: string;
  /** The page being edited, for calendar feeds. */
  pageId?: string;
  workspaceId?: string;
  pluginCanWrite?: () => boolean;
  /** On a public page: the embed providers sent with it. */
  embeds?: EmbedProvider[];
  /** Opens a path of this site in the app, when a text link to it is clicked. */
  navigate?: (path: string) => void;
  /** Inside a synced block: the synced blocks it is in (see SyncedBlock). */
  syncedAncestors?: string[];
  /** Blocks of the content that nothing here knows: shown as placeholders and kept. */
  unknown?: readonly UnknownBlock[];
}): AnyExtension[] {
  return [
    StarterKit.configure({
      // Yjs has its own undo history.
      undoRedo: opts.collaborative ? false : undefined,
      // Replaced below by the one that can have an icon.
      link: false,
      heading: { levels: [1, 2, 3] },
      // Where a dragged block will land: drawn by .nt-dropcursor (index.css).
      dropcursor: { color: false, width: 3, class: "nt-dropcursor" },
      // Replaced below by the one with colours and a language menu.
      codeBlock: false,
      // A synced block ends with its last block, without the empty line pages keep at their end.
      ...(opts.syncedAncestors?.length ? { trailingNode: false as const } : {}),
    }),
    NibloftLink.configure({ openOnClick: !opts.collaborative, autolink: true, HTMLAttributes: { rel: "noopener noreferrer nofollow", target: "_blank" } }),
    LinkChip.configure({ navigate: opts.navigate ?? null }),
    LinkCards,
    LinkEditing,
    // Pasting a web address offers to show it as a chip or a card.
    ...(opts.collaborative ? [LinkPaste] : []),
    TextColor,
    Highlight,
    TextAlign,
    NibloftCodeBlock,
    MathInline,
    MathBlock,
    TaskList,
    RepeatingTaskItem.configure({ nested: true }),
    TaskRepeatExtension,
    // The block handle selects and drags the table as one node.
    TableKit.configure({ table: { allowTableNodeSelection: true } }),
    TableResizing,
    NibloftImage,
    ImageViewer,
    Callout,
    Toggle,
    // Its placeholder is shown by CSS (the Placeholder extension only handles top-level blocks).
    DetailsSummary.configure({ HTMLAttributes: { "data-placeholder": t("toggle.placeholder") } }),
    DetailsContent,
    Columns,
    Column,
    TabsBlock.configure({
      nodeView: ReactNodeViewRenderer(TabsBlockView, {
        // The row of tabs handles its own clicks, keys and drags (the block handle still follows the mouse over it);
        // the tabs' content is the editor's.
        stopEvent: ({ event }) => event.type !== "mousemove" && !!(event.target as Element | null)?.closest?.("[data-tabs-bar]"),
      }),
    }),
    TabsPanel,
    // A PDF of this server shows as a card that opens the reader; public pages keep the plain link.
    opts.publicToken ? FileAttachment : FileAttachment.extend({ addNodeView: () => ReactNodeViewRenderer(FileAttachmentView) }),
    FileQuote.configure({ live: !opts.publicToken }),
    PageLink.configure(opts.pageLink ?? {}),
    DateMention,
    UserMention,
    TableOfContents,
    DatabaseBlock.configure({ pageId: opts.pageId ?? null, publicToken: opts.publicToken ?? null }),
    CalendarBlock.configure({ pageId: opts.pageId ?? null, publicToken: opts.publicToken ?? null }),
    Drawing,
    ButtonBlock.configure({ pageId: opts.publicToken ? null : (opts.pageId ?? null) }),
    Video.configure({ pageId: opts.publicToken ? null : (opts.pageId ?? null) }),
    SyncedBlock.configure({ pageId: opts.publicToken ? null : (opts.pageId ?? null), ancestors: opts.syncedAncestors ?? [] }),
    ...WIDGETS.map((w) => w.configure({ publicToken: opts.publicToken ?? null, pageId: opts.publicToken ? null : (opts.pageId ?? null) })),
    WidgetCommands,
    ...pluginNodes(
      opts.plugins,
      opts.publicToken ? null : (opts.pageId ?? null),
      opts.publicToken ? undefined : (opts.workspaceId ?? null),
      opts.pluginCanWrite,
      opts.embeds,
    ),
    ...unknownNodes(opts.unknown ?? [], opts.collaborative),
    AcceptUnknownBlocks,
    BlockAttributes,
    HandleTargets,
    ColumnResize,
    // The read-only views keep the links' own behaviour (openOnClick above).
    ...(opts.collaborative ? [LinkClicks.configure({ navigate: opts.navigate ?? null })] : []),
    Placeholder.configure({
      placeholder: ({ node }) => (node.type.name === "heading" ? t("editor.headingPlaceholder") : t("editor.placeholder")),
      // Only top-level blocks: with includeChildren, placeholders stay on lines the cursor has left.
      showOnlyCurrent: true,
    }),
  ];
}

/** Extensions to show content that isn't edited. A block that nothing knows would leave all of it blank. */
export function readOnlyExtensions(content: JSONContent, opts: Omit<Parameters<typeof baseExtensions>[0], "collaborative" | "unknown">): AnyExtension[] {
  const known = baseExtensions({ ...opts, collaborative: false });
  const unknown = unknownBlocksIn(content, getSchema(known));
  return unknown.length ? baseExtensions({ ...opts, collaborative: false, unknown }) : known;
}
