import { fileURLToPath } from "node:url";
import { CATALOGUES, completion, LOCALES, type Catalogue } from "@nibloft/shared";
import { build, type Rolldown } from "vite";
import { beforeAll, describe, expect, it } from "vitest";

type Chunk = Rolldown.OutputChunk;
let chunks: Chunk[];
/** The files a browser needs before a part of the app can run. */
let withImports: (chunk: Chunk) => Set<Chunk>;
let start: Set<Chunk>;

beforeAll(async () => {
  const result = await build({
    root: fileURLToPath(new URL("../", import.meta.url)),
    logLevel: "silent",
    publicDir: false,
    build: { write: false, minify: false },
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a web build with one output");
  chunks = result.output.flatMap((file) => (file.type === "chunk" ? [file] : []));
  withImports = (chunk) => {
    const found = new Set([chunk]);
    for (const { imports } of found) for (const other of chunks) if (imports.includes(other.fileName)) found.add(other);
    return found;
  };
  start = withImports(chunks.find((chunk) => chunk.isEntry)!);
}, 120_000);

const has = (files: Iterable<Chunk>, module: RegExp) => [...files].some((chunk) => chunk.moduleIds.some((id) => module.test(id)));

describe("the built app", () => {
  it("starts with English alone, has the other languages apart, and knows how complete each is", () => {
    const code = [...start].map((chunk) => chunk.code.replace(/\s/g, "")).join("");
    const text = (catalogue: Catalogue) => JSON.stringify(catalogue["offline.screenFailed"]);
    expect(code.includes(text(CATALOGUES.en).replace(/\s/g, ""))).toBe(true);
    for (const locale of LOCALES.filter((l) => l !== "en")) {
      expect(code.includes(text(CATALOGUES[locale]).replace(/\s/g, "")), locale).toBe(false);
      expect(
        chunks.filter((chunk) => chunk.code.includes(text(CATALOGUES[locale]))),
        locale,
      ).toHaveLength(1);
      expect(code.includes(`["${locale}",${completion(locale)}]`), locale).toBe(true);
    }
  });

  it("keeps what comes with a module out of every other part", () => {
    for (const module of [/\/pages\/GraphPage\.tsx$/, /\/components\/NotionImport\.tsx$/]) {
      const own = chunks.filter((chunk) => has([chunk], module));
      expect(own).toHaveLength(1);
      expect(chunks.filter((chunk) => chunk !== own[0] && has(withImports(chunk), module))).toEqual([]);
    }
  });

  it("gives each drawing its own code, and not the other's", () => {
    const own = { NotebookSurface: /\/surface\/notebook\//, WhiteboardSurface: /\/surface\/whiteboard\// };
    for (const [page, code] of Object.entries(own)) {
      const needed = withImports(chunks.find((chunk) => has([chunk], new RegExp(`/page-types/${page}\\.tsx$`)))!);
      for (const other of Object.values(own)) expect(has(needed, other), `${page} ${other}`).toBe(other === code);
    }
    const app = chunks.find((chunk) => has([chunk], /\/apps\/web\/src\/places\.ts$/))!;
    expect(has(withImports(app), /\/surface\/(notebook|whiteboard)\/|\/page-types\/SyncedSurface\.tsx$/)).toBe(false);
  });

  it("gives a public drawing or PDF nothing of the signed-in app", () => {
    for (const page of ["PublicPage", "PublicNotebookSurface", "PublicWhiteboardSurface", "PublicFileSurface"]) {
      const needed = withImports(chunks.find((chunk) => has([chunk], new RegExp(`/${page}\\.tsx$`)))!);
      expect(has(needed, /\/src\/(places\.ts|dialogs\.ts|page-types\/(SurfaceFrame|SyncedSurface)\.tsx|components\/AppShell\.tsx)$/), page).toBe(false);
    }
  });

  it("keeps the libraries in files that only change with them", () => {
    const libraries = ["libraries", "editor-libraries"].map((name) => chunks.find((chunk) => chunk.name === name)!);
    expect(has([libraries[0]!], /\/react-dom\//)).toBe(true);
    expect(has([libraries[1]!], /\/prosemirror-view\//)).toBe(true);
    // A file's name also changes with the names of the files it loads.
    const files = [...new Set(libraries.flatMap((chunk) => [...withImports(chunk)]))];
    expect(files.flatMap((chunk) => chunk.moduleIds).filter((id) => !id.includes("/node_modules/") || id.includes("/lucide-react/"))).toEqual([
      "\0rolldown/runtime.js",
    ]);
  });

  it("has one KaTeX, for the formulas and for those in diagrams", () => {
    const copies = chunks.filter((chunk) => has([chunk], /\/katex\/dist\/katex\.m?js$/));
    expect(
      copies,
      "KaTeX is in the build more than once. Set `katex` in apps/web/package.json to a version Mermaid takes too (`pnpm --filter @nibloft/web why katex`). " +
        "If the newer one fixes a security problem, keep it and change this test: a second copy only costs about 63 kB.",
    ).toHaveLength(1);
  });

  it("has the dialogs in a file of their own", () => {
    const own = chunks.filter((chunk) => has([chunk], /\/components\/(SearchDialog|ShareDialog|HistoryDialog|TemplateGallery|OnboardingTour)\.tsx$/));
    expect(own).toHaveLength(1);
    const app = chunks.find(({ moduleIds }) => moduleIds.some((id) => id.endsWith("/apps/web/src/places.ts")))!;
    expect(has(withImports(app), /\/components\/(FileImport|PrintDialog|WhatsNew)\.tsx$/)).toBe(false);
    expect(withImports(app).has(own[0]!)).toBe(false);
  });

  it("loads a database's small settings ahead with the dialogs, so that they open without a connection", () => {
    const dialogs = chunks.find((chunk) => has([chunk], /\/components\/SearchDialog\.tsx$/))!;
    for (const module of [/\/database\/(MoveCard|LinkItem)\.tsx$/, /\/database\/NumberPer\.tsx$/, /\/database\/RelatedGroupsSetting\.tsx$/]) {
      expect(has([dialogs], module), String(module)).toBe(true);
    }
  });

  it("opens a page without what only a few menus need: the reading of formulas, a column's settings, the editors of buttons and automations", () => {
    const late = [
      /\/shared\/src\/formula(-pattern(-syntax)?)?\.ts$/,
      /\/database\/(PropertyMenu|OptionConditions|Automations)\.tsx$/,
      /\/buttons\/ButtonEditor\.tsx$/,
    ];
    const dialogs = chunks.find((chunk) => has([chunk], /\/components\/SearchDialog\.tsx$/))!;
    for (const part of ["places.ts", "pages/PublicPage.tsx"]) {
      const needed = withImports(chunks.find(({ moduleIds }) => moduleIds.some((id) => id.endsWith(`/apps/web/src/${part}`)))!);
      for (const module of late) expect(has(needed, module), `${part} ${module}`).toBe(false);
    }
    for (const module of late) expect(has([dialogs], module), String(module)).toBe(true);
  });

  it("takes of the shared package only what is used, where it is used", () => {
    // For the server and the iPad alone.
    expect(has(chunks, /\/shared\/src\/mobile-(commands|database|personal)\.ts$/)).toBe(false);
    // For the editor, and for administration.
    expect(has(start, /\/shared\/src\/(drawing|palette|annotations|video|backups|mail)\.ts$/)).toBe(false);
  });

  it("shows comments without the editor for them, and shows formatting only when a comment has some", () => {
    const parts = [/\/comments\/CommentEditor\.tsx$/, /\/comments\/FormattedComment\.tsx$/, /\/shared\/src\/comment-format\.ts$/];
    const app = chunks.find(({ moduleIds }) => moduleIds.some((id) => id.endsWith("/apps/web/src/places.ts")))!;
    for (const part of parts) expect(has(withImports(app), part), String(part)).toBe(false);
    const shown = withImports(chunks.find((chunk) => has([chunk], parts[1]!))!);
    expect(has(shown, parts[0]!)).toBe(false);
  });

  it("starts without the editor, and gets it and the signed-in app in a few files", () => {
    const editor = /prosemirror|@tiptap/;
    expect(has(start, editor)).toBe(false);
    for (const [part, files] of [
      ["places.ts", 3],
      ["pages/PublicPage.tsx", 2],
    ] as const) {
      const chunk = chunks.find(({ moduleIds }) => moduleIds.some((id) => id.endsWith(`/apps/web/src/${part}`)))!;
      const needed = [...withImports(chunk)].filter((other) => !start.has(other));
      expect(has(needed, editor), part).toBe(true);
      expect(needed.length, part).toBeLessThanOrEqual(files);
    }
  });
});
