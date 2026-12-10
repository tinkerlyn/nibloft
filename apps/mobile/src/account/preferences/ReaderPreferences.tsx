import { useState } from "react";
import { ANNOTATION_COLORS, QUOTE_TARGETS, READER_ZOOMS, type AnnotationColor, type ReaderSettingsInput, type ReaderZoom } from "../../reuse/account";
import { useAccountPresentation } from "./AccountProvider";
import { readerPreferences } from "./model";
import { Choices, SettingsGroup, SettingsInput, SettingsSwitch, SettingsText } from "./SettingsUI";

function ColorLabel({ color, value, onSave }: { color: AnnotationColor; value: string; onSave: (value: string) => void }) {
  const { t } = useAccountPresentation();
  const [draft, setDraft] = useState(value);
  return (
    <SettingsInput
      label={t("reading.colorLabel", { color: t(`reader.color.${color}`) })}
      value={draft}
      onChangeText={setDraft}
      maxLength={60}
      onEndEditing={({ nativeEvent }) => {
        if (nativeEvent.text.trim() !== value) onSave(nativeEvent.text.trim());
      }}
    />
  );
}

export function ReaderPreferences({ input, save }: { input: ReaderSettingsInput; save: (input: ReaderSettingsInput) => void }) {
  const { t, locale } = useAccountPresentation();
  const settings = readerPreferences(input, locale);
  const zooms: readonly ReaderZoom[] = [...READER_ZOOMS, 1];
  return (
    <SettingsGroup title={t("reading.title")}>
      <SettingsText kind="detail">{t("mobileAccount.readerLocal")}</SettingsText>
      <Choices
        label={t("reading.defaultZoom")}
        choices={zooms.map((value) => ({ value, label: value === "fit-width" ? t("reader.fitWidth") : value === "fit-page" ? t("reader.fitPage") : "100%" }))}
        value={settings.defaultZoom}
        onChange={(defaultZoom) => save({ defaultZoom })}
      />
      <Choices
        label={t("reading.quoteTarget")}
        choices={QUOTE_TARGETS.map((value) => ({ value, label: t(value === "ask" ? "reading.quoteAsk" : "reading.quoteSidePane") }))}
        value={settings.quoteTarget}
        onChange={(quoteTarget) => save({ quoteTarget })}
      />
      <SettingsSwitch label={t("reading.dim")} value={settings.dimPagesInDarkMode} onChange={(dimPagesInDarkMode) => save({ dimPagesInDarkMode })} />
      <SettingsSwitch
        label={t("reading.showOthers")}
        value={settings.showOthersAnnotations}
        onChange={(showOthersAnnotations) => save({ showOthersAnnotations })}
      />
      <Choices
        label={t("reading.defaultColor")}
        choices={ANNOTATION_COLORS.map((value) => ({ value, label: t(`reader.color.${value}`) }))}
        value={settings.defaultColor}
        onChange={(defaultColor) => save({ defaultColor })}
      />
      <SettingsText kind="detail">{t("reading.colorsHelp")}</SettingsText>
      {ANNOTATION_COLORS.map((color) => (
        <ColorLabel
          key={`${color}:${settings.colorLabels[color]}`}
          color={color}
          value={settings.colorLabels[color]}
          onSave={(value) => save({ colorLabels: { [color]: value } })}
        />
      ))}
    </SettingsGroup>
  );
}
