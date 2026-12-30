import type { StatusGroup } from "../../../src/reuse/database";
import { isValidElement, type ReactNode } from "react";
import { Linking } from "react-native";
import { expect, it, vi } from "vitest";
import { tIn } from "../../../src/reuse/i18n";
import { DocumentBlock } from "../../../src/document/read/blocks";
import { readBlocks, type ReadBlock } from "../../../src/document/read/model";
import { ReaderContext, type Reader } from "../../../src/document/read/Prose";
import { everyBlockJson, ids } from "./fixture";

const { pane, contexts, setters } = vi.hoisted(() => ({
  pane: { width: 700 },
  contexts: new Map<unknown, unknown>(),
  setters: [] as ReturnType<typeof vi.fn>[],
}));
// Preserve the state and abort ref of one external banner across explicit redraws.
const banner = vi.hoisted(() => ({ state: "idle" as unknown, ref: { current: null }, cleanup: () => {} }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useRef: () => banner.ref,
    useLayoutEffect: (setup: () => () => void) => {
      banner.cleanup = setup();
    },
    // Layout widths start at 0 until measured; supply the width of the containing pane.
    useState: (initial: unknown) => {
      const value = typeof initial === "function" ? (initial as () => unknown)() : initial;
      if (initial === "idle")
        return [
          banner.state,
          (next: unknown) => {
            banner.state = next;
          },
        ];
      const setter = vi.fn();
      setters.push(setter);
      return [value === 0 ? pane.width : value, setter];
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
  const { tree, reader } = render(readBlocks(everyBlockJson()), { pageTitle: (id) => (id === ids.page ? "Reading list" : null) });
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

it.each([320, 597, 834, 1366])("sizes an unbounded document image to its %i pt pane", (width) => {
  const blocks = readBlocks(everyBlockJson())
    .filter((block) => block.kind === "image")
    .map((image) => ({ ...image, width: null }));
  pane.width = width;
  try {
    const { tree } = render(blocks, { images: new Map([[ids.attachment, "/data/assets/lake.png"]]) });
    const frame = all(tree, (host) => host.props.accessibilityRole === "image")[0]!;
    expect((frame.props.style as object[])[1]).toMatchObject({ width });
  } finally {
    pane.width = 700;
  }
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

it("does not open a held link when the finger lifts: a web link, a page link and a link chip", () => {
  const pageId = ids.page;
  const content = [
    { type: "text", text: "guide", marks: [{ type: "link", attrs: { href: "https://a.example/guide" } }] },
    { type: "text", text: "notes", marks: [{ type: "link", attrs: { href: "/page/" + pageId } }] },
    { type: "pageLink", attrs: { pageId } },
    { type: "linkChip", attrs: { href: "https://b.example", title: "Chip" } },
  ];
  const { tree } = render(readBlocks({ type: "doc", content: [{ type: "paragraph", content }] }), { pageTitle: () => "Reading list" });
  const links = all(tree, (host) => host.props.accessibilityRole === "link");
  expect(links.map((link) => text([link]).trim())).toEqual(["guide", "notes", "Reading list", "Chip"]);
  // React Native calls onPress after a hold unless the text takes the hold itself.
  for (const link of links) expect(link.props.onLongPress).toBeTypeOf("function");
});

it("resolves subpage links against the live catalog even when the downloaded blocks stay cached", () => {
  const blocks = readBlocks({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: ids.page, title: "" } }] },
      { type: "paragraph", content: [{ type: "pageMention", attrs: { pageId: ids.page, title: "Stored" } }] },
    ],
  });
  const links = (title: string | null | undefined) => {
    const { tree } = render(blocks, { pageTitle: () => title });
    return all(tree, (host) => host.props.accessibilityRole === "link").map((link) => text([link]));
  };
  expect(links("[HU] Digitális kalauz")).toEqual(["[HU] Digitális kalauz", "[HU] Digitális kalauz"]);
  expect(links("Renamed")).toEqual(["Renamed", "Renamed"]);
  expect(links(" ")).toEqual(["Untitled", "Untitled"]);
  // A page this iPad does not have, and one it is still looking for: the title in the text is never shown.
  expect(links(null)).toEqual(["🔒 Page not found", "🔒 Page not found"]);
  expect(links(undefined)).toEqual(["…", "…"]);
});

