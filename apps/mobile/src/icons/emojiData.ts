import type { Locale } from "../reuse/i18n";
import { emojiList, type Emoji, type EmojiEntry } from "../reuse/icons";

/*
 * Names and keywords of emojis in each interface language (emojibase-data, from CLDR's annotations), trimmed to what
 * the picker uses by scripts/emoji-data.mjs; a test checks them against the installed emojibase-data. Metro keeps
 * every module in the one bundle, but a module is only evaluated when it is first imported: a language's data is read
 * the first time the picker opens in that language, and kept for the rest of the session.
 */
const DATA: Record<Locale, () => Promise<{ default: EmojiEntry[] }>> = {
  en: () => import("./emoji/en.json"),
  fr: () => import("./emoji/fr.json"),
  de: () => import("./emoji/de.json"),
  es: () => import("./emoji/es.json"),
  it: () => import("./emoji/it.json"),
};

const loaded = new Map<Locale, Emoji[]>();

export function loadedEmojis(locale: Locale): Emoji[] | undefined {
  return loaded.get(locale);
}

export async function loadEmojis(locale: Locale): Promise<Emoji[]> {
  const ready = loaded.get(locale);
  if (ready) return ready;
  const list = emojiList((await DATA[locale]()).default);
  loaded.set(locale, list);
  return list;
}
