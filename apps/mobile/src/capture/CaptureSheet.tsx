import { type ComponentRef, useRef, useState } from "react";
import { Alert, StyleSheet, Text, TextInput } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Sheet } from "../design/Sheet";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { Banner } from "../search/states";
import { captureInput } from "../reuse/capture";
import { nativePageId } from "../sync/native";
import { CaptureDestinationPicker, useCaptureDestination, type CaptureDestinationOptions } from "./CaptureDestination";
import type { Capture, CaptureQueue } from "./queue";

type Props = { queue?: Pick<CaptureQueue, "confirm" | "edit">; edit?: Capture; destination: CaptureDestinationOptions; supported: boolean; close(): void };
const empty = { text: "", title: "", url: "" };

export function CaptureSheet({ queue, edit, destination: captureOptions, supported, close }: Props) {
  const destination = useCaptureDestination(captureOptions);
  const { scheme, t } = useAccountPresentation();
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const id = useRef<string>(undefined);
  const writing = useRef(false);
  const confirming = useRef(false);
  const initial = { text: edit?.input.text ?? "", title: edit?.input.title ?? "", url: edit?.input.url ?? "" };
  const [values, setValues] = useState(initial);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<"saved" | "failed">();
  const valid = captureInput.safeParse(values).success;
  const canQueue = !!destination.page || !destination.online;
  const dirty = values.text !== initial.text || values.title !== initial.title || values.url !== initial.url;

  function dismiss() {
    if (writing.current || confirming.current) return;
    if (!dirty) return close();
    confirming.current = true;
    Alert.alert(t("mobileCapture.discardTitle"), t("mobileCapture.discardMessage"), [
      {
        text: t("mobileCapture.keepEditing"),
        style: "cancel",
        onPress: () => {
          confirming.current = false;
        },
      },
      { text: t("mobileCapture.discard"), style: "destructive", onPress: close },
    ]);
  }

  async function submit() {
    if (!queue || writing.current || !valid || !canQueue || destination.pending) return;
    writing.current = true;
    setPending(true);
    setStatus(undefined);
    try {
      id.current ??= nativePageId();
      if (edit) {
        if (!(await queue.edit(edit.id, values, id.current))) throw new Error();
        close();
      } else {
        await queue.confirm(values, id.current);
        id.current = undefined;
        setValues(empty);
        setStatus("saved");
        field.current?.focus();
      }
    } catch {
      setStatus("failed");
    } finally {
      writing.current = false;
      setPending(false);
    }
  }

  const secondary = { color: colors.labelSecondary[scheme] };
  const filled = { color: colors.labelPrimary[scheme], backgroundColor: colors.fillSecondary[scheme] };
  const disabled = pending || !queue || !valid || !canQueue || destination.pending;
  const change = (key: keyof typeof empty, value: string) => {
    setValues((previous) => ({ ...previous, [key]: value }));
    if (status) setStatus(undefined);
  };

  return (
    <Sheet
      scheme={scheme}
      title={t(edit ? "mobileCapture.edit" : "capture.capture")}
      cancelLabel={t("common.cancel")}
      onCancel={dismiss}
      primary={{
        label: t(edit?.state === "refused" ? "mobileAuth.tryAgain" : edit ? "common.save" : "capture.add"),
        onPress: () => void submit(),
        enabled: !disabled,
      }}
      dirty={dirty || pending}
    >
      {edit?.state === "refused" && <Banner glyph="tray" message={edit.reason ?? t("mobileCapture.refused")} />}
      <CaptureDestinationPicker destination={destination} offlineDraft />
      {!supported && <Banner glyph="tray" message={t("mobileCapture.unsupported")} />}
      <TextInput
        ref={field}
        autoFocus={!!destination.page && !edit}
        accessibilityLabel={t("mobileCapture.note")}
        placeholder={t("capture.placeholder")}
        placeholderTextColor={colors.labelSecondary[scheme]}
        multiline
        maxLength={100_000}
        value={values.text}
        onChangeText={(text) => change("text", text)}
        style={[styles.input, styles.note, filled]}
      />
      <TextInput
        accessibilityLabel={t("mobileCapture.title")}
        placeholder={t("mobileCapture.title")}
        placeholderTextColor={colors.labelSecondary[scheme]}
        maxLength={500}
        value={values.title}
        onChangeText={(text) => change("title", text)}
        style={[styles.input, filled]}
      />
      <TextInput
        accessibilityLabel={t("mobileCapture.link")}
        placeholder={t("mobileCapture.link")}
        placeholderTextColor={colors.labelSecondary[scheme]}
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        maxLength={4000}
        value={values.url}
        onChangeText={(text) => change("url", text)}
        style={[styles.input, filled]}
      />
      {status && (
        <Text accessibilityRole="alert" style={[styles.destination, status === "failed" ? { color: colors.danger[scheme] } : secondary]}>
          {t(status === "saved" ? "mobileCapture.saved" : "mobileCapture.failed")}
        </Text>
      )}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  destination: { fontSize: typography.toolbarSubtitle.size, lineHeight: typography.toolbarSubtitle.lineHeight },
  input: { minHeight: hitTarget.min, paddingHorizontal: space[3], paddingVertical: space[2], borderRadius: radius.row, fontSize: typography.button.size },
  note: { minHeight: 140, textAlignVertical: "top" },
});
