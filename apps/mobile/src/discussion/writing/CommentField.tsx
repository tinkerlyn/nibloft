import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { AccessibilityInfo, Image, Keyboard, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type ViewInstance } from "react-native";
import { connectionKeychain, type DroppedFile } from "../../../modules/connection-keychain";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { FileDropView } from "../../database/files/FileDrop";
import { SeenContext } from "../../database/page/seen";
import { pickErrors, type PickError, type PickSource } from "../../database/files/staging";
import { PageAction, PageMenu } from "../../design/PageAction";
import { colors, hitTarget, layout, radius, space } from "../../design/tokens";
import { MentionList, useMentionList, type MentionAccount } from "../../document/edit/MentionList";
import type { MentionPages } from "../../document/edit/mentions";
import { DocumentInput, type DocumentInputHandle } from "../../document/input/DocumentInput";
import type { InputEvent, Refusal } from "../../document/input/protocol";
import type { CommentText } from "../../reuse/comments";
import type { MessageKey } from "../../reuse/i18n";
import { COMMENT_FILES_MAX, isCommentPicture, type CommentFile } from "../../reuse/personal";
import { useCommentPicture } from "../CommentFiles";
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
  /** What is known of the files in it, by their ids. */
  files?: ReadonlyMap<string, CommentFile>;
  /** Keeps up to `most` files that are chosen now, or these. Undefined where it takes none. */
  onAttach?(from: PickSource | readonly DroppedFile[], most: number): Promise<{ kept: CommentFile[] } | { error: PickError } | null>;
  onAttached(files: readonly CommentFile[]): void;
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
/** The side of what shows a file under the field. */
const TILE = 64;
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
  files,
  onAttach,
  onAttached,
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

  const { pasted, adding, notice } = state;
  useEffect(() => {
    if (!notice) return;
    AccessibilityInfo.announceForAccessibility(notice);
    const timer = setTimeout(() => draft.tell(), 5_000);
    return () => clearTimeout(timer);
  }, [notice, draft]);
  useEffect(() => {
    if (pasted) AccessibilityInfo.announceForAccessibility(t("comments.pastedCode"));
  }, [pasted, t]);

  const send = () => {
    if (busy || draft.state().adding || draft.state().empty || draft.fence()) return;
    onSend(async () => {
      const comment = await draft.finish();
      if (comment.body.length <= BODY_LIMIT) return comment;
      draft.tell(t("mobileDiscussion.tooLong"));
      return undefined;
    });
  };
  const attach = async (source: PickSource | (() => Promise<{ files: readonly DroppedFile[]; failed: number }>)) => {
    if (!onAttach || busy) return;
    const room = COMMENT_FILES_MAX - draft.state().files.length;
    const full = () => draft.tell(t("comments.filesMax", { max: COMMENT_FILES_MAX }));
    if (room <= 0) return full();
    if (!draft.startAdding()) return;
    try {
      const found = typeof source === "string" ? undefined : await source();
      const result = await onAttach(found ? found.files.slice(0, room) : (source as PickSource), room);
      if (result && "error" in result) draft.tell(t(pickErrors[result.error]));
      else if (result?.kept.length) onAttached(result.kept);
      if (found?.failed) draft.tell(t("mobilePageFiles.dropFailed", { count: found.failed }));
      if (found && found.files.length > room) full();
    } catch {
      draft.tell(t("mobileImport.pickFailed"));
    } finally {
      draft.endAdding();
      focus();
    }
  };
  const run = (command: string) => void input.current?.command(command).catch(() => undefined);

  const composer = useRef<ViewInstance>(null);
  // On an item's page, which scrolls: the whole field, with its buttons, stays above the keyboard while somebody writes in it.
  const page = useContext(SeenContext);
  const writtenIn = useRef(false);
  const keepInSight = () => {
    if (writtenIn.current && composer.current) page?.keepInSight(composer.current);
  };
  useLayoutEffect(() => {
    const field = composer.current;
    return () => {
      if (field) page?.letGo(field);
    };
  }, [page]);

  const onEvent = (event: InputEvent) => {
    if (wanted.current) focus();
    if (event.type === "selection") {
      writtenIn.current = event.selectionIntent.focused === true;
      if (!writtenIn.current && composer.current) page?.letGo(composer.current);
    }
    keepInSight();
    if (mentions.receive(event)) return;
    switch (event.type) {
      case "submit":
        return send();
      case "cancel":
        return onCancel();
      case "pasteFiles":
        return void attach(() => connectionKeychain.pastedFiles());
      case "height":
        return setText(event.offset);
      case "refused": {
        const key = mentions.refused() && event.reason === "conflict" ? "mobileDocumentEditor.refused.changed" : refusals[event.reason];
        if (key) draft.tell(t(key));
        return;
      }
      case "selection":
        setFocused(event.selectionIntent.focused === true);
        break;
    }
    draft.receive(event);
  };

  // The "@" list stands over what is above the field, or under it where that is more: the field itself is too small for it.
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

  const disabled = busy || adding || state.empty;
  const bar = state.formatting && roomForBar && (focused || editing || !state.empty);
  const shown = roomForBar ? state.files.flatMap((id) => files?.get(id) ?? []) : [];
  const most = shown.length ? Math.max(hitTarget.min, maxHeight - TILE - space[1]) : maxHeight;
  const height = Math.min(Math.max(hitTarget.min, text + 2), most);
  const takes = !!onAttach && state.formatting;
  const sources = takes
    ? JSON.stringify([
        { id: "photos", title: t("mobileDatabase.addFromPhotos"), symbol: "photo.on.rectangle" },
        ...(connectionKeychain.cameraAvailable() ? [{ id: "camera", title: t("mobilePageFiles.takePhoto"), symbol: "camera" }] : []),
        { id: "files", title: t("mobileDatabase.addFromFiles"), symbol: "folder" },
      ])
    : undefined;
  return (
    <FileDropView enabled={takes && !busy && !adding} onFiles={({ nativeEvent }) => void attach(async () => nativeEvent)} style={styles.composer}>
      <View ref={composer} onLayout={keepInSight} style={styles.composer}>
        {(notice || adding) && <Caption live>{notice ?? t("comments.addingFile")}</Caption>}
        <View style={styles.row} onLayout={({ nativeEvent }) => setRow(nativeEvent.layout.y)}>
          <PageAction scheme={scheme} label={t("common.cancel")} symbol="xmark" onPress={onCancel} />
          <View
            onLayout={({ nativeEvent: { layout } }) => setPlace({ x: layout.x, y: layout.y })}
            style={[styles.field, { height, backgroundColor: colors.background[scheme], borderColor: colors.separator[scheme] }]}
          >
            <DocumentInput ref={input} initial={initial} onEvent={onEvent} comment={{ label, placeholder, files: takes }} style={styles.input} />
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
        {shown.length > 0 && (
          <ScrollView
            horizontal
            keyboardShouldPersistTaps="always"
            showsHorizontalScrollIndicator={false}
            style={styles.bar}
            contentContainerStyle={styles.tiles}
          >
            {shown.map((file) => (
              <AddedFile key={file.id} file={file} disabled={busy} onRemove={() => draft.removeFile(file.id)} />
            ))}
          </ScrollView>
        )}
        {bar && (
          <View style={styles.bars}>
            {/* Not in the row that scrolls: in a narrow panel it would be out of sight. */}
            {sources && (
              <PageMenu
                scheme={scheme}
                label={t("comments.addFile")}
                symbol="paperclip"
                menu={sources}
                onPick={(source) => void attach(source as PickSource)}
              />
            )}
            <ScrollView
              horizontal
              keyboardShouldPersistTaps="always"
              showsHorizontalScrollIndicator={false}
              style={styles.tools}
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
          </View>
        )}
        {mentions.list && mention && frame.width > 0 && <MentionList {...mentions.list} mention={mention} view={frame} pages={pages} />}
      </View>
    </FileDropView>
  );
}

