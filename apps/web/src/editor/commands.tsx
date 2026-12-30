import type { Editor, Range } from "@tiptap/core";
import {
  CheckSquare,
  Code,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Link,
  Link2,
  LayoutGrid,
  List,
  ListOrdered,
  Minus,
  Paperclip,
  Quote,
  Table,
  Text,
  Lightbulb,
  Database,
  ListCollapse,
  Columns2,
  Columns3,
  PanelTop,
  CalendarDays,
  CalendarClock,
  Clock,
  ListChecks,
  Star,
  Bell,
  MousePointerClick,
  ListTree,
  BarChart3,
  Clock3,
  CloudSun,
  Gauge,
  Grid3x3,
  Hourglass,
  Images,
  Timer,
  MessageSquareQuote,
  Brush,
  Film,
  Workflow,
  Sigma,
  Radical,
  RefreshCw,
  Users,
} from "lucide-react";
import {
  currentDateOrder,
  normalizeSearchText as norm,
  parseNaturalDate,
  pluginNodeName,
  type ClientPluginInfo,
  type GroupSummary,
  type PageSummary,
  type SearchResult,
  type UserDirectoryEntry,
} from "@nibloft/shared";
import { formatMentionDate } from "../lib/reminders";
import { api } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { item } from "./suggestion";
import { Avatar } from "../components/Avatar";
import { insertFiles, insertUploaded, pickFiles } from "./upload";
import { capturePluginAccess, fileSources } from "../plugins/registry";
import { authorizedPageWorkspace } from "../lib/offline-authorization";
import { t } from "@nibloft/shared";
import { PageGlyph } from "../lib/icons";
import { openLinkEditor } from "./LinkEditor";

export interface CommandContext {
  pageId: string;
  workspaceId: string;
  /** Called after a subpage is created, so the sidebar can refresh. */
  onPageCreated: () => void;
  /** Pages the user can link to, for "@". */
  linkablePages: () => PageSummary[];
  /** Installed plugins: enabled ones add their blocks to the "/" menu. */
  plugins: ClientPluginInfo[];
  /** Plugin actions that write document content need a live editor connection. */
  pluginCanWrite?: () => boolean;
  /** The user editing, who receives the reminders they set. */
  userId: string | null;
  /** People who can be mentioned with "@". */
  people: () => UserDirectoryEntry[];
  /** Groups who can be mentioned with "@" (everyone in them is told). */
  groups?: () => GroupSummary[];
}

/** Ids left out of the "/" menu inside a synced block: they would make pages under its hidden page. */
export const NOT_IN_SYNCED_BLOCK: ReadonlySet<string> = new Set(["page", "database", "syncedBlock"]);

/** A "/" command. `id` names it in code and `english` is its English name, typed in any language: neither is shown. */
function block(id: string, english: string | undefined, ...args: Parameters<typeof item>) {
  return { ...item(...args), id, english };
}

