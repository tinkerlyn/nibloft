import type { PopoverConfiguration, PopoverIconItem } from "../../modules/popover";
import type { MessageKey } from "../reuse/i18n";
import { CUSTOM_ICON_PREFIX, customIconId, emojiGroups, searchEmojis, type Emoji } from "../reuse/icons";
import type { CustomIcon } from "./library";

type Translate = (key: MessageKey) => string;
export type IconTab = "emoji" | "custom";

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();

function customItem(icon: CustomIcon): PopoverIconItem {
  return { id: CUSTOM_ICON_PREFIX + icon.id, label: icon.name, custom: true, ...(icon.uri && { image: icon.uri }) };
}

/**
 * What the native icon popover shows, in the web picker's order. Emoji tab: while searching, the matches; otherwise the
 * recently used icons (custom ones included), then each of Unicode's groups. Custom tab, when the server has a library:
 * its icons, newest first, filtered by name while searching. Removing is offered only when there is an icon.
 */
export function iconPickerContent({
  emojis,
  query,
  recent,
  hasIcon,
  anchor,
  scheme,
  t,
  custom,
  tab = "emoji",
}: {
  emojis: readonly Emoji[] | undefined;
  query: string;
  recent: readonly string[];
  hasIcon: boolean;
  anchor?: "title";
  scheme: "light" | "dark";
  t: Translate;
  /** The server's custom icons; without a library there is no Custom tab. */
  custom?: readonly CustomIcon[];
  tab?: IconTab;
}): PopoverConfiguration {
  const tabs = custom && {
    tabs: [
      { id: "emoji", title: t("icon.emoji") },
      { id: "custom", title: t("icon.customTab") },
    ],
    tab,
  };
  const remove = hasIcon && { remove: t("icon.remove") };
  const shell = { kind: "icons" as const, scheme, title: t(hasIcon ? "icon.change" : "icon.add"), done: t("common.close"), ...(anchor && { anchor }) };
  if (custom && tab === "custom") {
    const typed = fold(query.trim());
    const found = typed ? custom.filter((icon) => fold(icon.name).includes(typed)) : custom;
    const message = !custom.length ? `${t("icon.noCustom")}\n${t("icon.uploadInBrowser")}` : !found.length ? t("icon.noCustomFound") : undefined;
    return {
      ...shell,
      icons: {
        ...tabs,
        searchPrompt: t("icon.searchCustom"),
        ...remove,
        ...(message && { message }),
        sections: found.length ? [{ items: found.map(customItem) }] : [],
      },
    };
  }
  const base = { ...tabs, searchPrompt: t("icon.search"), random: t("icon.random"), ...remove };
  const item = ({ unicode, label }: Emoji): PopoverIconItem => ({ id: unicode, label });
  const library = new Map(custom?.map((icon) => [icon.id, icon]));
  let icons: Extract<PopoverConfiguration, { kind: "icons" }>["icons"];
  if (!emojis) {
    icons = { ...base, loading: true, message: t("common.loading"), sections: [] };
  } else {
    const found = searchEmojis(emojis, query);
    if (found) {
      icons = found.length ? { ...base, sections: [{ items: found.map(item) }] } : { ...base, message: t("icon.noEmoji"), sections: [] };
    } else {
      const names = new Map(emojis.map((emoji) => [emoji.unicode, emoji.label]));
      // As on the web, recently used custom icons come back here while the library still has them.
      const recentItems = recent.flatMap((icon): PopoverIconItem[] => {
        const id = customIconId(icon);
        if (!id) return [{ id: icon, label: names.get(icon) ?? icon }];
        const found = library.get(id);
        return found ? [customItem(found)] : [];
      });
      icons = {
        ...base,
        sections: [
          ...(recentItems.length ? [{ title: t("icon.recent"), items: recentItems }] : []),
          ...emojiGroups(emojis).map(({ group, emojis: list }) => ({ title: t(`icon.group.${group}`), items: list.map(item) })),
        ],
      };
    }
  }
  return { ...shell, icons };
}
