import { useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type ComponentRef, type Ref } from "react";
import { AccessibilityInfo, Keyboard, Pressable, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageAction } from "../../design/PageAction";
import { colors, hitTarget, layout, radius, space } from "../../design/tokens";
import { MentionList, useMentionList, type MentionAccount } from "../../document/edit/MentionList";
import type { MentionPages } from "../../document/edit/mentions";
import { DocumentInput, type DocumentInputHandle } from "../../document/input/DocumentInput";
import type { InputEvent, Refusal } from "../../document/input/protocol";
import type { CommentText } from "../../reuse/comments";
import type { MessageKey } from "../../reuse/i18n";
import { Caption } from "../text";
import { BODY_LIMIT, type CommentDraft, type DraftState } from "./draft";

export type CommentFieldHandle = {
  focus(): void;
  /** Ends typing. */
  leave(): void;
};

export type CommentFieldProps = {
  ref?: Ref<CommentFieldHandle>;
  draft: CommentDraft;
  /** What VoiceOver calls the field, and what an empty one says. */
  label: string;
  placeholder: string;
  /** What the button that sends it is called, and whether it is a comment that is changed. */
  sendLabel: string;
  editing: boolean;
  busy: boolean;
  /** The most the text may take before it scrolls, and whether there is room for the bar. */
  maxHeight: number;
  roomForBar: boolean;
  pageId: string;
  account: MentionAccount;
  pages?: MentionPages;
  /** `prepare` gives what is stored, or nothing when it can't be sent, which the field then says. */
  onSend(prepare: () => Promise<CommentText | undefined>): void;
  onCancel(): void;
};

type Active = keyof DraftState["active"];
/** The web's bar, in its order. "newline" is for a keyboard on the screen, which has no Shift-Return. */
const TOOLS: readonly { command: string; symbol: string; label: MessageKey; active?: Active }[] = [
  { command: "bold", symbol: "bold", label: "mobileDocumentInput.bold", active: "bold" },
  { command: "italic", symbol: "italic", label: "mobileDocumentInput.italic", active: "italic" },
  { command: "bullet", symbol: "list.bullet", label: "command.bullets", active: "bullet" },
  { command: "ordered", symbol: "list.number", label: "comments.numbers", active: "ordered" },
  { command: "quote", symbol: "text.quote", label: "comments.quote", active: "quote" },
  { command: "code", symbol: "chevron.left.forwardslash.chevron.right", label: "editor.code", active: "code" },
  { command: "codeBlock", symbol: "curlybraces.square", label: "command.code", active: "codeBlock" },
  { command: "link", symbol: "link", label: "editor.link", active: "link" },
];
/** Wide enough that a button is cut in half where not all of them fit: that shows there are more. */
function toolWidth(room: number, count: number) {
  const fit = room / hitTarget.min;
  return fit >= count || fit < 1.5 ? hitTarget.min : room / (Math.floor(fit - 0.5) + 0.5);
}
const NEW_LINE: (typeof TOOLS)[number] = { command: "softBreak", symbol: "return", label: "mobileDocumentInput.softBreak" };

const refusals: Partial<Record<Refusal, MessageKey>> = {
  "invalid-text": "link.invalid",
  "too-large": "mobileDiscussion.tooLong",
  "undo-unavailable": "mobileDocumentEditor.refused.undo",
  unsupported: "mobileDocumentEditor.refused.unsupported",
  protected: "mobileDocumentEditor.refused.other",
  "invalid-range": "mobileDocumentEditor.refused.other",
};
/** How near to the top of the window the "@" list may come. */
const EDGE = layout.toolbar.groupHeight + space[4];

