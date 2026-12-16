import { useState } from "react";
import { ANNOTATION_COLORS, QUOTE_TARGETS, READER_ZOOMS, type AnnotationColor, type ReaderSettingsInput, type ReaderZoom } from "../../reuse/account";
import { intlLocale, numberFormat } from "../../reuse/i18n";
import { annotationColor } from "../../design/tokens";
import { useAccountPresentation } from "./AccountProvider";
import { readerPreferences } from "./model";
import { Choices, SettingsGroup, SettingsInput, SettingsSwitch } from "./SettingsUI";

function ColorLabel({ color, value, onSave }: { color: AnnotationColor; value: string; onSave: (value: string) => void }) {
  const { t } = useAccountPresentation();
  const [draft, setDraft] = useState(value);
  return (
    <SettingsInput
      label={t("reading.colorLabel", { color: t(`reader.color.${color}`) })}
      swatch={annotationColor[color]}
      multiline
      scrollEnabled={false}
      submitBehavior="blurAndSubmit"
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
  const zooms: ReaderZoom[] = [...READER_ZOOMS, 1];
  if (!zooms.includes(settings.defaultZoom)) zooms.push(settings.defaultZoom);
  const percent = numberFormat({ style: "percent", maximumFractionDigits: 2 }, intlLocale(locale));
  return (
    <>
      <SettingsGroup title={t("reading.title")} footer={t("mobileAccount.readerLocal")}>
        <Choices
          label={t("reading.defaultZoom")}
          segmented={zooms.length === 3}
          choices={zooms.map((value) => ({
            value,
            label: value === "fit-width" ? t("reader.fitWidth") : value === "fit-page" ? t("reader.fitPage") : percent.format(value),
          }))}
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
      </SettingsGroup>
      <SettingsGroup title={t("reading.colors")} footer={t("reading.colorsHelp")}>
        <Choices
          label={t("reading.defaultColor")}
          choices={ANNOTATION_COLORS.map((value) => ({ value, label: t(`reader.color.${value}`), swatch: annotationColor[value] }))}
          value={settings.defaultColor}
          onChange={(defaultColor) => save({ defaultColor })}
        />
        {ANNOTATION_COLORS.map((color) => (
          <ColorLabel
            key={`${color}:${settings.colorLabels[color]}`}
            color={color}
            value={settings.colorLabels[color]}
            onSave={(value) => save({ colorLabels: { [color]: value } })}
          />
        ))}
      </SettingsGroup>
    </>
  );
}
