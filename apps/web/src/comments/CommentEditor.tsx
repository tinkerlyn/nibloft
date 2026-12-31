import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import type { JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, useEditorState, type Editor, type NodeViewProps } from "@tiptap/react";
import { useQueryClient } from "@tanstack/react-query";
import { Bold, Code, FileText, Italic, Link2, List, ListOrdered, Paperclip, Quote, SquareCode, X } from "lucide-react";
import { COMMENT_FILES_MAX, linkHref, t, type CommentFile, type KeyedItem, type PageSummary, type UserDirectoryEntry } from "@nibloft/shared";
import { commentHref, filesPlacedIn, type CommentText } from "@nibloft/shared/comment-format";
import { toastError } from "../components/Toasts";
import { Button } from "../components/ui";
import { commentMentionItems, mentionRowItems } from "../editor/commands";
import { createSuggestionExtension } from "../editor/suggestion";
import { pickFiles } from "../editor/upload";
import { api } from "../lib/api";
import { cachedPageTitle, keys, knowLinkedItems, linksInComments } from "../lib/queries";
import { useSession } from "../lib/session";
import { commentOf, documentOf } from "@nibloft/shared/comment-document";
import {
  CommentFileNode,
  CommentKeyLinks,
  CommentKeys,
  CommentPaste,
  commentSchema,
  filesInDocument,
  finishKeys,
  insertCommentFiles,
  pastedToCode,
  toggleCodeBlock,
} from "./extensions";
import { addFile, filesSent, forgetFiles, knowFiles, retryFile, sentId, thatFit, useAddedFile } from "./files";

/** What the editor takes over from the plain field that stood in its place, or from a draft. */
export interface CommentStart {
  comment: CommentText;
  /** Where the caret was in the text. At its end if not given. */
  caret?: number;
  doc?: JSONContent;
  focus: boolean;
  /** Of the comment that is edited. */
  files?: CommentFile[];
  /** Pasted or dropped into the plain field. */
  added?: File[];
}

/** Marks the caret in the text while the text becomes a document. */
const CARET = "\ue000";

/**
 * Where a comment is written with formatting. It comes with the editor's code, once somebody writes: comments are shown
 * without any of it (FormattedComment.tsx).
 */