/** `omit`: ids of commands left out. */
export function slashItems(ctx: CommandContext, omit: ReadonlySet<string> = new Set()) {
  const del = (e: Editor, r: Range) => e.chain().focus().deleteRange(r);
  const all = [
    block("text", "Text", t("format.text"), t("command.text"), <Text size={16} />, (e, r) => del(e, r).setParagraph().run(), "paragraph"),
    block("h1", "Heading 1", t("format.h1"), t("command.h1"), <Heading1 size={16} />, (e, r) => del(e, r).setHeading({ level: 1 }).run(), "h1 title"),
    block("h2", "Heading 2", t("format.h2"), t("command.h2"), <Heading2 size={16} />, (e, r) => del(e, r).setHeading({ level: 2 }).run(), "h2 title"),
    block("h3", "Heading 3", t("format.h3"), t("command.h3"), <Heading3 size={16} />, (e, r) => del(e, r).setHeading({ level: 3 }).run(), "h3 title"),
    block("bulletList", "Bullet list", t("toolbar.bulletList"), t("command.bullets"), <List size={16} />, (e, r) => del(e, r).toggleBulletList().run(), "ul"),
    block(
      "numberedList",
      "Numbered list",
      t("mobileDocumentInput.ordered"),
      t("command.numbers"),
      <ListOrdered size={16} />,
      (e, r) => del(e, r).toggleOrderedList().run(),
      "ordered ol",
    ),
    block(
      "todoList",
      "To-do list",
      t("toolbar.taskList"),
      t("command.todo"),
      <CheckSquare size={16} />,
      (e, r) => del(e, r).toggleTaskList().run(),
      "todo task checkbox",
    ),
    block(
      "quote",
      "Quote",
      t("mobileDocumentInput.quote"),
      t("command.quote"),
      <Quote size={16} />,
      (e, r) => del(e, r).toggleBlockquote().run(),
      "blockquote",
    ),
    block("callout", "Callout", t("tour.art.callout"), t("command.callout"), <Lightbulb size={16} />, (e, r) => del(e, r).setCallout().run(), "note info"),
    block(
      "toggle",
      "Toggle",
      t("command.toggle"),
      t("command.toggle"),
      <ListCollapse size={16} />,
      (e, r) => del(e, r).insertToggle().run(),
      "collapse details fold",
    ),
    block(
      "toggleH1",
      "Toggle heading 1",
      t("command.toggleH1"),
      t("command.toggleH1"),
      <ListCollapse size={16} />,
      (e, r) => del(e, r).insertToggle(1).run(),
      "collapse h1",
    ),
    block(
      "toggleH2",
      "Toggle heading 2",
      t("command.toggleH2"),
      t("command.toggleH2"),
      <ListCollapse size={16} />,
      (e, r) => del(e, r).insertToggle(2).run(),
      "collapse h2",
    ),
    block(
      "toggleH3",
      "Toggle heading 3",
      t("command.toggleH3"),
      t("command.toggleH3"),
      <ListCollapse size={16} />,
      (e, r) => del(e, r).insertToggle(3).run(),
      "collapse h3",
    ),
    block(
      "toc",
      "Table of contents",
      t("toc.title"),
      t("command.toc"),
      <ListTree size={16} />,
      (e, r) => del(e, r).insertTableOfContents().run(),
      "toc outline summary headings",
    ),
    block(
      "columns2",
      "2 columns",
      t("command.columns2"),
      t("command.columns2"),
      <Columns2 size={16} />,
      (e, r) => del(e, r).insertColumns(2).run(),
      "columns side layout",
    ),
    block(
      "columns3",
      "3 columns",
      t("command.columns3"),
      t("command.columns3"),
      <Columns3 size={16} />,
      (e, r) => del(e, r).insertColumns(3).run(),
      "columns side layout",
    ),
    block(
      "tabs",
      "Tabs",
      t("tabsBlock.label"),
      t("command.tabsBlock"),
      <PanelTop size={16} />,
      (e, r) => del(e, r).insertTabsBlock().run(),
      "tab tabs sections layout onglet onglets registerkarte reiter pestaña pestañas scheda schede",
    ),
    block("code", "Code", t("editor.code"), t("command.code"), <Code size={16} />, (e, r) => del(e, r).toggleCodeBlock().run(), "codeblock"),
    block(
      "mermaid",
      "Mermaid",
      "Mermaid",
      t("command.mermaid"),
      <Workflow size={16} />,
      (e, r) =>
        del(e, r)
          .setCodeBlock({ language: "mermaid" })
          .insertContent({ type: "text", text: t("mermaid.sample") })
          .run(),
      "diagram flowchart chart sequence graph gantt schema",
    ),
    block(
      "equation",
      "Equation",
      t("command.equation"),
      t("command.equation"),
      <Sigma size={16} />,
      (e, r) => del(e, r).insertMathBlock().run(),
      "math maths latex formula formule katex équation tex",
    ),
    block(
      "inlineEquation",
      "Inline equation",
      t("command.inlineEquation"),
      t("command.inlineEquation"),
      <Radical size={16} />,
      (e, r) => del(e, r).insertMathInline().run(),
      "math maths latex formula formule katex équation tex inline ligne",
    ),
    block(
      "table",
      "Table",
      t("view.table"),
      t("command.table"),
      <Table size={16} />,
      (e, r) => del(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
      "grid",
    ),
    block(
      "divider",
      "Divider",
      t("mobileDocumentInput.divider"),
      t("command.divider"),
      <Minus size={16} />,
      (e, r) => del(e, r).setHorizontalRule().run(),
      "hr separator",
    ),
    block(
      "image",
      "Image",
      t("image.quote"),
      t("command.image"),
      <ImageIcon size={16} />,
      async (e, r) => {
        del(e, r).run();
        await insertFiles(e, ctx.pageId, () => pickFiles("image/*"));
      },
      "photo picture img",
    ),
    block(
      "file",
      "File",
      t("pageType.file"),
      t("command.file"),
      <Paperclip size={16} />,
      async (e, r) => {
        del(e, r).run();
        await insertFiles(e, ctx.pageId, () => pickFiles("*/*"));
      },
      "pdf attachment upload",
    ),
    block(
      "page",
      "Page",
      t("gallery.page"),
      t("command.page"),
      <FileText size={16} />,
      async (e, r) => {
        del(e, r).run();
        const res = await api<{ page: PageSummary }>("/pages", {
          method: "POST",
          body: { workspaceId: ctx.workspaceId, parentId: ctx.pageId, title: "", linkInParent: false },
        });
        e.chain().focus().insertPageLink({ pageId: res.page.id }).run();
        ctx.onPageCreated();
      },
      "subpage",
    ),
    block(
      "database",
      "Database",
      t("common.database"),
      t("command.database"),
      <Database size={16} />,
      async (e, r) => {
        del(e, r).run();
        const res = await api<{ database: { id: string } }>("/databases", {
          method: "POST",
          body: { workspaceId: ctx.workspaceId, parentId: ctx.pageId, title: "" },
        });
        e.chain().focus().insertDatabase(res.database.id).run();
        ctx.onPageCreated();
      },
      "db table",
    ),
    block(
      "linkedView",
      "Linked view",
      t("linkedView.name"),
      t("command.linkedView"),
      <Link2 size={16} />,
      (e, r) => del(e, r).insertLinkedView().run(),
      "linked database view existing filtered vue liée base existante filtrée lien",
    ),
    block(
      "syncedBlock",
      "Synced block",
      t("synced.name"),
      t("command.synced"),
      <RefreshCw size={16} />,
      (e, r) => del(e, r).insertSyncedBlock().run(),
      "synced sync bloc synchronisé synchroniser copie partagé shared reuse réutiliser",
    ),
    block(
      "button",
      "Button",
      t("command.button"),
      t("command.button"),
      <MousePointerClick size={16} />,
      (e, r) => del(e, r).insertButton().run(),
      "action automation form webhook bouton formulaire",
    ),
    block(
      "drawing",
      "Drawing",
      t("command.drawing"),
      t("command.drawing"),
      <Brush size={16} />,
      (e, r) => del(e, r).insertDrawing().run(),
      "dessin draw sketch croquis whiteboard tableau blanc canvas miro pen stylo",
    ),
    block(
      "link",
      "Link",
      t("editor.link"),
      t("command.webLink"),
      <Link size={16} />,
      (e, r) => {
        del(e, r).run();
        openLinkEditor(e, { kind: "insert", pos: e.state.selection.from });
      },
      "url web address href lien adresse chip bookmark",
    ),
    block(
      "linkCards",
      "Link cards",
      t("command.linkCardsTitle"),
      t("command.linkCards"),
      <LayoutGrid size={16} />,
      (e, r) => {
        del(e, r).run();
        openLinkEditor(e, { kind: "insert", pos: e.state.selection.from, style: "card" });
      },
      "bookmark card gallery url web preview lien carte signet galerie aperçu",
    ),
    block(
      "video",
      "Video",
      t("command.video"),
      t("command.video"),
      <Film size={16} />,
      (e, r) => del(e, r).insertVideo().run(),
      "vidéo youtube vimeo dailymotion loom peertube twitch embed intégrer film movie mp4",
    ),
    block(
      "calendar",
      "Calendar",
      t("view.calendar"),
      t("command.calendar"),
      <CalendarDays size={16} />,
      (e, r) => del(e, r).insertCalendar().run(),
      "agenda events dates ical",
    ),
    block(
      "recentPages",
      "Recent pages",
      t("command.recentPages"),
      t("command.recentPages"),
      <Clock size={16} />,
      (e, r) => del(e, r).insertWidget("recentPages").run(),
      "widget visited history home",
    ),
    block(
      "favorites",
      "Favorites",
      t("favorites.title"),
      t("command.favoritesList"),
      <Star size={16} />,
      (e, r) => del(e, r).insertWidget("favoritesList").run(),
      "widget starred home",
    ),
    block(
      "tasks",
      "Tasks",
      t("tasks.title"),
      t("command.tasksList"),
      <ListChecks size={16} />,
      (e, r) => del(e, r).insertWidget("tasksList").run(),
      "widget to-do todo checklist tâches home",
    ),
    block(
      "upcomingEvents",
      "Upcoming events",
      t("widget.upcoming"),
      t("command.upcomingEvents"),
      <CalendarClock size={16} />,
      (e, r) => del(e, r).insertWidget("upcomingEvents").run(),
      "widget agenda next home",
    ),
    block(
      "databaseRows",
      "Database rows",
      t("widget.rows"),
      t("command.databaseRows"),
      <ListChecks size={16} />,
      (e, r) => del(e, r).insertWidget("databaseRows").run(),
      "widget todo tasks list home",
    ),
    block(
      "chart",
      "Chart",
      t("command.chart"),
      t("command.chart"),
      <BarChart3 size={16} />,
      (e, r) => del(e, r).insertWidget("chart").run(),
      "widget graph graphique diagramme stats bar pie donut",
    ),
    block(
      "progressBar",
      "Progress bar",
      t("command.progressBar"),
      t("command.progressBar"),
      <Gauge size={16} />,
      (e, r) => del(e, r).insertWidget("progressBar").run(),
      "widget progression goal objectif year année",
    ),
    block(
      "countdown",
      "Countdown",
      t("command.countdown"),
      t("command.countdown"),
      <Hourglass size={16} />,
      (e, r) => del(e, r).insertWidget("countdown").run(),
      "widget compte rebours deadline timer",
    ),
    block(
      "pomodoro",
      "Pomodoro",
      t("widget.pomodoro"),
      t("command.pomodoro"),
      <Timer size={16} />,
      (e, r) => del(e, r).insertWidget("pomodoro").run(),
      "widget minuteur focus timer",
    ),
    block(
      "habitTracker",
      "Habit tracker",
      t("command.habitTracker"),
      t("command.habitTracker"),
      <Grid3x3 size={16} />,
      (e, r) => del(e, r).insertWidget("habitTracker").run(),
      "widget habitude streak suivi",
    ),
    block(
      "clock",
      "Clock",
      t("command.clock"),
      t("command.clock"),
      <Clock3 size={16} />,
      (e, r) => del(e, r).insertWidget("clock").run(),
      "widget horloge heure time zone",
    ),
    block(
      "weather",
      "Weather",
      t("command.weather"),
      t("command.weather"),
      <CloudSun size={16} />,
      (e, r) => del(e, r).insertWidget("weather").run(),
      "widget météo meteo forecast",
    ),
    block(
      "quoteOfDay",
      "Quote of the day",
      t("command.quoteOfDay"),
      t("command.quoteOfDay"),
      <MessageSquareQuote size={16} />,
      (e, r) => del(e, r).insertWidget("quoteOfDay").run(),
      "widget citation jour daily",
    ),
    block(
      "carousel",
      "Carousel",
      t("command.carousel"),
      t("command.carousel"),
      <Images size={16} />,
      (e, r) => del(e, r).insertWidget("imageCarousel").run(),
      "widget carrousel diaporama slideshow gallery images",
    ),
    block("pageLink", "Link to page", t("command.linkTitle"), t("command.link"), <Link2 size={16} />, (e, r) => del(e, r).insertContent("@").run(), "mention"),
  ];
  const contributions = () => {
    if (ctx.pluginCanWrite && !ctx.pluginCanWrite()) return [];
    const workspace = ctx.workspaceId || authorizedPageWorkspace(ctx.pageId) || null;
    return [
      // Other places to pick files from (cloud drives…), from plugins (before their blocks: "/nextcloud" picks files, "/nextcloud link" a link block).
      ...fileSources(workspace, ctx.pageId).map((source) =>
        block(
          `file:${source.label}`,
          undefined,
          source.label,
          t("command.fileFrom", { source: source.label }),
          <span className="w-4 text-center text-base leading-none">{source.icon ?? "📁"}</span>,
          async (e, r) => {
            if (!source.current() || e.isDestroyed || !e.isEditable || ctx.pluginCanWrite?.() === false) return;
            del(e, r).run();
            const files = await source.pick({ pageId: ctx.pageId, multiple: true });
            if (source.current() && !e.isDestroyed && e.isEditable) {
              for (const up of files ?? []) insertUploaded(e, up);
            }
          },
          `${source.keywords ?? ""} file image fichier`,
        ),
      ),
      // Blocks of the plugins that are on now: the list the editor was made with can be older.
      ...ctx.plugins.flatMap((p) => {
        const current = capturePluginAccess(p.id, workspace, ctx.pageId);
        if (!current()) return [];
        return p.blocks.map((b) =>
          block(
            `plugin:${p.id}:${b.id}`,
            undefined,
            b.title,
            b.description,
            <span className="w-4 text-center text-base leading-none">{b.icon}</span>,
            (e, r) => {
              if (!current() || e.isDestroyed || !e.isEditable || ctx.pluginCanWrite?.() === false) return;
              del(e, r)
                .insertContent({ type: pluginNodeName(p.id, b.id), attrs: { data: JSON.stringify(b.defaultData) } })
                .run();
            },
            `${b.keywords} ${p.name}`,
          ),
        );
      }),
    ];
  };
  return ({ query }: { query: string }) => {
    const q = norm(query).trim();
    // Typing on past a non-matching command closes the menu. The longest name in any language is shorter than this.
    if (q.length > 40) return [];
    // "/heading1" and "/heading 1" both match "Heading 1".
    const squash = (text: string) => norm(text).replace(/[\s-]/g, "");
    const compact = q.replace(/[\s-]/g, "");
    const has = (name: string, ...more: string[]) => norm([name, ...more].join(" ")).includes(q) || squash(name).includes(compact);
    const begins = (text = "") => norm(text).startsWith(q);
    // A command of Nibloft is searched by its English name in every language, then by the name shown. A plugin's has
    // the one name.
    const matches = [...all, ...contributions()]
      .filter((i) => !omit.has(i.id))
      .map((i) => {
        const name = i.english ?? i.title;
        const hint = i.hint ?? "";
        const byEnglish = has(name, hint, i.keywords) || squash(`${name}|${hint}`).includes(compact);
        return { i, name, byEnglish };
      })
      .filter((m) => m.byEnglish || has(m.i.title));
    // What begins an English name gives the same first entry in every language, whatever the translated names.
    const englishTyped = matches.some((m) => m.i.english !== undefined && begins(m.i.english));
    const keywordTyped = matches.some((m) => norm(m.i.keywords).split(" ").includes(q));
    const rank = ({ i, name, byEnglish }: (typeof matches)[number]) => {
      // A whole name picks its entry: "/table" is the table, not the table of contents, and "/karte" the map, not the
      // cards whose description starts that way.
      if (norm(name) === q || (!englishTyped && norm(i.title) === q)) return 0;
      // Names and descriptions starting with what was typed: "/2 col" puts "2 columns" before "Toggle heading 2".
      if (begins(name) || begins(i.hint) || (!englishTyped && begins(i.title))) return 1;
      // "/db" is a search word of the database: "highlighted block" only has those letters inside.
      if (keywordTyped && !norm(`${name} ${i.keywords}`).includes(q) && !norm(` ${i.title} ${i.hint}`).includes(` ${q}`)) return 3;
      return byEnglish || begins(i.title) ? 2 : 3;
    };
    // A description that only repeats the name isn't shown.
    return matches.sort((x, y) => rank(x) - rank(y)).map(({ i }) => (i.hint === i.title ? { ...i, hint: "" } : i));
  };
}

function pageItem(page: PageSummary | SearchResult, hint = "") {
  return item(pageTitle(page.title), hint, <PageGlyph icon={page.icon} kind={page.kind} pageType={page.pageType} size={16} />, (e, r) =>
    e.chain().focus().deleteRange(r).insertPageLink({ pageId: page.id }).run(),
  );
}

/** Only take rows from a fresh permission-checked search, never from a cached database or share. */
export function mentionRowItems(ctx: Pick<CommandContext, "pageId">) {
  return async ({ query, signal }: { query: string; signal: AbortSignal }) => {
    const q = query.trim();
    const normalized = norm(q);
    const words = normalized.match(/[\p{L}\p{N}]+/gu);
    if (!words || q.length > 200 || signal.aborted) return [];
    const { results } = await api<{ results: SearchResult[] }>(`/search?kind=row&rowTitles=1&limit=20&q=${encodeURIComponent(q)}`, { signal });
    const seen = new Set([ctx.pageId]);
    const exact: SearchResult[] = [];
    const partial: SearchResult[] = [];
    // Older servers can rank partial matches above an exact title, or return matches in a cell or the body.
    for (const row of results) {
      if (row.kind !== "row" || row.file || seen.has(row.id)) continue;
      const title = norm(row.title.trim());
      // What was typed is its key, or the title has the words.
      if (!row.key && !words.every((word) => title.includes(word))) continue;
      seen.add(row.id);
      // The server puts the item with the key itself first.
      (row.key || title === normalized ? exact : partial).push(row);
    }
    return [...exact, ...partial].slice(0, 6).map((row) => {
      const where = row.path.at(-1) ?? t("search.kind.row");
      return pageItem(row, row.key ? `${row.key} · ${where}` : where);
    });
  };
}

const mentionPageItems = (ctx: Pick<CommandContext, "pageId" | "linkablePages">, q: string) =>
  ctx
    .linkablePages()
    .filter((p) => p.kind !== "row" && p.id !== ctx.pageId && norm(pageTitle(p.title)).includes(q))
    .slice(0, 12)
    .map((p) => pageItem(p));

const mentionPeopleItems = (ctx: Pick<CommandContext, "people" | "userId">, q: string) =>
  ctx
    .people()
    .filter((u) => norm(u.name).includes(q) || norm(u.email).startsWith(q))
    .slice(0, q ? 5 : 3)
    .map((u) =>
      item(u.name, t("editor.people"), <Avatar name={u.name} url={u.avatarUrl} size={18} />, (e, r) =>
        e.chain().focus().deleteRange(r).insertUserMention({ userId: u.id, name: u.name, by: ctx.userId }).run(),
      ),
    );

/** "@" in a comment: people and pages. It takes no dates, and nobody by their group. */
export const commentMentionItems =
  (ctx: Pick<CommandContext, "pageId" | "linkablePages" | "people" | "userId">) =>
  ({ query }: { query: string }) => [...mentionPeopleItems(ctx, norm(query)), ...mentionPageItems(ctx, norm(query))];

/** "@": pages to link to, and dates written in words ("@tomorrow 9am", "@rappel vendredi"). */
export function mentionItems(ctx: CommandContext) {
  return ({ query }: { query: string }) => {
    const q = norm(query);
    const pages = mentionPageItems(ctx, q);
    const date = (text: string) => {
      const found = parseNaturalDate(text, new Date(), currentDateOrder());
      if (!found) return [];
      const remind = found.remind && !!ctx.userId;
      return [
        item(formatMentionDate(found.date), remind ? t("date.remindHint") : t("date.hint"), remind ? <Bell size={16} /> : <CalendarDays size={16} />, (e, r) =>
          e
            .chain()
            .focus()
            .deleteRange(r)
            .insertDate({ date: found.date, reminder: remind ? 0 : null, remindUser: remind ? ctx.userId : null })
            .run(),
        ),
      ];
    };
    const people = mentionPeopleItems(ctx, q);
    const groups = (ctx.groups?.() ?? [])
      .filter((g) => norm(g.name).includes(q))
      .slice(0, q ? 3 : 2)
      .map((g) =>
        item(g.name, t("group.mention", { count: g.memberCount }), <Users size={16} />, (e, r) =>
          e.chain().focus().deleteRange(r).insertUserMention({ userId: null, groupId: g.id, name: g.name, by: ctx.userId }).run(),
        ),
      );
    // A date typed comes first; with nothing typed yet, today's date comes after the pages.
    return q.trim() ? [...date(query), ...people, ...groups, ...pages] : [...people, ...groups, ...pages, ...date("today")];
  };
}
