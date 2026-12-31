import { StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices } from "../../account/preferences/SettingsUI";
import { colors, space } from "../../design/tokens";
import type { DatabaseProperty } from "../../reuse/database";
import {
  arrangedHeader,
  pinnedColumns,
  PRESENTATION_MAX_PINNED,
  setHeader,
  stepPinned,
  unpinProperty,
  type LayoutHeader,
  type PresentationDocument,
  type Step,
} from "../../reuse/presentation";
import { nativePageId } from "../../sync/native";
import { Action, Note, SettingsGroup, SwitchRow } from "../view-config/controls";
import { ICON_NAMES } from "./editor";
import { StepButtons } from "./StepButtons";

const icons = Object.keys(ICON_NAMES) as LayoutHeader["icon"][];

/** The header of the pages: where the icon stands, the cover, and the properties under the title in their order. */
export function ArrangeHeader({
  draft,
  properties,
  change,
  moved,
  openPin,
}: {
  draft: PresentationDocument;
  /** Those the editor arranges. */
  properties: readonly DatabaseProperty[];
  change: (step: (document: PresentationDocument) => PresentationDocument) => void;
  /** One of the pinned was moved: where it stands now is read out. */
  moved: (next: PresentationDocument, propertyId: string) => void;
  openPin: () => void;
}) {
  const { t, scheme } = useAccountPresentation();
  const { icon, cover } = arrangedHeader(draft);
  const pinned = pinnedColumns(draft, properties);
  const step = (id: string, by: Step) => {
    const next = stepPinned(draft, properties, id, by);
    return next === draft ? undefined : () => moved(next, id);
  };
  return (
    <>
      <View style={own.group}>
        <Note>{t("arrange.icon")}</Note>
        <Choices
          label={t("arrange.icon")}
          hideLabel
          segmented
          choices={icons.map((value) => ({ value, label: t(ICON_NAMES[value]) }))}
          value={icon}
          onChange={(icon) => change((now) => setHeader(now, { icon }, nativePageId))}
        />
      </View>
      <SettingsGroup>
        <SwitchRow label={t("arrange.cover")} value={cover} change={(cover) => change((now) => setHeader(now, { cover }, nativePageId))} last />
      </SettingsGroup>
      <View style={own.group}>
        <Text accessibilityRole="header" style={[own.title, { color: colors.labelPrimary[scheme] }]}>
          {t("arrange.pinned")}
        </Text>
        <Note>{t("arrange.pinnedHelp", { count: PRESENTATION_MAX_PINNED })}</Note>
        {pinned.map((id) => {
          const name = properties.find((property) => property.id === id)!.name || t("common.untitled");
          return (
            <View key={id} testID={"pinned:" + id} style={[own.line, { borderColor: colors.separator[scheme] }]}>
              <Text style={[own.name, { color: colors.labelPrimary[scheme] }]}>{name}</Text>
              <StepButtons
                name={name}
                up={step(id, -1)}
                down={step(id, 1)}
                remove={{ label: t("arrange.unpin", { name }), press: () => change((now) => unpinProperty(now, properties, id)) }}
              />
            </View>
          );
        })}
        <Action label={t("arrange.pin")} press={openPin} disabled={pinned.length >= PRESENTATION_MAX_PINNED} />
      </View>
    </>
  );
}

const own = StyleSheet.create({
  group: { gap: space[2] },
  title: { fontWeight: "600" },
  line: { flexDirection: "row", alignItems: "center", gap: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  name: { flex: 1, minWidth: 0 },
});
