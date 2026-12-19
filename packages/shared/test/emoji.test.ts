import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EMOJI_GROUPS,
  EMOJI_SEARCH_LIMIT,
  RECENT_ICON_LIMIT,
  emojiGroups,
  emojiList,
  foldSearch,
  parseRecentIcons,
  randomEmoji,
  rememberIcon,
  searchEmojis,
} from "../src/emoji.js";

const data = [
  { unicode: "🇦", label: "regional indicator A" },
  { unicode: "😀", label: "grinning face", group: 0, tags: ["face", "grin"] },
  { unicode: "☕", label: "café chaud", group: 4, tags: ["boisson", "Écume"] },
  { unicode: "🏻", label: "light skin tone", group: 2, tags: ["skin"] },
  { unicode: "👋", label: "waving hand", group: 1, tags: ["hello", "wave"] },
  { unicode: "🏁", label: "chequered flag", group: 9 },
];

test("offers emojis in a group, without the lone components, keeping only what the picker uses", () => {
  const list = emojiList(data.map((e) => ({ ...e, hexcode: "x", order: 1 })));
  assert.deepEqual(
    list.map((e) => e.unicode),
    ["😀", "☕", "👋", "🏁"],
  );
  assert.deepEqual(Object.keys(list[0]!).sort(), ["group", "label", "tags", "unicode"]);
});

test("search folds case and accents, matches inside names and at the start of keywords", () => {
  const list = emojiList(data);
  assert.equal(foldSearch("Éclair Café"), "eclair cafe");
  assert.equal(searchEmojis(list, ""), null);
  assert.equal(searchEmojis(list, "   "), null);
  assert.deepEqual(searchEmojis(list, "CAFE")?.map((e) => e.unicode), ["☕"]);
  assert.deepEqual(searchEmojis(list, " ecu ")?.map((e) => e.unicode), ["☕"]);
  // Inside a name, yes; inside a keyword, no.
  assert.deepEqual(searchEmojis(list, "ning")?.map((e) => e.unicode), ["😀"]);
  assert.deepEqual(searchEmojis(list, "ave")?.map((e) => e.unicode), []);
  assert.deepEqual(searchEmojis(list, "wave")?.map((e) => e.unicode), ["👋"]);
  const many = Array.from({ length: EMOJI_SEARCH_LIMIT + 5 }, (_, i) => ({ label: "face " + i }));
  assert.equal(searchEmojis(many, "face")?.length, EMOJI_SEARCH_LIMIT);
});

test("groups follow Unicode's order without the components group", () => {
  assert.deepEqual([...EMOJI_GROUPS], [0, 1, 3, 4, 5, 6, 7, 8, 9]);
  const groups = emojiGroups(emojiList(data));
  assert.deepEqual(
    groups.map(({ group, emojis }) => [group, emojis.map((e) => e.unicode)]),
    [[0, ["😀"]], [1, ["👋"]], [3, []], [4, ["☕"]], [5, []], [6, []], [7, []], [8, []], [9, ["🏁"]]],
  );
});

test("recent icons put the latest first, once, and keep sixteen", () => {
  assert.deepEqual(rememberIcon([], "😀"), ["😀"]);
  assert.deepEqual(rememberIcon(["👋", "😀", "☕"], "😀"), ["😀", "👋", "☕"]);
  const full = Array.from({ length: RECENT_ICON_LIMIT }, (_, i) => String(i));
  const next = rememberIcon(full, "new");
  assert.equal(next.length, RECENT_ICON_LIMIT);
  assert.equal(next[0], "new");
  assert.equal(next.at(-1), String(RECENT_ICON_LIMIT - 2));
  assert.deepEqual(parseRecentIcons(["😀", 3, "", "x".repeat(65), "icon:abc"]), ["😀", "icon:abc"]);
  assert.deepEqual(parseRecentIcons("😀"), []);
  assert.deepEqual(parseRecentIcons(null), []);
  assert.equal(parseRecentIcons(full.concat(full)).length, RECENT_ICON_LIMIT);
});

test("a random emoji comes from the list", () => {
  assert.equal(randomEmoji([], () => 0.5), null);
  assert.equal(randomEmoji(["a", "b", "c"], () => 0), "a");
  assert.equal(randomEmoji(["a", "b", "c"], () => 0.99), "c");
  assert.equal(randomEmoji(["a", "b", "c"], () => 1), "c");
});
