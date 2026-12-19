import { LOCALES, localeLabel, type Locale, type t as translate } from "./i18n/index.js";
import { atLeast, type PageRole } from "./pages.js";
import type { OPTIONAL_PAGE_TYPES } from "./page-types.js";
import type { WorkspaceSummary } from "./workspaces.js";

type Translate = typeof translate;
type TypedCreation = (typeof OPTIONAL_PAGE_TYPES)[number];
export type ActionSection = "page" | "create" | "go" | "settings";
export const actionSections: readonly ActionSection[] = ["page", "create", "go", "settings"];
export type PaletteAction = {
  id: string;
  section: ActionSection;
  title: () => string;
  keywords?: () => string;
  when?: () => boolean;
  type?: TypedCreation;
  workspace?: string;
  path?: string;
  shortcut?: string;
};

const typeLabel = (t: Translate, type: TypedCreation) => t(`pageType.${type}`);

export function appPalette(
  t: Translate,
  options: {
    workspaces: readonly Pick<WorkspaceSummary, "id" | "role" | "name">[];
    here?: string;
    types: readonly TypedCreation[];
    role?: "admin" | "member" | "guest";
    /** Only clients with a gallery host opt in. */
    gallery?: boolean;
    wide: () => boolean;
    tabs: () => boolean;
    locale: () => Locale;
  },
) {
  const { workspaces, here, types, role, wide, tabs, locale } = options;
  const guest = role === "guest";
  const spaces = workspaces.filter(({ role }) => role === "owner" || role === "editor").sort((a, b) => Number(b.id === here) - Number(a.id === here));
  const actions: PaletteAction[] = [];
  const create = t("palette.kwCreate");
  spaces.forEach((w, index) => {
    const space = w.name;
    actions.push({
      id: index === 0 ? "page.new" : `page.new:${w.id}`,
      workspace: w.id,
      section: "create",
      title: () => (index === 0 ? t("page.new") : t("palette.newPageIn", { space })),
      keywords: () => `${create} ${space}`,
    });
    for (const type of types)
      actions.push({
        id: `page.new:${w.id}:${type}`,
        workspace: w.id,
        type,
        section: "create",
        title: () => t("typedCreate.paletteTop", { type: typeLabel(t, type), space }),
        keywords: () => `${create} ${space} ${type === "file" ? t("typedCreate.file") : typeLabel(t, type)}`,
      });
  });
  spaces.forEach((w, index) => {
    const space = w.name;
    actions.push({
      id: index === 0 ? "database.new" : `database.new:${w.id}`,
      workspace: w.id,
      section: "create",
      title: () => (index === 0 ? t("palette.newDatabase") : t("palette.newDatabaseIn", { space })),
      keywords: () => `${create} ${space} table`,
    });
  });
  if (options.gallery && (role === "admin" || role === "member"))
    actions.push({ id: "gallery", title: () => t("gallery.title"), keywords: () => `${create} ${t("gallery.keywords")}`, section: "create" });
  if (!guest)
    actions.push(
      { id: "capture", title: () => t("capture.capture"), keywords: () => t("palette.kwCapture"), section: "create" },
      { id: "space.new", title: () => t("workspace.new"), keywords: () => create, section: "create" },
    );
  const go = (id: string, path: string, label: Parameters<Translate>[0], when?: () => boolean): PaletteAction => ({
    id: `go:${id}`,
    path,
    title: () => t("palette.goTo", { place: t(label) }),
    keywords: () => t("palette.kwGo"),
    section: "go",
    when,
  });
  actions.push(
    go("home", "/", "home.title"),
    go("reminders", "/reminders", "reminders.title"),
    go("tasks", "/tasks", "tasks.title", () => !guest),
    go("library", "/pages", "library.title", () => !guest),
    go("graph", "/graph", "graph.title", () => !guest),
    go("trash", "/trash", "trash.title", () => !guest),
    go("account", "/account", "account.title"),
    go("admin", "/admin", "admin.title", () => role === "admin"),
    { id: "tour", title: () => t("tour.paletteAction"), keywords: () => t("tour.paletteKeywords"), section: "go", when: () => !guest },
    {
      id: "setup-assistant",
      title: () => t("setupWizard.paletteAction"),
      keywords: () => t("setupWizard.paletteKeywords"),
      section: "go",
      when: () => role === "admin",
    },
  );
  const themes = { light: "account.themeLight", dark: "account.themeDark", system: "account.themeSystem" } as const;
  for (const [choice, label] of Object.entries(themes))
    actions.push({
      id: `theme:${choice}`,
      title: () => t("palette.theme", { theme: t(label) }),
      keywords: () => t("palette.kwTheme"),
      section: "settings",
    });
  actions.push({
    id: "tabs:toggle",
    title: () => t(tabs() ? "palette.tabsHide" : "palette.tabsShow"),
    keywords: () => `${t("tabs.label")} ${t("account.appearance")}`,
    section: "settings",
    when: wide,
  });
  for (const target of LOCALES)
    actions.push({
      id: `language:${target}`,
      title: () => t("palette.language", { language: localeLabel(target) }),
      keywords: () => `${t("palette.kwLanguage")} language langue`,
      section: "settings",
      when: () => target !== locale(),
    });
  return actions;
}

