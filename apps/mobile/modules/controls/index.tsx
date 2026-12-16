import { useCallback, useState, type Ref } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import {
  NativeMenuButton,
  NativeSearchField,
  NativeSegmentedControl,
  NativeStepper,
  type IntrinsicSizeEvent,
  type MenuButtonHandle,
  type SearchFieldHandle,
  type SearchKeyCommand,
} from "./native";

export type { MenuButtonHandle, SearchFieldHandle, SearchKeyCommand };

type Size = { width: number; height: number };

/**
 * The size UIKit reports for a control, so React Native lays it out at the control's own metrics (they change with the
 * text size). Until the first report the fallback keeps the row from jumping.
 */
export function useIntrinsicSize(fallback: Size): [Size, (event: IntrinsicSizeEvent) => void] {
  const [size, setSize] = useState(fallback);
  const onIntrinsicSize = useCallback(({ nativeEvent }: IntrinsicSizeEvent) => {
    setSize((current) => (current.width === nativeEvent.width && current.height === nativeEvent.height ? current : nativeEvent));
  }, []);
  return [size, onIntrinsicSize];
}

/** System metrics before the first report, from iPadOS 26 at the default text size. */
export const controlFallback = {
  segmented: { width: 160, height: 32 },
  button: { width: 88, height: 34 },
  stepper: { width: 94, height: 32 },
  search: { width: 0, height: 36 },
} as const;

/**
 * A UISegmentedControl: a few mutually exclusive views of the same content (By page / By date). Use a `PopUpButton`
 * for more than four choices or for a setting in a list.
 */
