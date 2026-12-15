import { isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { tIn } from "../../../src/reuse/i18n";
import { DocumentBlock } from "../../../src/document/read/blocks";
import { readBlocks, type ReadBlock } from "../../../src/document/read/model";
import { ReaderContext, type Reader } from "../../../src/document/read/Prose";
import { everyBlockJson, ids } from "./fixture";

const { contexts, setters } = vi.hoisted(() => ({ contexts: new Map<unknown, unknown>(), setters: [] as unknown[] }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    // Layout widths start at 0 until measured; the test draws as if the pane were 700 points wide.
    useState: (initial: unknown) => {
      const value = typeof initial === "function" ? (initial as () => unknown)() : initial;
      const setter = vi.fn();
      setters.push(setter);
      return [value === 0 ? 700 : value, setter];
    },
    useContext: (context: { _currentValue?: unknown }) => (contexts.has(context) ? contexts.get(context) : context._currentValue),
  };
});
vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: vi.fn() },
  Image: "Image",
  Linking: { openURL: vi.fn(async () => undefined) },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.5, absoluteFill: {} },
}));
vi.mock("../../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({}), useAccountPreferences: () => ({}) }));
vi.mock("../../../src/plugins/fallback/BrowserHandoff", () => ({ BrowserHandoff: "BrowserHandoff" }));
vi.mock("../../../src/downloads/context", () => ({}));
vi.mock("../../../src/plugins/usePluginCatalog", () => ({}));

type Host = { type: string; props: Record<string, unknown>; children: (Host | string)[] };

/** Renders function components, memo and context providers down to host elements. */
function expand(node: ReactNode): (Host | string)[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expand);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  const { type, props } = node as { type: unknown; props: Record<string, unknown> & { children?: ReactNode } };
  if (typeof type === "string") return [{ type, props, children: expand(props.children) }];
  const tag = (type as { $$typeof?: symbol })?.$$typeof;
  if (tag === Symbol.for("react.memo")) return expand((type as { type: (p: unknown) => ReactNode }).type(props));
  if (tag === Symbol.for("react.context")) {
    const had = contexts.has(type);
    const previous = contexts.get(type);
    contexts.set(type, props.value);
    try {
      return expand(props.children);
    } finally {
      if (had) contexts.set(type, previous);
      else contexts.delete(type);
    }
  }
  if (typeof type === "function") return expand((type as (p: unknown) => ReactNode)(props));
  return expand(props.children);
}

const text = (nodes: (Host | string)[]): string => nodes.map((node) => (typeof node === "string" ? node : text(node.children))).join("");
const all = (nodes: (Host | string)[], match: (host: Host) => boolean): Host[] =>
  nodes.flatMap((node) => (typeof node === "string" ? [] : [...(match(node) ? [node] : []), ...all(node.children, match)]));

function render(blocks: readonly ReadBlock[], overrides: Partial<Reader> = {}) {
  const reader: Reader = {
    scheme: "light",
    t: (key, values) => tIn("en", key, values),
    locale: "en",
    pageId: "page",
    openPage: vi.fn(),
    images: new Map(),
    ...overrides,
  };
  contexts.set(ReaderContext, reader);
  try {
    return { reader, tree: blocks.flatMap((block) => expand(<DocumentBlock block={block} />)) };
  } finally {
    contexts.delete(ReaderContext);
  }
}