export type PalettePage = {
  role: PageRole;
  kind: "page" | "database" | "row" | "block";
  pageType?: string | null;
  home?: boolean;
  locked?: boolean;
  fullWidth?: boolean;
};

export function canTrashFromPage(page: PalettePage) {
  return page.role === "full" && !page.home;
}

export function documentPalette(t: Translate, page: PalettePage, options: { starred: boolean; types: readonly TypedCreation[]; documentBody: boolean }) {
  const { starred, types, documentBody } = options;
  const canWrite = atLeast(page.role, "editor");
  const canAdd = canWrite && page.kind === "page" && (page.pageType ?? "document") === "document";
  const organisable = canWrite && page.kind !== "row" && !page.home;
  const actions: PaletteAction[] = [
    { id: "page:subpage", title: () => t("tree.addSubpage"), keywords: () => `${t("palette.kwCreate")} ${t("page.new")}`, section: "page", when: () => canAdd },
    ...types.map((type): PaletteAction => ({
      id: `page:subpage:${type}`,
      type,
      title: () => t("typedCreate.paletteChild", { type: typeLabel(t, type) }),
      keywords: () => `${t("palette.kwCreate")} ${t("tree.addSubpage")}`,
      section: "page",
      when: () => canAdd,
    })),
    { id: "page:share", title: () => t("share.button"), keywords: () => t("palette.kwShare"), section: "page", when: () => page.role === "full" && !page.home },
    {
      id: "page:favorite",
      title: () => t(starred ? "favorites.remove" : "favorites.add"),
      keywords: () => "favorite favori star",
      section: "page",
      when: () => !page.home,
    },
    { id: "page:comments", title: () => t("palette.comments"), keywords: () => t("comments.title"), section: "page", when: () => page.kind !== "database" },
    { id: "page:history", title: () => t("history.title"), keywords: () => t("palette.kwHistory"), section: "page", when: () => documentBody },
    {
      id: "page:lock",
      title: () =>
        page.kind === "database" ? t(page.locked ? "lock.unlockDatabase" : "lock.lockDatabase") : t(page.locked ? "lock.unlockPage" : "lock.lockPage"),
      keywords: () => t("lock.keywords"),
      section: "page",
      when: () => canWrite && !page.home,
    },
    {
      id: "page:full-width",
      title: () => t(page.fullWidth ? "palette.fullWidthOff" : "palette.fullWidthOn"),
      keywords: () => t("page.fullWidth"),
      section: "page",
      when: () => canWrite,
    },
    { id: "page:duplicate", title: () => t("page.duplicate"), keywords: () => "copy copie", section: "page", when: () => organisable },
    { id: "page:move", title: () => t("page.moveTo"), section: "page", when: () => organisable },
    { id: "page:copy-link", title: () => t("page.copyLink"), keywords: () => "url", section: "page" },
    { id: "page:export", title: () => t("page.exportMarkdown"), keywords: () => "download télécharger zip", section: "page" },
    { id: "page:print", title: () => t("page.print"), keywords: () => "pdf print imprimer", section: "page" },
  ];
  return actions;
}

