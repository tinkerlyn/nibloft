import { describe, expect, it, vi } from "vitest";
import { iconPickerContent } from "./content";
import { loadEmojis, loadedEmojis } from "./emojiData";
import { readRecentIcons, rememberRecentIcon } from "./recent";

const stored = vi.hoisted(() => new Map<string, string[]>());
vi.mock("../../modules/shell", () => ({
  recentIcons: (account: string) => stored.get(account) ?? [],
  setRecentIcons: (account: string, icons: string[]) => stored.set(account, icons),
}));

const t = (key: string) => key;
const emojis = [
  { unicode: "😀", label: "grinning face", group: 0, tags: ["face"] },
  { unicode: "👋", label: "waving hand", group: 1, tags: ["wave"] },
  { unicode: "☕", label: "hot beverage", group: 4, tags: ["coffee"] },
];
const icons = (config: ReturnType<typeof iconPickerContent>) => (config.kind === "icons" ? config.icons : undefined)!;

describe("icon picker content", () => {
  it("shows recent icons first, then Unicode's groups, with names for VoiceOver", () => {
    const config = iconPickerContent({ emojis, query: "", recent: ["☕", "icon:abc", "🦄"], hasIcon: false, scheme: "dark", t });
    expect(config).toMatchObject({ kind: "icons", scheme: "dark", title: "icon.add", done: "common.close" });
    expect(config.anchor).toBeUndefined();
    const { sections, remove, loading } = icons(config);
    expect(remove).toBeUndefined();
    expect(loading).toBeUndefined();
    // A custom icon is not offered among the emojis; an emoji the data lacks keeps its glyph as its name.
    expect(sections[0]).toEqual({ title: "icon.recent", items: [{ id: "☕", label: "hot beverage" }, { id: "🦄", label: "🦄" }] });
    expect(sections.slice(1).map(({ title }) => title)).toEqual([0, 1, 3, 4, 5, 6, 7, 8, 9].map((g) => `icon.group.${g}`));
    expect(sections[1]!.items).toEqual([{ id: "😀", label: "grinning face" }]);
  });

  it("shows only the matches while searching, and says when nothing matches", () => {
    const found = icons(iconPickerContent({ emojis, query: "Coff", recent: ["☕"], hasIcon: true, scheme: "light", t }));
    expect(found.sections).toEqual([{ items: [{ id: "☕", label: "hot beverage" }] }]);
    expect(found.remove).toBe("icon.remove");
    const none = icons(iconPickerContent({ emojis, query: "zebra", recent: [], hasIcon: true, scheme: "light", t }));
    expect(none).toMatchObject({ sections: [], message: "icon.noEmoji" });
  });

  it("waits for the data without offering a random choice, and points at the title when asked", () => {
    const config = iconPickerContent({ emojis: undefined, query: "", recent: ["☕"], hasIcon: true, anchor: "title", scheme: "light", t });
    expect(config).toMatchObject({ title: "icon.change", anchor: "title" });
    expect(icons(config)).toMatchObject({ loading: true, message: "common.loading", sections: [], remove: "icon.remove" });
  });
});

describe("recent icons", () => {
  it("keeps the latest sixteen per account, apart for each account", () => {
    rememberRecentIcon("first", "😀");
    rememberRecentIcon("first", "☕");
    rememberRecentIcon("first", "😀");
    rememberRecentIcon("second", "👋");
    expect(readRecentIcons("first")).toEqual(["😀", "☕"]);
    expect(readRecentIcons("second")).toEqual(["👋"]);
    for (let i = 0; i < 20; i++) rememberRecentIcon("first", String(i));
    expect(readRecentIcons("first")).toHaveLength(16);
    expect(readRecentIcons("first")[0]).toBe("19");
    stored.set("damaged", [3, "", "🦄"] as unknown as string[]);
    expect(readRecentIcons("damaged")).toEqual(["🦄"]);
  });
});

describe("emoji data", () => {
  it("loads each interface language once, with names and keywords in that language", async () => {
    expect(loadedEmojis("fr")).toBeUndefined();
    const fr = await loadEmojis("fr");
    expect(loadedEmojis("fr")).toBe(fr);
    expect(await loadEmojis("fr")).toBe(fr);
    const de = await loadEmojis("de");
    const cat = (list: typeof fr) => list.find(({ unicode }) => unicode === "🐱")?.label;
    expect(cat(fr)).toMatch(/chat/i);
    expect(cat(de)).toMatch(/katze/i);
    for (const locale of ["en", "es", "it"] as const) expect((await loadEmojis(locale)).length).toBe(fr.length);
  });

  it("fits every emoji in the shortest icon field and stays within what iPadOS 26 draws", async () => {
    const en = await loadEmojis("en");
    expect(en.length).toBeGreaterThan(1800);
    // Timer trackers keep at most 24 UTF-16 code units; page and space icons 64.
    expect(Math.max(...en.map(({ unicode }) => unicode.length))).toBeLessThanOrEqual(24);
    // iPadOS 26 draws Emoji 16.0 (added in iOS 18.4). Check glyph support before moving to newer emoji data.
    const full: { version: number }[] = (await import("emojibase-data/en/data.json")).default;
    expect(Math.max(...full.map(({ version }) => version))).toBeLessThanOrEqual(16);
  });
});
