import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { breakpoints, colors, radius, space } from "../../design/tokens";
import { conditionOf, type PresentationDocument } from "../../reuse/presentation";
import { Action, Note } from "../view-config/controls";
import { conditionText, editorLists, headerLines, sectionDetails, sectionTitle, type Names } from "./editor";

/** An arrangement in words: its header, its sections with their properties, and what each depends on. */
function Outline({ title, document, names }: { title: string; document: PresentationDocument | null; names: Names }) {
  const { t, scheme } = useAccountPresentation();
  const primary = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const header = document ? headerLines(document, names.properties, t) : [];
  return (
    <View style={[own.outline, { borderColor: colors.separator[scheme] }]}>
      <Text accessibilityRole="header" style={[own.title, primary]}>
        {title}
      </Text>
      {!document && <Text style={secondary}>{t("mobileArrange.standardPage")}</Text>}
      {header.length > 0 && (
        <View style={own.section}>
          <Text accessibilityRole="header" style={[own.name, primary]}>
            {t("arrange.header")}
          </Text>
          {header.map((line) => (
            <Text key={line} style={primary}>
              {line}
            </Text>
          ))}
        </View>
      )}
      {document &&
        editorLists(document, names.properties).map(({ section, ids }) => {
          if (!section && !ids.length) return null;
          const details = section && sectionDetails(document, section, names, t);
          return (
            <View key={section?.id ?? "more"} style={own.section}>
              <Text accessibilityRole="header" style={[own.name, primary]}>
                {sectionTitle(section, t)}
              </Text>
              {!!details && <Text style={[own.small, secondary]}>{details}</Text>}
              {!ids.length && <Text style={[own.small, secondary]}>{t("arrange.empty")}</Text>}
              {ids.map((id) => {
                const show = section?.items.find(({ propertyId }) => propertyId === id)?.show;
                const more = [show && show !== "always" && t(`arrange.${show}`), conditionText(conditionOf(document, id), names, t)]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <Text key={id} style={primary}>
                    {names.properties.find((property) => property.id === id)!.name || t("common.untitled")}
                    {!!more && <Text style={[own.small, secondary]}>{"  " + more}</Text>}
                  </Text>
                );
              })}
            </View>
          );
        })}
    </View>
  );
}

/** A change in "Not sent": both arrangements, and what can be done. Neither goes away without being chosen against. */
export function ArrangementReview({
  mine,
  present,
  names,
  reason,
  conflict,
  use,
  change,
  keep,
  busy,
  repair,
}: {
  mine: PresentationDocument | null;
  present: PresentationDocument | null;
  names: Names;
  reason: string;
  /** Somebody else saved in between. */
  conflict: boolean;
  /** Undefined: this person can't change it any more. */
  use?: () => void;
  change?: () => void;
  keep: () => void;
  busy: boolean;
  /** Something it asks for is gone: it can only be used after a change. */
  repair: boolean;
}) {
  const { t } = useAccountPresentation();
  const { width } = useWindowDimensions();
  return (
    <>
      <Note alert>{reason}</Note>
      <Note>{t("mobileArrange.refused")}</Note>
      <View style={[own.both, width >= breakpoints.medium && own.beside]}>
        <Outline title={t("mobileArrange.mine")} document={mine} names={names} />
        <Outline title={t("mobileArrange.present")} document={present} names={names} />
      </View>
      {!use && <Note>{t("mobileArrange.unavailable")}</Note>}
      {use && repair && <Note>{t("mobileArrange.repair")}</Note>}
      {use && !repair && (
        <View style={own.choice}>
          <Action label={t("mobileArrange.useMine")} press={use} disabled={busy} />
          <Note>{t("mobileArrange.useMineHelp")}</Note>
        </View>
      )}
      {use && change && <Action label={t("mobileArrange.changeMine")} press={change} disabled={busy} />}
      <View style={own.choice}>
        <Action label={t(conflict ? "mobileArrange.keepTheirs" : "mobileArrange.keepPresent")} press={keep} disabled={busy} />
        <Note>{t("mobileArrange.keepHelp")}</Note>
      </View>
    </>
  );
}

const own = StyleSheet.create({
  both: { gap: space[3] },
  beside: { flexDirection: "row", alignItems: "flex-start" },
  outline: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    gap: space[2],
    padding: space[3],
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.card,
  },
  title: { fontWeight: "600", fontSize: 17 },
  section: { gap: space[1], paddingTop: space[1] },
  name: { fontWeight: "600" },
  small: { fontSize: 13 },
  choice: { gap: space[1] },
});