export function SegmentedControl<T>({
  label,
  choices,
  value,
  onChange,
  onMeasure,
  disabled,
  style,
}: {
  /** Read by VoiceOver before the selected segment. */
  label: string;
  choices: readonly { label: string; value: T }[];
  value: T;
  onChange(value: T): void;
  onMeasure?(size: Size): void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const [size, onIntrinsicSize] = useIntrinsicSize(controlFallback.segmented);
  return (
    <NativeSegmentedControl
      style={[{ width: size.width, height: size.height }, style]}
      label={label}
      labels={choices.map((choice) => choice.label)}
      selectedIndex={choices.findIndex((choice) => choice.value === value)}
      enabled={!disabled}
      onIntrinsicSize={(event) => {
        onIntrinsicSize(event);
        onMeasure?.(event.nativeEvent);
      }}
      onChange={({ nativeEvent }) => {
        const choice = choices[nativeEvent.index];
        if (choice && choice.value !== value) onChange(choice.value);
      }}
    />
  );
}

export type MenuItem =
  | {
      type?: "action";
      id: string;
      title: string;
      subtitle?: string;
      /** SF Symbol name. */
      symbol?: string;
      /** A checkmark (true), none (false), or no state at all (undefined). */
      checked?: boolean;
      destructive?: boolean;
      disabled?: boolean;
    }
  | {
      type: "menu";
      title: string;
      subtitle?: string;
      symbol?: string;
      /** Shown as a section of the parent menu instead of a submenu. */
      inline?: boolean;
      /** Exactly one child carries the checkmark. */
      single?: boolean;
      children: readonly MenuItem[];
    };

/** The UIButton.Configuration style. `gray` is the iPadOS default for a secondary control in content. */
export type ButtonVariant = "plain" | "gray" | "tinted" | "bordered" | "borderedProminent" | "glass" | "prominentGlass";
export type ControlTextStyle = "body" | "callout" | "subheadline" | "footnote" | "headline";

type NativeNode = {
  type: "action" | "menu";
  id?: string;
  title: string;
  subtitle?: string;
  symbol?: string;
  state?: "on" | "off";
  destructive?: boolean;
  disabled?: boolean;
  inline?: boolean;
  single?: boolean;
  children?: NativeNode[];
};

export function nativeMenu(items: readonly MenuItem[]): NativeNode[] {
  return items.map((item) =>
    item.type === "menu"
      ? {
          type: "menu",
          title: item.title,
          subtitle: item.subtitle,
          symbol: item.symbol,
          inline: item.inline,
          single: item.single,
          children: nativeMenu(item.children),
        }
      : {
          type: "action",
          id: item.id,
          title: item.title,
          subtitle: item.subtitle,
          symbol: item.symbol,
          state: item.checked === undefined ? undefined : item.checked ? "on" : "off",
          destructive: item.destructive,
          disabled: item.disabled,
        },
  );
}

/**
 * A UIButton that opens a UIMenu on tap (a pull-down button): "Filter", "⋯", "Add". Items report their `id` through
 * `onPick`.
 */
export function MenuButton({
  title,
  symbol,
  accessibilityLabel,
  accessibilityValue,
  items,
  onPick,
  variant = "gray",
  textStyle = "subheadline",
  indicator,
  disabled,
  menuTitle,
  style,
  ref,
}: {
  title?: string;
  symbol?: string;
  /** Required when the button has only a symbol. */
  accessibilityLabel?: string;
  accessibilityValue?: string;
  items: readonly MenuItem[];
  onPick(id: string): void;
  variant?: ButtonVariant;
  textStyle?: ControlTextStyle;
  /** Show the system pop-up chevron after the title. */
  indicator?: boolean;
  disabled?: boolean;
  menuTitle?: string;
  style?: StyleProp<ViewStyle>;
  ref?: Ref<MenuButtonHandle>;
}) {
  const [size, onIntrinsicSize] = useIntrinsicSize(controlFallback.button);
  const configuration = JSON.stringify({
    title,
    symbol,
    style: variant,
    textStyle,
    label: accessibilityLabel,
    valueText: accessibilityValue,
    indicator,
    disabled,
    menuTitle,
    items: nativeMenu(items),
  });
  return (
    <NativeMenuButton
      ref={ref}
      style={[{ width: size.width, height: size.height }, style]}
      configuration={configuration}
      onIntrinsicSize={onIntrinsicSize}
      onPick={({ nativeEvent }) => onPick(nativeEvent.id)}
    />
  );
}

/**
 * A pop-up button: a UIButton whose menu picks one value and whose title shows it (Language, Date order, storage
 * limit). Use it for a setting with more than three values, or in a list row.
 */
export function PopUpButton<T extends string>({
  label,
  options,
  value,
  onChange,
  variant = "plain",
  textStyle = "body",
  disabled,
  style,
}: {
  label: string;
  options: readonly { value: T; label: string; symbol?: string }[];
  value: T;
  onChange(value: T): void;
  variant?: ButtonVariant;
  textStyle?: ControlTextStyle;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const [size, onIntrinsicSize] = useIntrinsicSize(controlFallback.button);
  const configuration = JSON.stringify({
    style: variant,
    textStyle,
    label,
    popup: true,
    indicator: true,
    disabled,
    items: options.map((option) => ({
      type: "action",
      id: option.value,
      title: option.label,
      symbol: option.symbol,
      state: option.value === value ? "on" : "off",
    })),
  });
  return (
    <NativeMenuButton
      style={[{ width: size.width, height: size.height }, style]}
      configuration={configuration}
      onIntrinsicSize={onIntrinsicSize}
      onPick={({ nativeEvent }) => {
        const option = options.find((item) => item.value === nativeEvent.id);
        if (option && option.value !== value) onChange(option.value);
      }}
    />
  );
}

/** A UIStepper for a small whole number (minutes, a count). Show the value as text beside it. */
export function Stepper({
  label,
  value,
  min,
  max,
  step = 1,
  wraps = false,
  valueText,
  onChange,
  disabled,
  style,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  wraps?: boolean;
  /** What VoiceOver reads as the value, such as "25 minutes". */
  valueText?: string;
  onChange(value: number): void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const [size, onIntrinsicSize] = useIntrinsicSize(controlFallback.stepper);
  return (
    <NativeStepper
      style={[{ width: size.width, height: size.height }, style]}
      label={label}
      valueText={valueText ?? String(value)}
      value={value}
      minimumValue={min}
      maximumValue={max}
      stepValue={step}
      wraps={wraps}
      enabled={!disabled}
      onIntrinsicSize={onIntrinsicSize}
      onChange={({ nativeEvent }) => {
        const next = Math.min(max, Math.max(min, nativeEvent.value));
        if (next !== value) onChange(next);
      }}
    />
  );
}

/**
 * A UISearchTextField: the magnifying glass, the clear button, the system's height and dictation. It fills the width
 * of its container. ↑ ↓ and Escape arrive through `onKeyCommand`.
 */
export function SearchField({
  placeholder,
  label,
  value,
  onChangeText,
  onSubmit,
  onKeyCommand,
  onFocusChange,
  autoFocus = false,
  returnKey = "search",
  style,
  ref,
}: {
  placeholder: string;
  /** VoiceOver label; the placeholder when absent. */
  label?: string;
  value: string;
  onChangeText(text: string): void;
  onSubmit?(text: string): void;
  onKeyCommand?(command: SearchKeyCommand): void;
  onFocusChange?(focused: boolean): void;
  autoFocus?: boolean;
  returnKey?: "search" | "done" | "go";
  style?: StyleProp<ViewStyle>;
  ref?: Ref<SearchFieldHandle>;
}) {
  const [size, onIntrinsicSize] = useIntrinsicSize(controlFallback.search);
  return (
    <NativeSearchField
      ref={ref}
      style={[{ alignSelf: "stretch", height: size.height }, style]}
      placeholder={placeholder}
      label={label ?? placeholder}
      value={value}
      autoFocus={autoFocus}
      returnKey={returnKey}
      onIntrinsicSize={onIntrinsicSize}
      onChangeText={({ nativeEvent }) => onChangeText(nativeEvent.text)}
      onSubmit={({ nativeEvent }) => onSubmit?.(nativeEvent.text)}
      onKeyCommand={({ nativeEvent }) => onKeyCommand?.(nativeEvent.command)}
      onFocusChange={({ nativeEvent }) => onFocusChange?.(nativeEvent.focused)}
    />
  );
}