it("shows a link to an item with its key, title and status, and never a title that nobody can vouch for", () => {
  const blocks = readBlocks({ type: "doc", content: [{ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: ids.page, title: "Stored" } }] }] });
  const status = { id: "s", name: "Doing", color: "blue" as const, group: "in_progress" as StatusGroup };
  const link = (title: string | null | false | undefined, item?: { key: string; status?: typeof status }) =>
    all(render(blocks, { pageTitle: () => title, pageItem: () => item }).tree, (host) => host.props.accessibilityRole === "link")[0]!;
  const shown = link("Fix login", { key: "WEB-12", status });
  expect(text([shown])).toBe("WEB-12 Fix login  ◐\u00a0Doing");
  expect(shown.props.accessibilityLabel).toBe("WEB 12, Fix login, Doing");
  expect(text([link("Fix login", { key: "WEB-12" })])).toBe("WEB-12 Fix login");
  const signs = (["backlog", "todo", "done", "cancelled"] as const).map((group) => text([link("Fix", { key: "WEB-1", status: { ...status, group } })]));
  expect(signs).toEqual(["◌", "○", "●", "✕"].map((sign) => `WEB-1 Fix  ${sign}\u00a0Doing`));
  // One this person can't read looks like one that is gone, and so does what a key would have told.
  expect(text([link(null, { key: "WEB-12", status })])).toBe("🔒 Page not found");
  expect(text([link(false, { key: "WEB-12", status })])).toBe("Not on this iPad");
  expect(text([link(undefined, { key: "WEB-12", status })])).toBe("…");
});

it("opens a child database from a body containing only its card and follows catalog renames", () => {
  const blocks = readBlocks({ type: "doc", content: [{ type: "databaseBlock", attrs: { pageId: ids.database } }] });
  for (const title of ["Document hub", "Archive"]) {
    const { tree, reader } = render(blocks, { pageTitle: () => title });
    const [card] = all(tree, (host) => host.type === "Pressable");
    expect(text(tree)).toContain(title);
    expect(card?.props.accessibilityLabel).toBe(`Database, ${title}`);
    const style = (card!.props.style as (state: { pressed: boolean }) => unknown[])({ pressed: false });
    const frame = Object.assign({}, ...style.flat());
    expect(frame.paddingHorizontal).toBeGreaterThan(0);
    expect(frame.width).toBeUndefined();
    expect(frame.maxWidth).toBeUndefined();
    expect(frame.marginHorizontal).toBeUndefined();
    (card!.props.onPress as () => void)();
    expect(reader.openPage).toHaveBeenCalledExactlyOnceWith(ids.database);
  }
});

it.each(["futureBlock", "constructor"])("keeps unknown block %s visible with a web fallback", (type) => {
  const { tree } = render(readBlocks({ type: "doc", content: [{ type }] }));
  expect(text(tree)).toContain(tIn("en", "documentReader.unknownBlock"));
  expect(all(tree, (host) => host.type === "BrowserHandoff")).toHaveLength(1);
});

it("keeps link cards tappable with an offline banner, a missing upload, no image or a private external preview", () => {
  const cards = [
    { href: "https://a.example/course", title: "Course", description: "Week one", image: "/api/attachments/photo" },
    { href: "/page/" + ids.page, title: "Notes", image: "/file/missing" },
    { href: "https://b.example", image: "https://tracker.example/file/photo", icon: "https://tracker.example/favicon.ico" },
    { href: "https://c.example", image: "https://cdn.example/preview.png" },
    { href: "https://d.example", image: null },
  ];
  const blocks = readBlocks({ type: "doc", content: [{ type: "linkCards", attrs: { cards } }] }, "https://notes.example");
  const { tree, reader } = render(blocks, {
    images: new Map([
      ["photo", "/cache/account/photo"],
      ["missing", null],
    ]),
  });
  const links = all(tree, (host) => host.props.accessibilityRole === "link");
  expect(links).toHaveLength(cards.length);
  expect(links[0]?.props.accessibilityLabel).toBe("Course, Week one, a.example");
  expect(links[2]?.props.accessibilityLabel).toBe("b.example");
  const images = all(tree, (host) => host.type === "Image");
  expect(images).toHaveLength(1);
  expect(images[0]?.props.source).toEqual({ uri: "file:///cache/account/photo" });
  expect(images[0]?.props).toMatchObject({ accessible: false, resizeMode: "cover", style: { aspectRatio: 1.91 } });
  const markFailed = setters.at(-1)!;
  (images[0]!.props.onError as () => void)();
  expect(markFailed).toHaveBeenCalledWith(true);
  (links[0]!.props.onPress as () => void)();
  expect(Linking.openURL).toHaveBeenCalledWith(cards[0]!.href);
  (links[1]!.props.onPress as () => void)();
  expect(reader.openPage).toHaveBeenCalledWith(ids.page);
  const uncached = render(blocks);
  expect(all(uncached.tree, (host) => host.type === "Image")).toEqual([]);
  expect(text(uncached.tree)).toEqual(text(tree));
});

it("shows a link card's emoji before its title, and neither an uploaded icon nor the site's icon", () => {
  const icons = ["🦆", "icon:uploaded", "custom:old", "https://tracker.example/favicon.ico", "/file/icon", null];
  const cards = icons.map((icon) => ({ href: "https://a.example/course", title: "Course", icon }));
  const { tree } = render(
    readBlocks({ type: "doc", content: [{ type: "linkCards", attrs: { cards: [...cards, { href: "https://b.example", icon: "🐟" }] } }] }),
  );
  const links = all(tree, (host) => host.props.accessibilityRole === "link");
  expect(links.map((link) => text([link]))).toEqual(["🦆 Coursea.example", ...cards.slice(1).map(() => "Coursea.example"), "🐟 b.exampleb.example"]);
  // The name VoiceOver reads is the title, as for a callout.
  expect(links[0]?.props.accessibilityLabel).toBe("Course, a.example");
  expect(all(tree, (host) => host.type === "Image")).toEqual([]);
});