/** A picture or a file in the comment that is written, with a way to take it out. */
function AddedFile({ file, disabled, onRemove }: { file: CommentFile; disabled: boolean; onRemove(): void }) {
  const { scheme, t } = useAccountPresentation();
  const { filename: name } = file;
  const uri = useCommentPicture(file)?.uri;
  return (
    <View
      style={[styles.tile, { borderColor: colors.separator[scheme], backgroundColor: colors.fillSecondary[scheme] }, !isCommentPicture(file) && styles.named]}
    >
      {uri ? (
        <Image accessibilityRole="image" accessibilityLabel={name} accessible source={{ uri }} resizeMode="cover" style={styles.fill} />
      ) : isCommentPicture(file) ? (
        <NativeShellSymbol name="photo" color={colors.labelSecondary[scheme]} style={styles.sendIcon} />
      ) : (
        <View accessible accessibilityLabel={name} style={styles.name}>
          <NativeShellSymbol name="doc" color={colors.labelSecondary[scheme]} style={styles.sendIcon} />
          <Text numberOfLines={2} ellipsizeMode="middle" dynamicTypeRamp="caption1" style={{ flexShrink: 1, color: colors.labelPrimary[scheme] }}>
            {name}
          </Text>
        </View>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("comments.removeFile", { name })}
        disabled={disabled}
        hitSlop={{ left: space[2], bottom: space[2] }}
        onPress={onRemove}
        style={styles.remove}
      >
        <View style={[styles.cross, { backgroundColor: colors.background[scheme] }]}>
          <NativeShellSymbol name="xmark.circle.fill" color={colors.labelSecondary[scheme]} style={styles.sendIcon} />
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  // The "@" list goes over what comes after it.
  composer: { gap: space[1], zIndex: 1 },
  row: { flexDirection: "row", alignItems: "flex-end" },
  field: { flex: 1, borderWidth: 1, borderRadius: radius.row, overflow: "hidden" },
  input: { flex: 1 },
  bars: { flexDirection: "row" },
  bar: { flexGrow: 0 },
  tools: { flex: 1 },
  tool: { alignItems: "center" },
  tiles: { gap: space[2], paddingHorizontal: space[1] },
  tile: {
    width: TILE,
    height: TILE,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.row,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  named: { width: 2.5 * TILE },
  name: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[1], paddingStart: space[2], paddingEnd: hitTarget.min },
  fill: { width: "100%", height: "100%" },
  remove: { position: "absolute", top: 0, end: 0, width: 36, height: 36, alignItems: "flex-end", padding: space[1] },
  cross: { borderRadius: radius.row },
  submit: { minHeight: hitTarget.min, minWidth: hitTarget.min, alignItems: "center", justifyContent: "center", borderRadius: radius.row },
  sendIcon: { width: layout.toolbar.iconSize + space[1], height: layout.toolbar.iconSize + space[1] },
});
