import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import { NativePopoverAnchor, type PopoverEvent } from "../../modules/popover";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { randomEmoji, type Emoji } from "../reuse/icons";
import { iconPickerContent, type IconTab } from "./content";
import type { CustomIcon } from "./library";
import { loadEmojis, loadedEmojis } from "./emojiData";
import { readRecentIcons, rememberRecentIcon } from "./recent";

/**
 * Wraps the view that shows an icon. While `open`, a native popover anchored to it offers emojis, and the server's
 * custom icons when `custom` is given (a sheet in a compact window). The picker only chooses: `onPick` receives the
 * emoji or `icon:<id>`, or null to remove the icon, and the caller saves it the way that field always has.
 */
export function IconPickerAnchor({
  open,
  account,
  icon,
  removable = true,
  anchor,
  custom,
  onOpen,
  onNeed,
  onPick,
  onClose,
  style,
  children,
}: {
  open: boolean;
  /** The account key: recently used icons are kept per account. */
  account: string;
  icon: string | null | undefined;
  /** Offer "Remove icon" when there is one. */
  removable?: boolean;
  /** `title` points at the navigation bar title instead of the wrapped view. */
  anchor?: "title";
  /** The server's custom icon library; without it the picker offers emojis only. */
  custom?: readonly CustomIcon[];
  /** Called when the picker opens, to bring the custom icon library up to date. */
  onOpen?: () => void;
  /** Asks for custom icon images the picker shows but this device does not have yet (`icon:<id>` values). */
  onNeed?: (values: string[]) => void;
  onPick: (icon: string | null) => void;
  onClose: () => void;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}) {
  const { t, locale, scheme } = useAccountPresentation();
  const [query, setQuery] = useState("");
  const [emojis, setEmojis] = useState<{ locale: string; list: Emoji[] }>();
  const [recent, setRecent] = useState<string[]>([]);
  const [tab, setTab] = useState<IconTab>("emoji");
  const list = emojis?.locale === locale ? emojis.list : loadedEmojis(locale);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setTab("emoji");
    const recentIcons = readRecentIcons(account);
    setRecent(recentIcons);
    onOpen?.();
    if (custom) onNeed?.(recentIcons.filter((value) => value.startsWith("icon:")));
    if (list) return;
    let active = true;
    void loadEmojis(locale).then(
      (loaded) => active && setEmojis({ locale, list: loaded }),
      () => undefined,
    );
    return () => {
      active = false;
    };
    // Reload only when the picker opens or the language changes.
  }, [open, locale, account]);

  const configuration = useMemo(
    () =>
      open
        ? JSON.stringify(
            iconPickerContent({ emojis: list, query, recent, hasIcon: removable && !!icon, anchor, scheme, t, custom, tab: custom ? tab : "emoji" }),
          )
        : undefined,
    [open, list, query, recent, removable, icon, anchor, scheme, t, custom, tab],
  );

  function choose(value: string) {
    rememberRecentIcon(account, value);
    onPick(value);
  }

  function onEvent(event: PopoverEvent) {
    switch (event.type) {
      case "query":
        setQuery(event.text);
        return;
      case "select":
        if (event.selected) choose(event.id);
        return;
      case "random": {
        const emoji = list && randomEmoji(list);
        if (emoji) choose(emoji.unicode);
        return;
      }
      case "remove":
        onPick(null);
        return;
      case "need":
        onNeed?.(event.ids);
        return;
      case "tab":
        // The native search field is emptied with the switch.
        setQuery("");
        setTab(event.id === "custom" ? "custom" : "emoji");
        return;
    }
  }

  return (
    <NativePopoverAnchor
      style={style}
      open={open}
      configuration={configuration}
      onPopoverEvent={({ nativeEvent }) => onEvent(nativeEvent)}
      onDismiss={onClose}
    >
      {children}
    </NativePopoverAnchor>
  );
}
