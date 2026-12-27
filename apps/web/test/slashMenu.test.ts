import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCALES, setLocaleResolver, type ClientPluginInfo, type Locale } from "@nibloft/shared";
import { afterAll, describe, expect, it, vi } from "vitest";
import { NOT_IN_SYNCED_BLOCK, slashItems } from "../src/editor/commands";

// Parts of the editor the menu only needs once an entry is chosen; they expect a browser.
vi.mock("../src/editor/LinkEditor", () => ({ openLinkEditor: () => {} }));
vi.mock("../src/editor/upload", () => ({ insertFiles: () => {}, insertUploaded: () => {}, pickFiles: () => {} }));
vi.mock("../src/components/Avatar", () => ({ Avatar: () => null }));
vi.mock("../src/plugins/registry", () => ({ capturePluginAccess: () => () => true, fileSources: () => [] }));

/** The bundled plugins' blocks, as the server describes them to a person who reads `locale`. */
function plugins(locale: Locale) {
  const dir = join(__dirname, "../../server/plugins");
  const text = (value: string | Record<string, string>) => (typeof value === "string" ? value : (value[locale] ?? value.en));
  return readdirSync(dir).map((folder) => {
    const manifest = JSON.parse(readFileSync(join(dir, folder, "manifest.json"), "utf8"));
    const blocks = (manifest.blocks ?? []).map((b: Record<string, string>) => ({
      ...b,
      title: text(b.title!),
      description: text(b.description!),
      keywords: text(b.keywords ?? ""),
    }));
    return { id: manifest.id, name: text(manifest.name), enabled: true, blocks } as unknown as ClientPluginInfo;
  });
}

function menu(locale: Locale, omit?: ReadonlySet<string>) {
  setLocaleResolver(() => locale);
  const items = slashItems(
    { pageId: "p", workspaceId: "w", plugins: plugins(locale), onPageCreated: () => {}, linkablePages: () => [], userId: null, people: () => [] },
    omit,
  );
  return (query: string) => items({ query }) as { id: string; title: string; hint?: string }[];
}

afterAll(() => setLocaleResolver(() => "en"));

// What Enter inserts after an English name, in every language. These are the menu's answers from before its names were translated.
const ENGLISH: Record<string, string> = {
  text: "text",
  heading: "h1",
  "heading 1": "h1",
  "heading 2": "h2",
  "heading 3": "h3",
  heading1: "h1",
  h1: "h1",
  h2: "h2",
  h3: "h3",
  "bullet list": "bulletList",
  "numbered list": "numberedList",
  "to-do list": "todoList",
  todo: "todoList",
  quote: "quote",
  callout: "callout",
  toggle: "toggle",
  "toggle heading 1": "toggleH1",
  "toggle heading 2": "toggleH2",
  "toggle heading 3": "toggleH3",
  "table of contents": "toc",
  "2 columns": "columns2",
  "2 col": "columns2",
  "3 columns": "columns3",
  tabs: "tabs",
  code: "code",
  mermaid: "mermaid",
  equation: "equation",
  "inline equation": "inlineEquation",
  table: "toc",
  divider: "divider",
  image: "image",
  file: "file",
  page: "page",
  database: "database",
  "linked view": "linkedView",
  "synced block": "syncedBlock",
  button: "button",
  drawing: "drawing",
  "link cards": "linkCards",
  video: "video",
  calendar: "calendar",
  "recent pages": "recentPages",
  favorites: "favorites",
  tasks: "tasks",
  "upcoming events": "upcomingEvents",
  "database rows": "databaseRows",
  chart: "chart",
  "progress bar": "progressBar",
  countdown: "countdown",
  pomodoro: "pomodoro",
  "habit tracker": "habitTracker",
  clock: "clock",
  weather: "weather",
  "quote of the day": "quoteOfDay",
  carousel: "carousel",
  "link to page": "pageLink",
  embed: "plugin:embed:embed",
};

// "link" starts a description too, so its first entry has always depended on the language.
const LINK: Record<Locale, string> = { en: "toc", fr: "linkedView", de: "toc", es: "linkedView", it: "toc" };

// Words of each language, among them the names shown.
const TRANSLATED: Record<Locale, Record<string, string>> = {
  en: {
    "bulleted list": "bulletList",
    "image carousel": "carousel",
    "recently visited pages": "recentPages",
    map: "plugin:map:map",
    "google calendar": "plugin:google_calendar:sync",
    "test run": "plugin:qa:run",
  },
  fr: {
    texte: "text",
    titre: "h1",
    "titre 2": "h2",
    "liste de tâches": "todoList",
    citation: "quote",
    "table des matières": "toc",
    tableau: "table",
    "base de données": "database",
    lien: "link",
    "cartes de liens": "linkCards",
    "lien vers une page": "pageLink",
    carte: "plugin:map:map",
    intégration: "plugin:embed:embed",
  },
  de: {
    überschrift: "h1",
    "überschrift 2": "h2",
    "aufklappbare überschrift 1": "toggleH1",
    aufzählung: "bulletList",
    aufgabenliste: "todoList",
    inhaltsverzeichnis: "toc",
    tabelle: "table",
    trennlinie: "divider",
    seite: "page",
    datenbank: "database",
    "synchronisierter block": "syncedBlock",
    linkkarten: "linkCards",
    "link zu einer seite": "pageLink",
    karte: "plugin:map:map",
    einbettung: "plugin:embed:embed",
  },
  es: {
    título: "h1",
    "lista de tareas": "todoList",
    cita: "quote",
    tabla: "table",
    página: "page",
    "base de datos": "database",
    enlace: "link",
    "tarjetas de enlace": "linkCards",
    "páginas visitadas recientemente": "recentPages",
    mapa: "plugin:map:map",
  },
  it: {
    testo: "text",
    titolo: "h1",
    elenco: "bulletList",
    citazione: "quote",
    tabella: "table",
    pagina: "page",
    schede: "tabs",
    "schede di link": "linkCards",
    "link a una pagina": "pageLink",
    mappa: "plugin:map:map",
  },
};

describe.each(LOCALES)('the "/" menu in %s', (locale) => {
  const first = (words: Record<string, string>) => {
    const search = menu(locale);
    return Object.fromEntries(Object.keys(words).map((typed) => [typed, search(typed)[0]?.id]));
  };

  it("inserts the same block as before after an English name", () => {
    const words = { ...ENGLISH, link: LINK[locale] };
    expect(first(words)).toEqual(words);
  });

  it("finds blocks by the words of the language", () => {
    expect(first(TRANSLATED[locale])).toEqual(TRANSLATED[locale]);
  });

  it("finds every command by the name it shows, and doesn't repeat that name below it", () => {
    const search = menu(locale);
    const all = search("");
    expect(all.filter((item) => !search(item.title).some((found) => found.id === item.id))).toEqual([]);
    expect(all.filter((item) => item.hint === item.title)).toEqual([]);
    expect(new Set(all.map((item) => item.title)).size).toBe(all.length);
  });

  it("leaves out inside a synced block the commands named for that, which all exist", () => {
    const ids = menu(locale)("").map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...NOT_IN_SYNCED_BLOCK].filter((id) => !ids.includes(id))).toEqual([]);
    expect(menu(locale, NOT_IN_SYNCED_BLOCK)("").map((item) => item.id)).toEqual(ids.filter((id) => !NOT_IN_SYNCED_BLOCK.has(id)));
  });
});
