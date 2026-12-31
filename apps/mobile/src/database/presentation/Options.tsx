import type { ReactElement } from "react";
import { FlatList, StyleSheet } from "react-native";
import { space } from "../../design/tokens";
import { Action, type Choice } from "../view-config/controls";

/** One of a list, on a screen of its own. `value`: the present one, where there is one. */
export function Options({
  options,
  value,
  note,
  choose,
}: {
  options: readonly Choice[];
  value?: string;
  note?: ReactElement | false;
  choose: (id: string) => void;
}) {
  return (
    <FlatList
      style={styles.fill}
      contentContainerStyle={styles.content}
      data={options}
      keyExtractor={({ id }) => id}
      ListFooterComponent={note || undefined}
      renderItem={({ item: { id, label } }) => <Action label={label} selected={value === undefined ? undefined : id === value} press={() => choose(id)} />}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minHeight: 0 },
  content: { padding: space[4], gap: space[3] },
});
