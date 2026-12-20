import type { ReactNode } from "react";
import { Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { intlLocale } from "../../reuse/database";
import type { Translate } from "../../sidebar/model";
import type { FileCellRuntime } from "./native";
import { describeFileRefusal } from "./refusals";
import type { KeptFile } from "./uploads";

/** Refused attachments in Changes not sent: the row, the property, why, and Retry or Discard. */
export function FileCellRefusals({
  files,
  runtime,
  t,
  button,
  style,
  titleStyle,
  textStyle,
  failed,
}: {
  files: readonly KeptFile[];
  runtime: FileCellRuntime | undefined;
  t: Translate;
  button: (label: string, press: () => void) => ReactNode;
  style: StyleProp<ViewStyle>;
  titleStyle: StyleProp<TextStyle>;
  textStyle: StyleProp<TextStyle>;
  failed: (error: unknown) => void;
}) {
  const { locale } = useAccountPresentation();
  const bytes = (value: number) =>
    new Intl.NumberFormat(intlLocale(locale, null), { style: "unit", unit: "megabyte", maximumFractionDigits: 0 }).format(value / 1048576);
  return files.map((file) => {
    const { title, label, message, canRetry } = describeFileRefusal(file, t, bytes);
    return (
      <View key={file.id} style={style}>
        <Text style={titleStyle}>{title}</Text>
        <Text style={textStyle}>{label}</Text>
        <Text style={textStyle}>{message}</Text>
        {canRetry && runtime && button(t("surfaceSync.retry"), () => void runtime.uploads.retry(file.id).catch(failed))}
        {runtime && button(t("mobileSidebar.discard"), () => void runtime.uploads.discard(file.id).catch(failed))}
      </View>
    );
  });
}