export function CommentEditor({
  pageId,
  start,
  before,
  placeholder,
  submitLabel,
  onChange,
  onSubmit,
  onCancel,
}: {
  pageId: string;
  start: CommentStart;
  /** The comment that is edited, as it was. */
  before: string;
  placeholder?: string;
  submitLabel: string;
  /** What is written now; null once there is nothing. */
  onChange: (doc: JSONContent | null) => void;
  /** Whether it was sent. */
  onSubmit: (comment: CommentText & { files: string[] }) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const qc = useQueryClient();
  const { user } = useSession();
  const [busy, setBusy] = useState(false);
  const [focused, setFocused] = useState(start.focus);
  const [linking, setLinking] = useState(false);
  /** Every file that was added here, also one that isn't in the text any more: that can be undone. */
  const [added] = useState(() => new Set<string>());

  async function submit() {
    if (!editor || busy || editor.isEmpty) return;
    setBusy(true);
    try {
      await finishKeys(editor);
      // One that can't be sent says so in its place.
      if (!(await filesSent(filesInDocument(editor.state.doc)))) return;
      const comment = commentOf(editor.getJSON(), sentId);
      const files = filesPlacedIn(comment);
      if (!comment.body || !(await onSubmit({ ...comment, files }))) return;
      if (!editor.isDestroyed) editor.commands.clearContent(true);
      forgetFiles(added, files);
    } finally {
      setBusy(false);
    }
  }

  function add(list: File[], at?: number) {
    if (!editor || editor.isDestroyed || !list.length) return;
    const fitting = thatFit(list, filesInDocument(editor.state.doc).length);
    if (fitting.length < list.length) toastError(t("comments.filesMax", { max: COMMENT_FILES_MAX }));
    const fileKeys = fitting.map((file) => addFile(pageId, file));
    for (const key of fileKeys) added.add(key);
    if (fileKeys.length) insertCommentFiles(editor, fileKeys, at);
  }

  function leave() {
    forgetFiles(added);
    onCancel?.();
  }

  const editor = useEditor({
    extensions: [
      ...commentSchema({ source: linksInComments(pageId), titleFor: (id) => cachedPageTitle(qc, id), placeholder, before, file: FileInEditor.configure({ mine: (key) => added.has(key) }) }),
      CommentKeyLinks.configure({
        pageId,
        before,
        find: async (keys) => (await api<{ items: KeyedItem[] }>(`/items/by-keys?keys=${encodeURIComponent(keys.join())}`)).items,
        onFound: (items) => knowLinkedItems(qc, linksInComments(pageId), items),
      }),
      CommentPaste.configure({ onFiles: (files, at) => latest.add(files, at) }),
      CommentKeys.configure({ onSubmit: () => void latest.submit(), onCancel: () => latest.cancel?.() }),
      createSuggestionExtension(
        "commentMentions",
        "@",
        commentMentionItems({
          pageId,
          userId: user?.id ?? null,
          people: () => (qc.getQueryData<UserDirectoryEntry[]>(keys.users) ?? []).filter(({ id }) => id !== user?.id),
          linkablePages: () => {
            const lists = [...qc.getQueriesData<PageSummary[]>({ queryKey: ["pages"] }).map(([, list]) => list), qc.getQueryData<PageSummary[]>(["shared"])];
            return [...new Map(lists.flatMap((list) => list ?? []).map((page) => [page.id, page])).values()];
          },
        }),
        t("editor.noPage"),
        mentionRowItems({ pageId }),
        // Before the Enter that sends the comment.
      ).extend({ priority: 1100 }),
    ],
    content: start.doc ?? startDocument(start, (id) => qc.getQueryData<UserDirectoryEntry[]>(keys.users)?.find((person) => person.id === id)?.name),
    immediatelyRender: true,
    editorProps: {
      attributes: {
        class:
          "nt-comment max-h-80 min-h-[2.125rem] w-full overflow-y-auto rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm outline-none transition-colors focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": placeholder ?? t("comments.edit"),
        "data-comment-input": "",
      },
    },
    onUpdate: ({ editor }) => onChange(editor.isEmpty ? null : editor.getJSON()),
  });
  // The keys are bound once, to what sending and leaving mean now.
  const [latest] = useState<{ submit: () => Promise<void>; add: typeof add; cancel?: () => void }>(() => ({ submit, add }));
  latest.submit = submit;
  latest.add = add;
  latest.cancel = onCancel && leave;

  // At once, not in the next frame as `editor.commands.focus` does: somebody may be typing.
  useLayoutEffect(() => {
    const { view } = editor;
    // Those of a draft, which can be put aside here as well.
    for (const key of filesInDocument(editor.state.doc)) added.add(key);
    const at = caretIn(editor);
    if (at !== null) {
      const tr = view.state.tr.delete(at, at + 1);
      view.dispatch(tr.setSelection(TextSelection.create(tr.doc, at)).setMeta("addToHistory", false).setMeta("preventUpdate", true));
    }
    if (start.focus) {
      if (at === null) view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
      view.focus();
    }
  }, [editor, start, added]);

  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      empty: editor.isEmpty,
      pasted: !!(editor.storage as unknown as { commentPaste: { lines: unknown } }).commentPaste.lines,
      bold: editor.isActive("bold"),
      italic: editor.isActive("italic"),
      bullets: editor.isActive("bulletList"),
      numbers: editor.isActive("orderedList"),
      quote: editor.isActive("blockquote"),
      code: editor.isActive("code"),
      block: editor.isActive("codeBlock"),
      link: editor.isActive("link"),
    }),
  });

  // Once `state` follows the text. Taken over once, also when React runs this twice.
  useEffect(() => latest.add(start.added?.splice(0) ?? []), [start, latest]);

  const tools: [string, ReactNode, boolean | undefined, () => unknown][] = [
    [t("editor.bold"), <Bold size={14} />, state.bold, () => editor.chain().focus().toggleMark("bold").run()],
    [t("editor.italic"), <Italic size={14} />, state.italic, () => editor.chain().focus().toggleMark("italic").run()],
    [t("command.bullets"), <List size={14} />, state.bullets, () => editor.chain().focus().toggleBulletList().run()],
    [t("comments.numbers"), <ListOrdered size={14} />, state.numbers, () => editor.chain().focus().toggleOrderedList().run()],
    [t("comments.quote"), <Quote size={14} />, state.quote, () => editor.chain().focus().toggleBlockquote().run()],
    [t("editor.code"), <Code size={14} />, state.code, () => editor.chain().focus().toggleMark("code").run()],
    [t("command.code"), <SquareCode size={14} />, state.block, () => toggleCodeBlock(editor)],
    [t("editor.link"), <Link2 size={14} />, state.link, () => (state.link ? editor.chain().focus().extendMarkRange("link").unsetLink().run() : setLinking(true))],
    [t("comments.addFile"), <Paperclip size={14} />, undefined, () => void pickFiles("").then((files) => add(files))],
  ];

  return (
    <div
      onFocus={() => setFocused(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setFocused(false)}
      onKeyDown={(e) => e.key === "Escape" && e.stopPropagation()}
    >
      <EditorContent editor={editor} />
      {state.pasted && (
        <button
          type="button"
          className="mt-1.5 flex items-center gap-1.5 rounded-md border border-neutral-200 px-2 py-1 text-xs hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => pastedToCode(editor)}
          data-comment-pasted
        >
          <SquareCode size={14} /> {t("comments.pastedCode")}
        </button>
      )}
      {linking && <AddressField editor={editor} onDone={() => setLinking(false)} />}
      {(focused || linking || !state.empty || onCancel) && (
        <div className="mt-1.5 flex flex-wrap items-center justify-end gap-1.5">
          <div className="mr-auto flex" role="toolbar" aria-label={t("comments.formatting")}>
            {tools.map(([label, icon, on, run]) => (
              <button
                key={label}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={on}
                // The text keeps what is selected in it.
                onMouseDown={(e) => e.preventDefault()}
                onClick={run}
                className={`rounded p-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 ${on ? "bg-neutral-100 text-blue-600 dark:bg-neutral-800 dark:text-blue-400" : "text-neutral-500"}`}
              >
                {icon}
              </button>
            ))}
          </div>
          {onCancel && (
            <Button variant="ghost" className="px-2 py-1 text-xs" onClick={leave}>
              {t("common.cancel")}
            </Button>
          )}
          {(!state.empty || onCancel) && (
            <Button className="px-2.5 py-1 text-xs" disabled={busy || state.empty} onClick={() => void submit()}>
              {submitLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** A picture or a file in the text that is written: what it is, how sending it goes, and a way to take it out. */
const FileInEditor = CommentFileNode.extend({ addNodeView: () => ReactNodeViewRenderer(FileBeingAdded, { as: "span" }) });

function FileBeingAdded({ node, selected, deleteNode, editor }: NodeViewProps) {
  const key = node.attrs.key as string;
  const file = useAddedFile(key);
  // The sign of a file that the comment doesn't have.
  if (!file) return <NodeViewWrapper as="span" />;
  const { name, picture, sent, error } = file;
  const remove = () => {
    deleteNode();
    editor.view.focus();
  };
  return (
    <NodeViewWrapper as="span" className="nt-comment-added" data-selected={selected || undefined} data-comment-file={error ? "failed" : sent ? "sent" : "sending"}>
      <span className="relative inline-block max-w-full">
        {picture ? (
          <img src={picture} alt={name} draggable={false} className={sent ? "" : "opacity-60"} />
        ) : (
          <span className="nt-comment-file">
            <FileText size={14} aria-hidden /> <span className="truncate">{name}</span>
          </span>
        )}
        <button type="button" className="nt-comment-file-remove" title={t("comments.removeFile", { name })} aria-label={t("comments.removeFile", { name })} onClick={remove}>
          <X size={12} />
        </button>
      </span>
      {!sent && (
        <span role={error ? "alert" : "status"} className={`block text-xs ${error ? "text-red-600 dark:text-red-400" : "text-neutral-500"}`}>
          {error ? t("comments.fileNotAdded", { name, error }) : t("common.uploading")}{" "}
          {error && (
            <button type="button" className="font-medium underline underline-offset-2" onClick={() => retryFile(key)}>
              {t("common.tryAgain")}
            </button>
          )}
        </span>
      )}
    </NodeViewWrapper>
  );
}

function startDocument({ comment, caret, files = [] }: CommentStart, name: (id: string) => string | undefined): JSONContent {
  knowFiles(files);
  const body = caret === undefined ? comment.body : comment.body.slice(0, caret) + CARET + comment.body.slice(caret);
  const doc = documentOf({ ...comment, body }, name);
  // Those shown under the text are at its end here, where they can be moved and taken out.
  const placed = filesPlacedIn(comment);
  const rest = files.filter(({ id }) => !placed.includes(id));
  if (!rest.length) return doc;
  return { ...doc, content: [...doc.content!, { type: "paragraph", content: rest.map(({ id }) => ({ type: "commentFile", attrs: { key: id } })) }] };
}

function caretIn({ state: { doc } }: Editor): number | null {
  let at: number | null = null;
  doc.descendants((node, pos) => {
    const found = node.isText ? node.text!.indexOf(CARET) : -1;
    if (found >= 0) at = pos + found;
  });
  return at;
}

/** The address for the words that are selected, or for a link that is its own words. */
function AddressField({ editor, onDone }: { editor: Editor; onDone: () => void }) {
  const [address, setAddress] = useState("");
  const [invalid, setInvalid] = useState(false);
  const leave = () => {
    onDone();
    editor.commands.focus();
  };
  const apply = () => {
    const href = commentHref(linkHref(address));
    if (!href) return setInvalid(true);
    onDone();
    const words = editor.state.selection.empty;
    const chain = editor.chain().focus();
    if (words) chain.insertContent([{ type: "text", text: address.trim(), marks: [{ type: "link", attrs: { href } }] }]).unsetMark("link");
    else chain.setLink({ href });
    chain.run();
  };
  return (
    <div className="mt-1.5">
      <div className="flex gap-1.5">
        <input
          autoFocus
          type="text"
          inputMode="url"
          value={address}
          placeholder={t("link.urlPlaceholder")}
          aria-label={t("link.url")}
          aria-invalid={invalid}
          onChange={(e) => {
            setAddress(e.target.value);
            setInvalid(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              apply();
            } else if (e.key === "Escape") leave();
          }}
          className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-2 py-1 text-xs outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
          data-comment-address
        />
        <Button variant="ghost" className="px-2 py-1 text-xs" disabled={!address.trim()} onClick={apply}>
          {t("common.add")}
        </Button>
      </div>
      {invalid && (
        <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
          {t("link.invalid")}
        </p>
      )}
    </div>
  );
}