it("draws every block of the fixture with its text, roles and states", () => {
  const { tree, reader } = render(readBlocks(everyBlockJson()));
  const shown = text(tree);
  for (const line of [
    "Field notes",
    "bold",
    "inline code",
    "Reading list",
    "@Ada",
    "Second line after a break.",
    "Nested bullet",
    "3.",
    "4.",
    "Done to-do",
    "Nested to-do",
    "A quoted passage.",
    "🧭",
    "TypeScript",
    "console.log(greeting);",
    "The lake at dawn",
    "Status",
    "Visited",
    "Toggle summary",
    "Linked database",
    "Calendar",
  ]) {
    expect(shown).toContain(line);
  }
  // A toggle starts closed, as on the web, and opens locally.
  expect(shown).not.toContain("Hidden until opened.");
  const toggle = all(tree, (host) => host.props.accessibilityRole === "button" && host.props.accessibilityLabel === "Toggle summary")[0]!;
  expect(toggle.props.accessibilityState).toEqual({ expanded: false });

  expect(all(tree, (host) => host.props.accessibilityRole === "header").map((host) => text([host]))).toEqual(
    expect.arrayContaining(["Field notes", "Lists", "Quotes and callouts", "Name", "Status"]),
  );
  const checkboxes = all(tree, (host) => host.props.accessibilityRole === "checkbox");
  expect(checkboxes.map((host) => [host.props.accessibilityLabel, (host.props.accessibilityState as { checked: boolean }).checked])).toEqual([
    ["Done to-do", true],
    ["Open to-do", false],
    ["Nested to-do", false],
  ]);
  // Every paragraph is selectable for copying.
  expect(all(tree, (host) => host.type === "Text" && host.props.selectable === true).length).toBeGreaterThan(15);

  // The image is not downloaded: a labelled placeholder takes its place.
  const image = all(tree, (host) => host.props.accessibilityRole === "image")[0]!;
  expect(image.props.accessibilityLabel).toBe("A mountain lake. Image not downloaded yet");

  // A page link and the linked database open their pages.
  const link = all(tree, (host) => host.props.accessibilityRole === "link" && text([host]) === "Reading list")[0]!;
  (link.props.onPress as () => void)();
  expect(reader.openPage).toHaveBeenCalledWith(ids.page);
  const database = all(tree, (host) => host.type === "Pressable" && host.props.accessibilityLabel === "Linked database")[0]!;
  (database.props.onPress as () => void)();
  expect(reader.openPage).toHaveBeenCalledWith(ids.database);
  // The calendar can't open on iPad: its row offers the page on the web.
  expect(all(tree, (host) => host.type === "BrowserHandoff")).toHaveLength(1);
});

it("draws a downloaded image from its file", () => {
  const blocks = readBlocks(everyBlockJson()).filter((block) => block.kind === "image");
  const { tree } = render(blocks, { images: new Map([[ids.attachment, "/data/assets/lake.png"]]) });
  const image = all(tree, (host) => host.type === "Image")[0]!;
  expect(image.props.source).toEqual({ uri: "file:///data/assets/lake.png" });
  // The width set on the web, kept inside the page.
  const frame = all(tree, (host) => host.props.accessibilityRole === "image")[0]!;
  expect(frame.props.accessibilityLabel).toBe("A mountain lake");
  expect((frame.props.style as object[])[1]).toMatchObject({ width: 480 });
});

it("draws colours from the tokens in light and dark", () => {
  const blocks = readBlocks({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "red", marks: [{ type: "textColor", attrs: { color: "red" } }] }] }],
  });
  const colourOf = (scheme: "light" | "dark") => {
    const { tree } = render(blocks, { scheme });
    const span = all(tree, (host) => host.type === "Text" && text([host]) === "red" && !host.props.selectable)[0]!;
    return (span.props.style as { color: string }).color;
  };
  expect(colourOf("light")).toBe("#d44c47");
  expect(colourOf("dark")).toBe("#df5452");
});

it("resolves subpage links against the live catalog even when the downloaded blocks stay cached", () => {
  const blocks = readBlocks({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: ids.page, title: "" } }] },
      { type: "paragraph", content: [{ type: "pageMention", attrs: { pageId: ids.page, title: "Stored" } }] },
    ],
  });
  const links = (title?: string) => {
    const pages = title === undefined ? new Map() : new Map([[ids.page, { title }]]);
    const { tree } = render(blocks, { pages });
    return all(tree, (host) => host.props.accessibilityRole === "link").map((link) => text([link]));
  };
  expect(links("[HU] Digitális kalauz")).toEqual(["[HU] Digitális kalauz", "[HU] Digitális kalauz"]);
  expect(links("Renamed")).toEqual(["Renamed", "Renamed"]);
  expect(links(" ")).toEqual(["Untitled", "Stored"]);
  expect(links()).toEqual(["Untitled", "Stored"]);
});

it("opens a child database from a body containing only its card and follows catalog renames", () => {
  const blocks = readBlocks({ type: "doc", content: [{ type: "databaseBlock", attrs: { pageId: ids.database } }] });
  for (const title of ["Document hub", "Archive"]) {
    const { tree, reader } = render(blocks, { pages: new Map([[ids.database, { title }]]) });
    const [card] = all(tree, (host) => host.type === "Pressable");
    expect(text(tree)).toContain(title);
    expect(card?.props.accessibilityLabel).toBe(`Database, ${title}`);
    (card!.props.onPress as () => void)();
    expect(reader.openPage).toHaveBeenCalledExactlyOnceWith(ids.database);
  }
});

it.each(["futureBlock", "constructor"])("keeps unknown block %s visible with a web fallback", (type) => {
  const { tree } = render(readBlocks({ type: "doc", content: [{ type }] }));
  expect(text(tree)).toContain(tIn("en", "documentReader.unknownBlock"));
  expect(all(tree, (host) => host.type === "BrowserHandoff")).toHaveLength(1);
});
