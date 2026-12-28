import type { ComponentType, ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, space } from "../design/tokens";
import { keyProblemText, refusedKeysShown, type KeyImportPreview, type RefusedKeys } from "../reuse/rowKeys";

type Parts = {
  Copy: ComponentType<{ children: ReactNode; header?: boolean }>;
  Option: ComponentType<{ label: string; detail: string; checked: boolean; disabled: boolean; onPress(): void }>;
};

/** The keys of a file that can't be kept, with their lines and the reasons. */
export function RefusedKeyList({ keys, Copy }: { keys: RefusedKeys } & Pick<Parts, "Copy">) {
  const { t, scheme } = useAccountPresentation();
  return (
    <View accessibilityLiveRegion="polite" style={styles.list}>
      <Copy>{t("import.keysRefused", { count: keys.total })}</Copy>
      {keys.rows.map((problem, index) => (
        <View key={index} style={[styles.line, { borderColor: colors.separator[scheme] }]}>
          <Copy>{(problem.line === undefined ? "" : t("import.line", { line: problem.line }) + " · ") + keyProblemText(problem, t)}</Copy>
        </View>
      ))}
      {keys.total > keys.rows.length && <Copy>{t("property.oneEntryMore", { count: keys.total - keys.rows.length })}</Copy>}
      <Copy>{t("import.keysFix")}</Copy>
    </View>
  );
}

/** A CSV file with keys for an ID column (WEB-7): whether its rows keep them, and which can't be had, before anything is written. */
export function KeyChoice({
  preview: { columns, kept, without, problems },
  keep,
  choose,
  Copy,
  Option,
}: { preview: KeyImportPreview; keep: boolean | null; choose: (keep: boolean) => void } & Parts) {
  const { t } = useAccountPresentation();
  return (
    <View style={styles.list}>
      <Copy header>{t("import.keys")}</Copy>
      <Copy>{t("import.keysFound", { count: kept, names: columns.join(", ") })}</Copy>
      {problems.length > 0 && <RefusedKeyList keys={{ total: problems.length, rows: problems.slice(0, refusedKeysShown) }} Copy={Copy} />}
      <View accessibilityRole="radiogroup" accessibilityLabel={t("import.keys")} style={styles.list}>
        <Option
          label={t("import.keysKeep")}
          detail={[without > 0 && t("import.keysWithout", { count: without }), t("import.keysKeepHelp")].filter(Boolean).join(" ")}
          checked={keep === true}
          disabled={problems.length > 0}
          onPress={() => choose(true)}
        />
        <Option label={t("import.keysNew")} detail={t("import.keysNewHelp")} checked={keep === false} disabled={false} onPress={() => choose(false)} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: space[2] },
  line: { paddingVertical: space[1.5], borderTopWidth: StyleSheet.hairlineWidth },
});
