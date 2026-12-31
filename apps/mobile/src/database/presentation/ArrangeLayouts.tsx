import { Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, radius, space } from "../../design/tokens";
import {
  arrangedLayout,
  controllingColumns,
  PRESENTATION_MAX_LAYOUTS,
  ruleCanHold,
  ruledLayouts,
  ruleIsTaken,
  stepLayout,
  type PresentationDocument,
  type PresentationLayout,
  type Step,
} from "../../reuse/presentation";
import type { MessageKey } from "../../reuse/i18n";
import { Action, Note } from "../view-config/controls";
import { conditionText, layoutName, type Names } from "./editor";
import { StepButtons } from "./StepButtons";

/** Why a layout is never used, whatever the items are. It stays until somebody changes or deletes it. */
export const unusedLayout = (
  document: PresentationDocument,
  { id, when }: PresentationLayout,
  { properties }: Pick<Names, "properties">,
): MessageKey | undefined => when && (!ruleCanHold(when, properties) ? "arrange.ruleGone" : ruleIsTaken(document, id) ? "arrange.ruleTaken" : undefined);

/** The layouts in the order they are asked in, and the one for all other items as the last. */
export function ArrangeLayouts({
  document,
  shown,
  names,
  open,
  moved,
  add,
}: {
  document: PresentationDocument;
  /** The one whose page is arranged. */
  shown: string;
  names: Names;
  open: (id: string) => void;
  moved: (next: PresentationDocument, id: string) => void;
  add: () => void;
}) {
  const { t, scheme } = useAccountPresentation();
  const ruled = ruledLayouts(document);
  const full = document.layouts.length >= PRESENTATION_MAX_LAYOUTS;
  const step = (id: string, by: Step) => {
    const next = stepLayout(document, id, by);
    return next === document ? undefined : () => moved(next, id);
  };
  return (
    <>
      <Note>{t(ruled.length ? "arrange.layoutsHelp" : "arrange.layoutsIntro")}</Note>
      {ruled.length > 0 && (
        <View>
          {[...ruled, arrangedLayout(document)!].map((layout) => {
            const { id, when } = layout;
            const name = layoutName(document, layout, names, t);
            const unused = unusedLayout(document, layout, names);
            const details = unused ? t(unused) : when ? conditionText(when, names, t) : t("arrange.otherItemsHelp");
            return (
              <View key={id} testID={"layout:" + id} style={[own.line, { borderColor: colors.separator[scheme] }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={[name, details].filter(Boolean).join(", ")}
                  accessibilityHint={t("arrange.settings", { name })}
                  accessibilityState={{ selected: id === shown }}
                  onPress={() => open(id)}
                  style={({ pressed }) => [own.name, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
                >
                  <View style={own.symbol}>{id === shown && <NativeShellSymbol name="checkmark" color={colors.tint[scheme]} style={own.symbol} />}</View>
                  <View pointerEvents="none" style={own.texts}>
                    <Text style={[own.title, { color: colors.labelPrimary[scheme] }]}>{name}</Text>
                    {!!details && <Text style={[own.details, { color: unused ? colors.danger[scheme] : colors.labelSecondary[scheme] }]}>{details}</Text>}
                  </View>
                </Pressable>
                {when && <StepButtons name={name} up={step(id, -1)} down={step(id, 1)} />}
              </View>
            );
          })}
        </View>
      )}
      {controllingColumns(document, names.properties).length ? (
        <Action label={t("arrange.newLayout")} press={add} disabled={full} />
      ) : (
        <Note>{t("arrange.noColumn")}</Note>
      )}
      {full && <Note>{t("arrange.tooManyLayouts", { count: PRESENTATION_MAX_LAYOUTS })}</Note>}
    </>
  );
}

const own = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", gap: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  name: {
    flex: 1,
    minWidth: 0,
    minHeight: hitTarget.min,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    paddingVertical: space[2],
    borderRadius: radius.row,
  },
  symbol: { width: 18, height: 18 },
  texts: { flex: 1, minWidth: 0, gap: space[0.5] },
  title: { fontWeight: "600" },
  details: { fontSize: 13 },
});
