import { useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { useColorScheme, type StyleProp, type ViewStyle } from "react-native";
import { NativeDocumentInput, type NativeDocumentInputHandle } from "../../../modules/document-input";
import { blockColor, colors, optionChip, radius, space, tw, typography, layout } from "../../design/tokens";
import { t, type MessageKey } from "../../reuse/i18n";
import { blockSpace, headingGap, itemSpace } from "../read/spacing";
import type { BlockRef, Delivery, InputEvent, Selection, Snapshot } from "./protocol";

/** Every string Swift shows, by the name Swift asks for. */
const labelKeys = [
  "body",
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
  "highlight",
  "link",
  "openLink",
  "copyLink",
  "showAsChip",
  "showAsLink",
  "mention",
  "paragraph",
  "heading1",
  "heading2",
  "heading3",
  "bullet",
  "ordered",
  "task",
  "quote",
  "divider",
  "blockType",
  "toggleTask",
  "toggleTodoHint",
  "checked",
  "unchecked",
  "indent",
  "outdent",
  "undo",
  "redo",
  "softBreak",
  "forward",
  "linkTitle",
  "linkPlaceholder",
  "removeLink",
  "view",
  "cardHint",
  "unsupportedBlock",
  "protected",
] as const;

export function inputLabels(): Record<string, string> {
  return {
    ...Object.fromEntries(labelKeys.map((key) => [key, t(`mobileDocumentInput.${key}` as MessageKey)])),
    callout: t("command.callout"),
    toggle: t("command.toggle"),
    togglePlaceholder: t("toggle.placeholder"),
    expand: t("toggle.expand"),
    collapse: t("toggle.collapse"),
    codeBlock: t("command.code"),
    plainText: t("documentReader.plainText"),
    moveUp: t("block.moveUp"),
    moveDown: t("block.moveDown"),
    cancel: t("common.cancel"),
    save: t("common.save"),
  };
}

export interface DocumentInputHandle {
  deliver(message: Delivery): Promise<void>;
  command(command: string): Promise<void>;
  /** Puts a node (as JSON) in place of the "@" with this number and the word after it, or of a key (`MentionQuery`). */
  insertInline(id: number, inline: string): Promise<void>;
  /** Whether the list for the "@" shows choices, and so takes the arrow keys, Return, Tab and Escape (`listKey`). */
  setListOpen(open: boolean): Promise<void>;
  /** Scrolls to a block and colours it for a moment: the first of the refs that is on display. */
  show(refs: readonly BlockRef[]): Promise<void>;
  /** Ends typing and closes what is open for the text, before it is hidden. Resolves with whether it was being typed in. */
  leave(): Promise<boolean>;
  /** Goes on typing at the selection that was left. */
  comeBack(): Promise<void>;
  checkStep(command: object): Promise<CheckState>;
}

export interface CheckState {
  matchesExpectedText: boolean;
  candidateVisible: boolean;
  selection?: Selection;
  revision: number;
  marked: boolean;
  textKit2: boolean;
  editable: boolean;
  pasteboard?: string;
  linkPrompt: boolean;
  /** The edit menu's commands in their order, with "system" for the system's own items. */
  menu: string[];
  /** The caret is as tall as its block's font. */
  caretFitsFont: boolean;
  bar: string[];
  shortcuts: string[];
  canUndo: boolean;
  canRedo: boolean;
  /** Marker, checkbox, quote bar and card views alive. */
  decorations: number;
  matchesBlockText: boolean;
  blockDecorated: boolean;
  contentHeight: number;
  contentOffset: number;
  /** The text view's height: zero until UIKit has laid the view out. */
  height: number;
  viewport: number[];
  blockRange: number[];
}

interface Props {
  ref?: Ref<DocumentInputHandle>;
  initial: Snapshot;
  onEvent(event: InputEvent): void;
  style?: StyleProp<ViewStyle>;
  /** Selection and copy still work; nothing can be edited. */
  readOnly?: boolean;
  /** Where to scroll once the content is laid out. */
  initialScrollOffset?: number;
  /** The field of a comment: smaller, sent with Return, with the formatting that a comment has. Its name, what an empty one says, and whether files can be pasted. */
  comment?: { label: string; placeholder: string; files?: boolean };
}

export function DocumentInput({ ref, initial, onEvent, style, readOnly = false, initialScrollOffset = 0, comment }: Props) {
  const view = useRef<NativeDocumentInputHandle>(null);
  const [snapshot] = useState(() => JSON.stringify(initial));
  const [texts] = useState(inputLabels);
  const labels = JSON.stringify(comment ? { ...texts, body: comment.label, placeholder: comment.placeholder } : texts);
  const small = !!comment;
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  const appearance = useMemo(
    () =>
      JSON.stringify({
        body: small ? typography.cardBody : typography.contentBody,
        heading1: typography.heading1,
        heading2: typography.heading2,
        heading3: typography.heading3,
        code: small ? { ...typography.contentCode, size: 13, lineHeight: 20 } : typography.contentCode,
        caption: typography.cardMeta,
        label: colors.labelPrimary[theme],
        secondary: colors.labelSecondary[theme],
        done: colors.labelDone[theme],
        tint: colors.tint[theme],
        fill: colors.fillSecondary[theme],
        separator: colors.separator[theme],
        checkbox: colors.checkbox[theme],
        quoteBar: colors.quoteBar[theme],
        // The read view's quote text: web `text-neutral-600 dark:text-neutral-300`.
        quoteText: theme === "dark" ? tw.neutral300 : tw.neutral600,
        inlineCode: colors.inlineCode[theme],
        linkUnderline: colors.linkUnderline[theme],
        cardRadius: radius.card,
        cardPadding: space[3],
        indent: layout.sidebarRow.indent,
        // The read view's quote: a 4 pt bar and 16 pt of padding.
        quoteIndent: 4 + space[small ? 2 : 4],
        // The read view's callout: its corners, its padding, and the emoji in a column of its own.
        calloutRadius: radius.popover,
        calloutPadding: space[4],
        calloutEmojiSize: 20,
        calloutEmojiWidth: space[8],
        // The read view's toggle: its arrow, in a column of its own.
        toggleIndent: 24 + space[1],
        toggleArrow: 10,
        toggleArrowColor: colors.labelTertiary[theme],
        // The read view's code block, whose corners are a callout's.
        codePadding: space[small ? 2 : 4],
        codeLanguageTop: space[2],
        codeTop: space[1],
        // The read view's, so a page does not jump when it changes between reading and editing.
        spaceAbove: { heading1: headingGap[1], heading2: headingGap[2], heading3: headingGap[3], item: itemSpace, block: small ? 0 : blockSpace },
        palette: Object.fromEntries(Object.entries(blockColor).map(([name, pair]) => [name, { text: pair.text[theme], background: pair.background[theme] }])),
        // The status of a linked item.
        options: Object.fromEntries(Object.entries(optionChip).map(([name, { label, fill }]) => [name, { text: label[theme], background: fill[theme] }])),
      }),
    [theme, small],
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
      async insertInline(id, inline) {
        await view.current?.insertInline(id, inline);
      },
      async setListOpen(open) {
        await view.current?.setListOpen(open);
      },
      async show(refs) {
        await view.current?.show(refs);
      },
      async leave() {
        return (await view.current?.leave()) ?? false;
      },
      async comeBack() {
        await view.current?.comeBack();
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
      labels={labels}
      readOnly={readOnly}
      comment={small}
      files={comment?.files === true}
      initialScrollOffset={initialScrollOffset}
      style={style}
      onInputEvent={({ nativeEvent }) => onEvent(JSON.parse(nativeEvent.json) as InputEvent)}
    />
  );
}
