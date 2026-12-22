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

/** `omit`: titles of commands left out (inside a synced block). */
export function slashItems(ctx: CommandContext, omit: ReadonlySet<string> = new Set()) {
  const del = (e: Editor, r: Range) => e.chain().focus().deleteRange(r);
  const all = [
    item("Text", t("command.text"), <Text size={16} />, (e, r) => del(e, r).setParagraph().run(), "paragraph"),
    item("Heading 1", t("command.h1"), <Heading1 size={16} />, (e, r) => del(e, r).setHeading({ level: 1 }).run(), "h1 title"),
    item("Heading 2", t("command.h2"), <Heading2 size={16} />, (e, r) => del(e, r).setHeading({ level: 2 }).run(), "h2 title"),
    item("Heading 3", t("command.h3"), <Heading3 size={16} />, (e, r) => del(e, r).setHeading({ level: 3 }).run(), "h3 title"),
    item("Bullet list", t("command.bullets"), <List size={16} />, (e, r) => del(e, r).toggleBulletList().run(), "ul"),
    item("Numbered list", t("command.numbers"), <ListOrdered size={16} />, (e, r) => del(e, r).toggleOrderedList().run(), "ordered ol"),
    item("To-do list", t("command.todo"), <CheckSquare size={16} />, (e, r) => del(e, r).toggleTaskList().run(), "todo task checkbox"),
    item("Quote", t("command.quote"), <Quote size={16} />, (e, r) => del(e, r).toggleBlockquote().run(), "blockquote"),
    item("Callout", t("command.callout"), <Lightbulb size={16} />, (e, r) => del(e, r).setCallout().run(), "note info"),
    item("Toggle", t("command.toggle"), <ListCollapse size={16} />, (e, r) => del(e, r).insertToggle().run(), "collapse details fold"),
    item("Toggle heading 1", t("command.toggleH1"), <ListCollapse size={16} />, (e, r) => del(e, r).insertToggle(1).run(), "collapse h1"),
    item("Toggle heading 2", t("command.toggleH2"), <ListCollapse size={16} />, (e, r) => del(e, r).insertToggle(2).run(), "collapse h2"),
    item("Toggle heading 3", t("command.toggleH3"), <ListCollapse size={16} />, (e, r) => del(e, r).insertToggle(3).run(), "collapse h3"),
    item("Table of contents", t("command.toc"), <ListTree size={16} />, (e, r) => del(e, r).insertTableOfContents().run(), "toc outline summary headings"),
    item("2 columns", t("command.columns2"), <Columns2 size={16} />, (e, r) => del(e, r).insertColumns(2).run(), "columns side layout"),
    item("3 columns", t("command.columns3"), <Columns3 size={16} />, (e, r) => del(e, r).insertColumns(3).run(), "columns side layout"),
    item(
      "Tabs",
      t("command.tabsBlock"),
      <PanelTop size={16} />,
      (e, r) => del(e, r).insertTabsBlock().run(),
      "tab tabs sections layout onglet onglets registerkarte reiter pestaña pestañas scheda schede",
    ),
    item("Code", t("command.code"), <Code size={16} />, (e, r) => del(e, r).toggleCodeBlock().run(), "codeblock"),
    item(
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
    item(
      "Equation",
      t("command.equation"),
      <Sigma size={16} />,
      (e, r) => del(e, r).insertMathBlock().run(),
      "math maths latex formula formule katex équation tex",
    ),
    item(
      "Inline equation",
      t("command.inlineEquation"),
      <Radical size={16} />,
      (e, r) => del(e, r).insertMathInline().run(),
      "math maths latex formula formule katex équation tex inline ligne",
    ),
    item("Table", t("command.table"), <Table size={16} />, (e, r) => del(e, r).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(), "grid"),
    item("Divider", t("command.divider"), <Minus size={16} />, (e, r) => del(e, r).setHorizontalRule().run(), "hr separator"),
    item(
      "Image",
      t("command.image"),
      <ImageIcon size={16} />,
      async (e, r) => {
        del(e, r).run();
        await insertFiles(e, ctx.pageId, () => pickFiles("image/*"));
      },
      "photo picture img",
    ),
    item(
      "File",
      t("command.file"),
      <Paperclip size={16} />,
      async (e, r) => {
        del(e, r).run();
        await insertFiles(e, ctx.pageId, () => pickFiles("*/*"));
      },
      "pdf attachment upload",
    ),
    item(
      "Page",
      t("command.page"),
      <FileText size={16} />,
      async (e, r) => {
        del(e, r).run();
        const res = await api<{ page: PageSummary }>("/pages", {
          method: "POST",
          body: { workspaceId: ctx.workspaceId, parentId: ctx.pageId, title: "", linkInParent: false },
        });
        e.chain().focus().insertPageLink({ pageId: res.page.id, title: "" }).run();
        ctx.onPageCreated();
      },
      "subpage",
    ),
    item(
      "Database",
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
    item(
      "Linked view",
      t("command.linkedView"),
      <Link2 size={16} />,
      (e, r) => del(e, r).insertLinkedView().run(),
      "linked database view existing filtered vue liée base existante filtrée lien",
    ),
    item(
      "Synced block",
      t("command.synced"),
      <RefreshCw size={16} />,
      (e, r) => del(e, r).insertSyncedBlock().run(),
      "synced sync bloc synchronisé synchroniser copie partagé shared reuse réutiliser",
    ),
    item(
      "Button",
      t("command.button"),
      <MousePointerClick size={16} />,
      (e, r) => del(e, r).insertButton().run(),
      "action automation form webhook bouton formulaire",
    ),
    item(
      "Drawing",
      t("command.drawing"),
      <Brush size={16} />,
      (e, r) => del(e, r).insertDrawing().run(),
      "dessin draw sketch croquis whiteboard tableau blanc canvas miro pen stylo",
    ),
    item(
      "Link",
      t("command.webLink"),
      <Link size={16} />,
      (e, r) => {
        del(e, r).run();
        openLinkEditor(e, { kind: "insert", pos: e.state.selection.from });
      },
      "url web address href lien adresse chip bookmark",
    ),
    item(
      "Link cards",
      t("command.linkCards"),
      <LayoutGrid size={16} />,
      (e, r) => {
        del(e, r).run();
        openLinkEditor(e, { kind: "insert", pos: e.state.selection.from, style: "card" });
      },
      "bookmark card gallery url web preview lien carte signet galerie aperçu",
    ),
    item(
      "Video",
      t("command.video"),
      <Film size={16} />,
      (e, r) => del(e, r).insertVideo().run(),
      "vidéo youtube vimeo dailymotion loom peertube twitch embed intégrer film movie mp4",
    ),
    item("Calendar", t("command.calendar"), <CalendarDays size={16} />, (e, r) => del(e, r).insertCalendar().run(), "agenda events dates ical"),
    item("Recent pages", t("command.recentPages"), <Clock size={16} />, (e, r) => del(e, r).insertWidget("recentPages").run(), "widget visited history home"),
    item("Favorites", t("command.favoritesList"), <Star size={16} />, (e, r) => del(e, r).insertWidget("favoritesList").run(), "widget starred home"),
    item(
      "Tasks",
      t("command.tasksList"),
      <ListChecks size={16} />,
      (e, r) => del(e, r).insertWidget("tasksList").run(),
      "widget to-do todo checklist tâches home",
    ),
    item(
      "Upcoming events",
      t("command.upcomingEvents"),
      <CalendarClock size={16} />,
      (e, r) => del(e, r).insertWidget("upcomingEvents").run(),
      "widget agenda next home",
    ),
    item(
      "Database rows",
      t("command.databaseRows"),
      <ListChecks size={16} />,
      (e, r) => del(e, r).insertWidget("databaseRows").run(),
      "widget todo tasks list home",
    ),
    item(
      "Chart",
      t("command.chart"),
      <BarChart3 size={16} />,
      (e, r) => del(e, r).insertWidget("chart").run(),
      "widget graph graphique diagramme stats bar pie donut",
    ),
    item(
      "Progress bar",
      t("command.progressBar"),
      <Gauge size={16} />,
      (e, r) => del(e, r).insertWidget("progressBar").run(),
      "widget progression goal objectif year année",
    ),
    item(
      "Countdown",
      t("command.countdown"),
      <Hourglass size={16} />,
      (e, r) => del(e, r).insertWidget("countdown").run(),
      "widget compte rebours deadline timer",
    ),
    item("Pomodoro", t("command.pomodoro"), <Timer size={16} />, (e, r) => del(e, r).insertWidget("pomodoro").run(), "widget minuteur focus timer"),
    item(
      "Habit tracker",
      t("command.habitTracker"),
      <Grid3x3 size={16} />,
      (e, r) => del(e, r).insertWidget("habitTracker").run(),
      "widget habitude streak suivi",
    ),
    item("Clock", t("command.clock"), <Clock3 size={16} />, (e, r) => del(e, r).insertWidget("clock").run(), "widget horloge heure time zone"),
    item("Weather", t("command.weather"), <CloudSun size={16} />, (e, r) => del(e, r).insertWidget("weather").run(), "widget météo meteo forecast"),
    item(
      "Quote of the day",
      t("command.quoteOfDay"),
      <MessageSquareQuote size={16} />,
      (e, r) => del(e, r).insertWidget("quoteOfDay").run(),
      "widget citation jour daily",
    ),
    item(
      "Carousel",
      t("command.carousel"),
      <Images size={16} />,
      (e, r) => del(e, r).insertWidget("imageCarousel").run(),
      "widget carrousel diaporama slideshow gallery images",
    ),
    item("Link to page", t("command.link"), <Link2 size={16} />, (e, r) => del(e, r).insertContent("@").run(), "mention"),
  ];
  const contributions = () => {
    if (ctx.pluginCanWrite && !ctx.pluginCanWrite()) return [];
    const workspace = ctx.workspaceId || authorizedPageWorkspace(ctx.pageId) || null;
    return [
      // Other places to pick files from (cloud drives…), from plugins (before their blocks: "/nextcloud" picks files, "/nextcloud link" a link block).
      ...fileSources(workspace, ctx.pageId).map((source) =>
        item(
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
      // Blocks of enabled plugins.
      ...ctx.plugins
        .filter((p) => p.enabled)
        .flatMap((p) => {
          const current = capturePluginAccess(p.id, workspace, ctx.pageId);
          if (!current()) return [];
          return p.blocks.map((b) =>
            item(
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
    // Typing on past a non-matching command closes the menu.
    if (q.length > 25) return [];
    // Searched in English and in the user's language. "/heading1" and "/heading 1" both match "Heading 1".
    const compact = q.replace(/[\s-]/g, "");
    const found = [...all, ...contributions()].filter(
      (i) => !omit.has(i.title) && (norm(`${i.title} ${i.hint} ${i.keywords}`).includes(q) || norm(`${i.title}|${i.hint}`).replace(/[\s-]/g, "").includes(compact)),
    );
    // Names starting with what was typed come first: "/2 col" puts "2 columns" before "Toggle heading 2".
    const starts = (i: (typeof all)[number]) => norm(i.title).startsWith(q) || norm(i.hint ?? "").startsWith(q);
    return [...found.filter(starts), ...found.filter((i) => !starts(i))];
  };
}

function pageItem(page: PageSummary | SearchResult, hint = "") {
  return item(pageTitle(page.title), hint, <PageGlyph icon={page.icon} kind={page.kind} pageType={page.pageType} size={16} />, (e, r) =>
    e.chain().focus().deleteRange(r).insertPageLink({ pageId: page.id, title: page.title }).run(),
  );
}

/** Only take rows from a fresh permission-checked search, never from a cached database or share. */
export function mentionRowItems(ctx: CommandContext) {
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
      if (!words.every((word) => title.includes(word))) continue;
      seen.add(row.id);
      (title === normalized ? exact : partial).push(row);
    }
    return [...exact, ...partial].slice(0, 6).map((row) => pageItem(row, row.path.at(-1) ?? t("search.kind.row")));
  };
}

/** "@": pages to link to, and dates written in words ("@tomorrow 9am", "@rappel vendredi"). */
export function mentionItems(ctx: CommandContext) {
  return ({ query }: { query: string }) => {
    const q = norm(query);
    const pages = ctx
      .linkablePages()
      .filter((p) => p.kind !== "row" && p.id !== ctx.pageId && norm(pageTitle(p.title)).includes(q))
      .slice(0, 12)
      .map((p) => pageItem(p));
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
    const people = ctx
      .people()
      .filter((u) => norm(u.name).includes(q) || norm(u.email).startsWith(q))
      .slice(0, q ? 5 : 3)
      .map((u) =>
        item(u.name, t("editor.people"), <Avatar name={u.name} url={u.avatarUrl} size={18} />, (e, r) =>
          e.chain().focus().deleteRange(r).insertUserMention({ userId: u.id, name: u.name, by: ctx.userId }).run(),
        ),
      );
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
