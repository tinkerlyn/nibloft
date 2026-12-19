import type { PopoverConfiguration, PopoverIconItem } from "../../modules/popover";
import type { MessageKey } from "../reuse/i18n";
import { customIconId, emojiGroups, searchEmojis, type Emoji } from "../reuse/icons";

type Translate = (key: MessageKey) => string;

/**
 * What the native icon popover shows, in the web picker's order: while searching, the matches; otherwise the
 * recently used icons, then each of Unicode's groups. Removing is offered only when there is an icon.
 */
export function iconPickerContent({
  emojis,
  query,
  recent,
  hasIcon,
  anchor,
  scheme,
  t,
}: {
  emojis: readonly Emoji[] | undefined;
  query: string;
  recent: readonly string[];
  hasIcon: boolean;
  anchor?: "title";
  scheme: "light" | "dark";
  t: Translate;
}): PopoverConfiguration {
  const base = { searchPrompt: t("icon.search"), random: t("icon.random"), ...(hasIcon && { remove: t("icon.remove") }) };
  const item = ({ unicode, label }: Emoji): PopoverIconItem => ({ id: unicode, label });
  let icons: Extract<PopoverConfiguration, { kind: "icons" }>["icons"];
  if (!emojis) {
    icons = { ...base, loading: true, message: t("common.loading"), sections: [] };
  } else {
    const found = searchEmojis(emojis, query);
    if (found) {
      icons = found.length ? { ...base, sections: [{ items: found.map(item) }] } : { ...base, message: t("icon.noEmoji"), sections: [] };
    } else {
      const names = new Map(emojis.map((emoji) => [emoji.unicode, emoji.label]));
      // Custom icons come with their own tab; this list keeps the emojis.
      const recentItems = recent.filter((icon) => !customIconId(icon)).map((icon) => ({ id: icon, label: names.get(icon) ?? icon }));
      icons = {
        ...base,
        sections: [
          ...(recentItems.length ? [{ title: t("icon.recent"), items: recentItems }] : []),
          ...emojiGroups(emojis).map(({ group, emojis: list }) => ({ title: t(`icon.group.${group}`), items: list.map(item) })),
        ],
      };
    }
  }
  return { kind: "icons", scheme, title: t(hasIcon ? "icon.change" : "icon.add"), done: t("common.close"), ...(anchor && { anchor }), icons };
}
