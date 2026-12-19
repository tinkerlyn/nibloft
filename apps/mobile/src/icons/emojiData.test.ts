import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { EMOJI_LOCALES, staleEmojiData } from "../../scripts/emoji-data.mjs";
import { emojiList, type EmojiEntry } from "../reuse/icons";
import { loadEmojis } from "./emojiData";

const require = createRequire(import.meta.url);

describe("trimmed emoji data", () => {
  it("matches the installed emojibase-data (run node scripts/emoji-data.mjs after updating it)", () => {
    expect(staleEmojiData()).toEqual([]);
    expect(require("./emoji/source.json")).toEqual({ "emojibase-data": require("emojibase-data/package.json").version });
    expect(require("../../package.json").dependencies["emojibase-data"]).toBe(require("emojibase-data/package.json").version);
  });

  it.each(EMOJI_LOCALES)("gives the picker the same emojis, names, groups and keywords as the full %s set", async (locale) => {
    const full = emojiList(require(`emojibase-data/${locale}/compact.json`) as EmojiEntry[]);
    expect((await loadEmojis(locale)).map(({ tags, ...rest }) => (tags?.length ? { ...rest, tags } : rest))).toEqual(
      full.map(({ tags, ...rest }) => (tags?.length ? { ...rest, tags } : rest)),
    );
  });
});
