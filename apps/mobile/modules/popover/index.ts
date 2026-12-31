import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";

/** Native popover contents. The popover is a UIKit `UIPopoverPresentationController` anchored to the wrapped view. */
export type DateDraftPayload = { start: string; startTime: string; end: string; endTime: string; hasEnd: boolean; withTime: boolean };

export type PopoverListItem = {
  id: string;
  title: string;
  selected: boolean;
  /** Chip fill and label colours (`#rrggbb`), for select options. */
  fill?: string;
  label?: string;
  /** A person's initials, drawn in a circle. */
  initials?: string;
  /** An SF Symbol shown before the title. */
  symbol?: string;
  disabled?: boolean;
  hint?: string;
  /** What VoiceOver says instead of the title. */
  spoken?: string;
};

export type PopoverIconItem = {
  /** The value picked: an emoji, or `icon:<id>` for a custom icon. */
  id: string;
  /** Read by VoiceOver and shown as a tooltip, in the interface language. */
  label: string;
  /** A custom icon: drawn from `image`, a `file://` URL of its cached image, or as a placeholder until there is one. */
  custom?: boolean;
  image?: string;
};

export type PopoverConfiguration = {
  scheme: "light" | "dark";
  /** Title and Done label used when a compact width turns the popover into a sheet. */
  title: string;
  done: string;
  /** `title` points the popover at the navigation bar title of the anchor's screen, where the page icon is drawn. */
  anchor?: "title";
  /** Points at the bottom of the window something else covers: the popover opens above or below its anchor, never beside. */
  avoidBottom?: number;
} & (
  | {
      kind: "date";
      date: {
        draft: DateDraftPayload;
        language: string;
        mondayFirst: boolean;
        labels: {
          date: string;
          start: string;
          end: string;
          endDate: string;
          includeTime: string;
          time: string;
          startTime: string;
          endTime: string;
          clear: string;
          today: string;
        };
        /** Only a day to pick (moving a calendar entry): no time, end or clear; picking a day closes the popover. */
        dayOnly?: boolean;
        /** A single date with an optional time, as a task's due date: no end date. */
        noEnd?: boolean;
      };
    }
  | {
      kind: "list";
      list: {
        multiple: boolean;
        searchable: boolean;
        searchPrompt: string;
        filtersLocally: boolean;
        sections: { title?: string; items: PopoverListItem[] }[];
        /** A label with one `%@` for the typed text. */
        create?: string;
        createSymbol?: string;
        /** What can be done with the typed text when that depends on more than the text: instead of `create`. Return does the first. */
        actions?: { id: string; title: string }[];
        message?: string;
        footer?: string;
        more?: string;
        previous?: string;
      };
    }
  | {
      kind: "icons";
      icons: {
        /** Emoji and custom icons, when the server has a custom icon library; the selected one is `tab`. */
        tabs?: { id: string; title: string }[];
        tab?: string;
        searchPrompt: string;
        /** No random choice when absent (custom icons). */
        random?: string;
        /** Shown only while there is an icon to remove. */
        remove?: string;
        /** Loading or no result, shown instead of the grid. */
        message?: string;
        loading?: boolean;
        /** Sections without a title (search results) have no heading. */
        sections: { title?: string; items: PopoverIconItem[] }[];
      };
    }
  | {
      /** A few emojis to choose from, in rows and without a search: the reactions to a comment. */
      kind: "signs";
      signs: {
        items: { id: string; sign: string; label: string; selected: boolean }[];
        /** A text under them, and how VoiceOver reads it. */
        note?: string;
        spokenNote?: string;
      };
    }
);

export type PopoverEvent =
  | ({ type: "date" } & DateDraftPayload)
  | { type: "select"; id: string; selected: boolean }
  | { type: "query"; text: string }
  | { type: "create"; text: string }
  | { type: "action"; id: string; text: string }
  | { type: "more" }
  | { type: "previous" }
  | { type: "random" }
  | { type: "tab"; id: string }
  /** Custom icon cells scrolled into view whose image is not on this device yet. */
  | { type: "need"; ids: string[] }
  | { type: "remove" };

export type NativeMenuItem = {
  id: string;
  title: string;
  symbol?: string;
  subtitle?: string;
  disabled?: boolean;
  destructive?: boolean;
  /** Items with the same group share an inline menu section. */
  group?: string;
};

export const NativePopoverAnchor = requireNativeView<
  ViewProps & {
    /** JSON of `PopoverConfiguration`. */
    configuration?: string;
    open: boolean;
    /** JSON of `NativeMenuItem[]`, shown as a context menu on long press or secondary click. */
    menu?: string;
    onPopoverEvent?: (event: { nativeEvent: PopoverEvent }) => void;
    onDismiss?: () => void;
    onMenuAction?: (event: { nativeEvent: { id: string } }) => void;
  }
>("NibloftPopover", "Anchor");

/** A plain UIButton that shows its UIMenu as the primary action. */
export const NativeMenuButton = requireNativeView<
  ViewProps & {
    /** JSON of `NativeMenuItem[]`. */
    menu: string;
    symbol: string;
    label: string;
    color: string;
    /** A visible title with a leading symbol or a trailing pull-down chevron. */
    title?: string;
    onMenuAction: (event: { nativeEvent: { id: string } }) => void;
  }
>("NibloftPopover", "MenuButton");

/** A UISegmentedControl. `items` is JSON of `{ id, title }[]`; `onContentWidth` reports its natural width. */
export const NativeSegmented = requireNativeView<
  ViewProps & {
    items: string;
    selected: string;
    onSelect: (event: { nativeEvent: { id: string } }) => void;
    onContentWidth: (event: { nativeEvent: { width: number } }) => void;
  }
>("NibloftPopover", "Segmented");

/** An SF Symbol checkbox: `square` or `checkmark.square.fill`. */
export const NativeCheckbox = requireNativeView<ViewProps & { checked: boolean; color: string; uncheckedColor: string }>("NibloftPopover", "Checkbox");
