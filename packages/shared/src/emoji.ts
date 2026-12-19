/**
 * The emoji part of the icon picker, shared by the web and the iPad app: which emojis are offered and in what order,
 * how a search matches them, and the list of recently used icons. The data itself is emojibase-data's
 * `<locale>/compact.json`, which each app loads on demand in the interface language.
 */

/** One entry of emojibase-data's compact data set, as far as the picker uses it. */
export interface EmojiEntry {
  unicode: string;
  label: string;
  group?: number;
  tags?: string[];
}

export interface Emoji {
  unicode: string;
  label: string;
  group: number;
  tags?: string[];
}

/** Unicode's groups, in their order; 2 (skin tones and hair components) is not offered on its own. */
export const EMOJI_GROUPS = [0, 1, 3, 4, 5, 6, 7, 8, 9] as const;
export type EmojiGroup = (typeof EMOJI_GROUPS)[number];
/** How many recently used icons are kept. */
export const RECENT_ICON_LIMIT = 16;
/** How many search results are shown at most. */
export const EMOJI_SEARCH_LIMIT = 300;

/** The emojis the picker offers: those in a group, without the lone components; each with its default skin tone. */
export function emojiList(data: readonly EmojiEntry[]): Emoji[] {
  return data
    .filter((e): e is EmojiEntry & { group: number } => e.group !== undefined && e.group !== 2)
    .map(({ unicode, label, group, tags }) => ({ unicode, label, group, tags }));
}

/** Folds case and accents, so "cafe" finds "café" and "Éclair" finds "eclair". */
export function foldSearch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase();
}

/**
 * The emojis matching a search, in the data's order: the name contains the text, or a keyword starts with it.
 * Returns null for an empty search, which shows the groups instead. At most `EMOJI_SEARCH_LIMIT` results.
 */
export function searchEmojis<T extends Pick<Emoji, "label" | "tags">>(list: readonly T[], query: string): T[] | null {
  const q = foldSearch(query.trim());
  if (!q) return null;
  return list.filter((e) => foldSearch(e.label).includes(q) || e.tags?.some((tag) => foldSearch(tag).startsWith(q))).slice(0, EMOJI_SEARCH_LIMIT);
}

/** The emojis of each offered group, in Unicode's order of groups; groups left empty are kept (the data has them all). */
export function emojiGroups<T extends Pick<Emoji, "group">>(list: readonly T[]): { group: EmojiGroup; emojis: T[] }[] {
  return EMOJI_GROUPS.map((group) => ({ group, emojis: list.filter((e) => e.group === group) }));
}

/** One emoji drawn at random from the list, or null if the list is empty. */
export function randomEmoji<T>(list: readonly T[], random: () => number = Math.random): T | null {
  if (!list.length) return null;
  return list[Math.min(list.length - 1, Math.floor(random() * list.length))]!;
}

/** The recently used icons after picking `icon`: it comes first, appears once, and the oldest beyond the limit go. */
export function rememberIcon(recent: readonly string[], icon: string): string[] {
  return [icon, ...recent.filter((i) => i !== icon)].slice(0, RECENT_ICON_LIMIT);
}

/** A stored list of recent icons, or an empty one if what was stored is not such a list. */
export function parseRecentIcons(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((i): i is string => typeof i === "string" && i.length > 0 && i.length <= 64).slice(0, RECENT_ICON_LIMIT);
}
