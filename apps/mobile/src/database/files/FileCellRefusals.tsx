import type { ReactNode } from "react";
import { Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { intlLocale } from "../../reuse/database";
import type { Translate } from "../../sidebar/model";
import type { FileCellRuntime } from "./native";
import type { RefusedFileChange } from "./page/changes";
import { describeFileChange, describeFileRefusal, describeHeldFile } from "./refusals";
import type { KeptFile } from "./uploads";

/**
 * Refused attachments in Changes not sent: the row, the property, why, and Retry or Discard. A file whose cell edit
 * the server refused (`held`) offers Add again, which adds it to the cell as it is now, never Replace. Held files are
 * read from the replica, so their buttons work before the upload runtime opens and on a server without resumable
 * uploads.
 */
export function FileCellRefusals({
  files,
  changes = [],
  held,
  runtime,
  t,
  button,
  style,
  titleStyle,
  textStyle,
  failed,
}: {
  files: readonly KeptFile[];
  /** Files of items that were not renamed or deleted. */
  changes?: readonly RefusedFileChange[];
  held?: { files: readonly KeptFile[]; addAgain(id: string): Promise<void>; discard(id: string): Promise<void> };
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
  const heldEntries = (held?.files ?? []).map((file) => {
    const { title, label, message, retryLabel } = describeHeldFile(file, t);
    return (
      <View key={file.id} style={style}>
        <Text style={titleStyle}>{title}</Text>
        <Text style={textStyle}>{label}</Text>
        <Text style={textStyle}>{message}</Text>
        {button(retryLabel, () => void held!.addAgain(file.id).catch(failed))}
        {button(t("mobileSidebar.discard"), () => void held!.discard(file.id).catch(failed))}
      </View>
    );
  });
  const refusedEntries = files.map((file) => {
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
  const changeEntries = changes.map((change) => {
    const { title, label, message, asks, retryLabel } = describeFileChange(change, t);
    return (
      <View key={change.id} style={style}>
        <Text style={titleStyle}>{title}</Text>
        <Text style={textStyle}>{label}</Text>
        <Text style={textStyle}>{message}</Text>
        {retryLabel && runtime && button(retryLabel, () => void runtime.page.retry(change.id, asks).catch(failed))}
        {runtime && button(t("mobileSidebar.discard"), () => void runtime.page.discard(change.id).catch(failed))}
      </View>
    );
  });
  return [...heldEntries, ...refusedEntries, ...changeEntries];
}