it("offers the actual image host as an independent action and leaves the original link usable on success or failure", async () => {
  const image = "https://cdn.example/banner.jpg?token=hidden";
  const cards = [
    { href: "https://article.example/intro", title: "Intro", description: "Start here", image },
    { href: "https://upload.example", image: "/file/photo" },
    { href: "https://missing.example", image: "http://insecure.example/banner" },
  ];
  const blocks = readBlocks({ type: "doc", content: [{ type: "linkCards", attrs: { cards } }] }, "https://notes.example");
  banner.state = "idle";
  const uri = "data:image/jpeg;base64,/9j/2Q==";
  const load = vi.fn().mockResolvedValueOnce({ uri, width: 1200, height: 600 }).mockRejectedValueOnce(new Error("not available"));
  const draw = () => render(blocks, { previews: { scope: "current", load } }).tree;
  const action = () => all(draw(), (node) => node.props.accessibilityRole === "button")[0]!;
  const link = () => all(draw(), (node) => node.props.accessibilityRole === "link")[0]!;
  expect(all(render(blocks).tree, (node) => node.props.accessibilityRole === "button")).toHaveLength(0);
  expect(all(draw(), (node) => node.props.accessibilityRole === "button")).toHaveLength(1);
  expect(action().props.accessibilityLabel).toBe("Load image, cdn.example");
  expect(text([action()])).toContain("cdn.example");
  expect(text(draw())).not.toContain("hidden");
  expect(all(link().children, (node) => node.props.accessibilityRole === "button")).toHaveLength(0);
  expect(all(draw(), (node) => node.type === "Image")).toEqual([]);
  expect(load).not.toHaveBeenCalled();
  vi.mocked(Linking.openURL).mockClear();
  await (action().props.onPress as () => Promise<void>)();
  expect(Linking.openURL).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledExactlyOnceWith({ host: "cdn.example", url: image }, expect.any(AbortSignal), "link");
  const [bannerImage] = all(link().children, (node) => node.type === "Image");
  expect(bannerImage?.props.source).toEqual({ uri });
  (bannerImage!.props.onError as () => void)();
  expect(action().props.accessibilityLabel).toBe("Retry image, cdn.example");
  await (action().props.onPress as () => Promise<void>)();
  expect(all(draw(), (node) => node.type === "Image")).toEqual([]);
  expect(load).toHaveBeenCalledTimes(2);
  expect(link().props.accessibilityLabel).toBe("Intro, Start here, article.example");
  (link().props.onPress as () => void)();
  expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith(cards[0]!.href);
});

it.each(["cancel", "unmount"])("discards a late image after %s", async (reason) => {
  const cards = [{ href: "https://article.example", image: "https://cdn.example/banner.jpg" }];
  const blocks = readBlocks({ type: "doc", content: [{ type: "linkCards", attrs: { cards } }] }, "https://notes.example");
  banner.state = "idle";
  banner.ref.current = null;
  const pending = Promise.withResolvers<{ uri: string; width: number; height: number }>();
  const load = vi.fn((_card, _signal: AbortSignal) => pending.promise);
  const action = () => all(render(blocks, { previews: { scope: "page", load } }).tree, (node) => node.props.accessibilityRole === "button")[0]!;
  const task = (action().props.onPress as () => Promise<void>)();
  expect(action().props.accessibilityLabel).toBe("Cancel, cdn.example");
  if (reason === "cancel") await (action().props.onPress as () => Promise<void>)();
  else banner.cleanup();
  expect(load.mock.calls[0]![1].aborted).toBe(true);
  pending.resolve({ uri: "late", width: 1200, height: 600 });
  await task;
  expect(banner.state).toBe(reason === "cancel" ? "idle" : "loading");
  banner.ref.current = null;
  banner.state = "idle";
});

it.each(["__proto__", "constructor", "toString"])("draws code in a language, and a file's quote in a colour, called %s", (word) => {
  const { tree } = render(
    readBlocks({
      type: "doc",
      content: [
        { type: "codeBlock", attrs: { language: word }, content: [{ type: "text", text: "x" }] },
        { type: "fileQuote", attrs: { quote: "words", color: word } },
      ],
    }),
  );
  expect(text(tree)).toContain(word);
  const styles = all(tree, (node) => node.type === "View").flatMap((node) => [node.props.style].flat(9) as ({ borderLeftColor?: unknown } | undefined)[]);
  // As any colour that is none: yellow.
  expect(styles.flatMap((style) => style?.borderLeftColor ?? [])).toContain("#facc15");
});