export function surfacePalette(
  t: Translate,
  page: PalettePage,
  { starred, focus, original }: { starred: boolean; focus: boolean; original: boolean },
): PaletteAction[] {
  return [
    { id: "page:favorite", title: () => t(starred ? "favorites.remove" : "favorites.add"), section: "page" },
    { id: "page:share", title: () => t("share.button"), section: "page", when: () => page.role === "full" && !focus },
    { id: "page:comments", title: () => t("comments.title"), section: "page", when: () => !focus },
    { id: "page:copy-link", title: () => t("page.copyLink"), section: "page" },
    { id: "page:print", title: () => t("pageType.printOriginal"), section: "page", when: () => original },
  ];
}

export function readerPalette(t: Translate, mod: string): PaletteAction[] {
  const items = [
    ["find", "reader.find", `${mod}F`],
    ["fitWidth", "reader.fitWidth", "0"],
    ["fitPage", "reader.fitPage"],
    ["zoomIn", "reader.zoomIn", "+"],
    ["zoomOut", "reader.zoomOut", "−"],
    ["next", "reader.nextPage", "→"],
    ["previous", "reader.previousPage", "←"],
    ["highlight", "reader.highlightSelection", "H"],
    ["panel", "reader.panel"],
  ] as const;
  return items.map(([id, label, shortcut]) => ({ id: `reader:${id}`, title: () => t(label), shortcut, section: "page" }));
}

export function splitPalette(
  t: Translate,
  {
    shown,
    canOpen,
    closeKey,
    switchKey,
  }: {
    shown: boolean;
    canOpen: boolean;
    closeKey: string;
    switchKey: string;
  },
): PaletteAction[] {
  const keywords = () => t("split.keywords");
  return [
    { id: "split:open", title: () => t("split.openCurrent"), keywords, section: "go", shortcut: shown ? undefined : closeKey, when: () => canOpen },
    { id: "split:close", title: () => t("split.close"), keywords, section: "go", shortcut: closeKey, when: () => shown },
    { id: "split:focus", title: () => t("split.focusOther"), keywords, section: "go", shortcut: switchKey, when: () => shown },
    { id: "split:pin", title: () => t("split.pinCurrent"), keywords, section: "go", when: () => shown },
  ];
}

/** Lower case, without accents: "Créer" is found by "creer". */
export const normalize = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase();

/**
 * The actions that match what was typed: every word must be found in the title or the keywords. Those whose
 * title starts with the words come first, and among equals the most recently used.
 */
export function matchActions<T extends Pick<PaletteAction, "id" | "title" | "keywords">>(
  actions: readonly T[],
  query: string,
  recent: readonly string[] = [],
): T[] {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  const rank = (a: T) => {
    const i = recent.indexOf(a.id);
    return i === -1 ? recent.length : i;
  };
  if (!words.length) {
    // Nothing typed: the most recent first, then in their usual order.
    return actions
      .map((a, i) => ({ a, i }))
      .sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i)
      .map((x) => x.a);
  }
  const scored: { a: T; score: number; i: number }[] = [];
  actions.forEach((a, i) => {
    const title = normalize(a.title());
    const haystack = `${title} ${normalize(a.keywords?.() ?? "")}`;
    if (!words.every((w) => haystack.includes(w))) return;
    const titleWords = title.split(/[\s/,.:()«»"']+/);
    let score = 0;
    if (title.startsWith(words.join(" "))) score += 4;
    for (const w of words) {
      if (titleWords.some((tw) => tw.startsWith(w))) score += 2;
      else if (title.includes(w)) score += 1;
    }
    scored.push({ a, score, i });
  });
  return scored.sort((x, y) => y.score - x.score || rank(x.a) - rank(y.a) || x.i - y.i).map((x) => x.a);
}
