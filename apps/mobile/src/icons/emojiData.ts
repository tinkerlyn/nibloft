import type { Locale } from "../reuse/i18n";
import { emojiList, type Emoji, type EmojiEntry } from "../reuse/icons";

/*
 * Names and keywords of emojis in each interface language (emojibase-data, from CLDR's annotations). Metro keeps
 * every module in the one bundle, but a module is only evaluated when it is first imported: a language's data is read
 * the first time the picker opens in that language, and kept for the rest of the session.
 */
const DATA: Record<Locale, () => Promise<{ default: EmojiEntry[] }>> = {
  en: () => import("emojibase-data/en/compact.json"),
  fr: () => import("emojibase-data/fr/compact.json"),
  de: () => import("emojibase-data/de/compact.json"),
  es: () => import("emojibase-data/es/compact.json"),
  it: () => import("emojibase-data/it/compact.json"),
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
