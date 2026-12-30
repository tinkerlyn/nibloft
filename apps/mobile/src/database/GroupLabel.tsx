import { StyleSheet, Text, type TextStyle } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, optionChip, radius, space } from "../design/tokens";
import { CATEGORY_COLORS, categoryOfGroup, type DatabaseProperty, type SelectOption } from "../reuse/database";
import type { ViewGroup } from "./model/types";
import { optionMark } from "./statusMark";

/** What the heading of a group is drawn as: its option, or in a view grouped by category the category, as on the web. */
export function groupOption(prop: DatabaseProperty | undefined, key: string): Pick<SelectOption, "color" | "group"> | undefined {
  const category = prop && categoryOfGroup(prop, key);
  return category ? { color: CATEGORY_COLORS[category], group: category } : prop?.config.options?.find(({ id }) => id === key);
}

/** The name of a group, as the chip of its option or category where it has one. */
export function GroupLabel({
  prop,
  group,
  name = group.label,
  style,
  chipStyle,
}: {
  prop?: DatabaseProperty;
  group: ViewGroup;
  name?: string;
  style?: TextStyle;
  chipStyle?: TextStyle;
}) {
  const { scheme } = useAccountPresentation();
  const option = groupOption(prop, group.key);
  const chip = option && optionChip[option.color ?? "gray"];
  return (
    <Text
      numberOfLines={1}
      style={[
        styles.name,
        { color: colors.labelPrimary[scheme] },
        style,
        chip && [styles.chip, chipStyle],
        chip && { color: chip.label[scheme], backgroundColor: chip.fill[scheme] },
      ]}
    >
      {optionMark(prop, option) + name}
    </Text>
  );
}

const styles = StyleSheet.create({
  name: { flexShrink: 1 },
  chip: { paddingHorizontal: space[1], borderRadius: radius.chip, overflow: "hidden" },
});
