import { useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useColorScheme, type StyleProp, type ViewStyle } from "react-native";
import { NativeDocumentInput, type NativeDocumentInputHandle } from "../../../modules/document-input";
import { blockColor, colors, radius, space, typography, layout } from "../../design/tokens";
import type { Delivery, InputEvent, Snapshot } from "./protocol";

export interface DocumentInputHandle {
  deliver(message: Delivery): Promise<void>;
  command(command: string): Promise<void>;
  checkStep(command: object): Promise<CheckState>;
}

interface CheckState {
  matchesExpectedText: boolean;
  candidateVisible: boolean;
  selection?: import("./protocol").Selection;
  revision: number;
  marked: boolean;
  textKit2: boolean;
}

interface Props {
  ref?: Ref<DocumentInputHandle>;
  initial: Snapshot;
  onEvent(event: InputEvent): void;
  style?: StyleProp<ViewStyle>;
}

export function DocumentInput({ ref, initial, onEvent, style }: Props) {
  const view = useRef<NativeDocumentInputHandle>(null);
  const [snapshot] = useState(() => JSON.stringify(initial));
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  const appearance = useMemo(
    () =>
      JSON.stringify({
        body: typography.contentBody,
        heading1: typography.heading1,
        heading2: typography.heading2,
        heading3: typography.heading3,
        code: typography.contentCode,
        label: colors.labelPrimary[theme],
        secondary: colors.labelSecondary[theme],
        done: colors.labelDone[theme],
        tint: colors.tint[theme],
        fill: colors.fillSecondary[theme],
        separator: colors.separator[theme],
        cardRadius: radius.card,
        cardPadding: space[3],
        indent: layout.sidebarRow.indent,
        paragraphSpacing: space[1],
        palette: Object.fromEntries(Object.entries(blockColor).map(([name, pair]) => [name, { text: pair.text[theme], background: pair.background[theme] }])),
      }),
    [theme],
  );

  useImperativeHandle(
    ref,
    () => ({
      async deliver(message) {
        await view.current?.deliver(JSON.stringify(message));
      },
      async command(command) {
        await view.current?.command(command);
      },
      async checkStep(command) {
        if (!view.current) throw new Error("Document input view is not mounted");
        return JSON.parse(await view.current.checkStep(JSON.stringify(command)));
      },
    }),
    [],
  );

  return (
    <NativeDocumentInput
      ref={view}
      snapshot={snapshot}
      appearance={appearance}
      style={style}
      onInputEvent={({ nativeEvent }) => onEvent(JSON.parse(nativeEvent.json) as InputEvent)}
    />
  );
}