/** The field a comment is written in, with what sends it, what leaves it and the formatting under it. */
export function CommentField({
  ref,
  draft,
  label,
  placeholder,
  sendLabel,
  editing,
  busy,
  maxHeight,
  roomForBar,
  pageId,
  account,
  pages,
  onSend,
  onCancel,
}: CommentFieldProps) {
  const { scheme, t } = useAccountPresentation();
  const { height: windowHeight } = useWindowDimensions();
  const input = useRef<DocumentInputHandle>(null);
  const [initial] = useState(() => draft.snapshot);
  const state = useSyncExternalStore(draft.subscribe, draft.state);
  const [text, setText] = useState(0);
  const [focused, setFocused] = useState(false);
  const [notice, setNotice] = useState<string>();
  const mentions = useMentionList({ input, pageId, account, pages, comment: state.formatting ? "all" : "people" });

  // A field that has just opened has no native view yet, and the call fails: it is made again with the first thing the view says.
  const wanted = useRef(false);
  const focus = () => {
    wanted.current = true;
    input.current?.comeBack().then(
      () => (wanted.current = false),
      () => undefined,
    );
  };
  useImperativeHandle(
    ref,
    () => ({
      focus,
      leave: () => {
        wanted.current = false;
        input.current?.leave().catch(() => undefined);
      },
    }),
    [],
  );

  useEffect(() => {
    const detach = draft.attach((delivery) => void input.current?.deliver(delivery).catch(() => undefined));
    // The name of an item came between the first drawing and now.
    if (draft.snapshot.revision !== initial.revision) draft.receive({ type: "resync" });
    return detach;
  }, [draft, initial]);

  useEffect(() => {
    if (!notice) return;
    AccessibilityInfo.announceForAccessibility(notice);
    const timer = setTimeout(() => setNotice(undefined), 5_000);
    return () => clearTimeout(timer);
  }, [notice]);
  const { pasted } = state;
  useEffect(() => {
    if (pasted) AccessibilityInfo.announceForAccessibility(t("comments.pastedCode"));
  }, [pasted, t]);

  const send = () => {
    if (busy || draft.state().empty || draft.fence()) return;
    onSend(async () => {
      const comment = await draft.finish();
      if (comment.body.length <= BODY_LIMIT) return comment;
      setNotice(t("mobileDiscussion.tooLong"));
      return undefined;
    });
  };
  const run = (command: string) => void input.current?.command(command).catch(() => undefined);

  const onEvent = (event: InputEvent) => {
    if (wanted.current) focus();
    if (mentions.receive(event)) return;
    switch (event.type) {
      case "submit":
        return send();
      case "cancel":
        return onCancel();
      case "height":
        return setText(event.offset);
      case "refused": {
        const key = mentions.refused() && event.reason === "conflict" ? "mobileDocumentEditor.refused.changed" : refusals[event.reason];
        if (key) setNotice(t(key));
        return;
      }
      case "selection":
        setFocused(event.selectionIntent.focused === true);
        break;
    }
    draft.receive(event);
  };

  // The "@" list stands over what is above the field, or under it where that is more: the field itself is too small for it.
  const composer = useRef<ComponentRef<typeof View>>(null);
  const [frame, setFrame] = useState({ width: 0, height: 0, above: 0, below: 0 });
  const [place, setPlace] = useState({ x: 0, y: 0 });
  const [row, setRow] = useState(0);
  const [barWidth, setBarWidth] = useState(0);
  const mentioned = mentions.list?.mention.id;
  useEffect(() => {
    if (mentioned === undefined) return;
    composer.current?.measureInWindow((_x, y, width, height) => {
      const end = Keyboard.metrics()?.screenY ?? windowHeight;
      setFrame({ width, height, above: Math.max(0, y - EDGE), below: Math.max(0, end - y - height) });
    });
  }, [mentioned, text, windowHeight]);
  const at = mentions.list?.mention;
  // Over the whole field, or under the line of the "@".
  const mention = at && { ...at, x: at.x + place.x, top: row + place.y, height: at.top + at.height, bottom: frame.height };

  const disabled = busy || state.empty;
  const bar = state.formatting && roomForBar && (focused || editing || !state.empty);
  const height = Math.min(Math.max(hitTarget.min, text + 2), maxHeight);
  return (
    <View ref={composer} style={styles.composer}>
      {notice && <Caption live>{notice}</Caption>}
      <View style={styles.row} onLayout={({ nativeEvent }) => setRow(nativeEvent.layout.y)}>
        <PageAction scheme={scheme} label={t("common.cancel")} symbol="xmark" onPress={onCancel} />
        <View
          onLayout={({ nativeEvent: { layout } }) => setPlace({ x: layout.x, y: layout.y })}
          style={[styles.field, { height, backgroundColor: colors.background[scheme], borderColor: colors.separator[scheme] }]}
        >
          <DocumentInput ref={input} initial={initial} onEvent={onEvent} comment={{ label, placeholder }} style={styles.input} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={sendLabel}
          accessibilityShowsLargeContentViewer
          accessibilityLargeContentTitle={sendLabel}
          accessibilityState={{ disabled }}
          disabled={disabled}
          // By way of the field, which first tells what was typed last.
          onPress={disabled ? undefined : () => run("submit")}
          style={({ pressed }) => [styles.submit, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <NativeShellSymbol
            name={editing ? "checkmark.circle.fill" : "arrow.up.circle.fill"}
            color={(disabled ? colors.labelTertiary : colors.tint)[scheme]}
            style={styles.sendIcon}
          />
        </Pressable>
      </View>
      {pasted && (
        <PageAction
          scheme={scheme}
          label={t("comments.pastedCode")}
          title={t("comments.pastedCode")}
          symbol="curlybraces.square"
          onPress={() => draft.pastedToCode()}
        />
      )}
      {bar && (
        <ScrollView
          horizontal
          keyboardShouldPersistTaps="always"
          showsHorizontalScrollIndicator={false}
          style={styles.bar}
          onLayout={({ nativeEvent }) => setBarWidth(nativeEvent.layout.width)}
          accessibilityRole="toolbar"
          accessibilityLabel={t("comments.formatting")}
        >
          {[...TOOLS, NEW_LINE].map(({ command, symbol, label, active }) => (
            <View key={command} style={[styles.tool, { width: toolWidth(barWidth, TOOLS.length + 1) }]}>
              <PageAction scheme={scheme} label={t(label)} symbol={symbol} selected={!!active && state.active[active]} onPress={() => run(command)} />
            </View>
          ))}
        </ScrollView>
      )}
      {mentions.list && mention && frame.width > 0 && <MentionList {...mentions.list} mention={mention} view={frame} pages={pages} />}
    </View>
  );
}

const styles = StyleSheet.create({
  // The "@" list goes over what comes after it.
  composer: { gap: space[1], zIndex: 1 },
  row: { flexDirection: "row", alignItems: "flex-end" },
  field: { flex: 1, borderWidth: 1, borderRadius: radius.row, overflow: "hidden" },
  input: { flex: 1 },
  bar: { flexGrow: 0 },
  tool: { alignItems: "center" },
  submit: { minHeight: hitTarget.min, minWidth: hitTarget.min, alignItems: "center", justifyContent: "center", borderRadius: radius.row },
  sendIcon: { width: layout.toolbar.iconSize + space[1], height: layout.toolbar.iconSize + space[1] },
});
