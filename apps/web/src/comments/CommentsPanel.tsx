import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MutableRefObject } from "react";
import { Check, MessageSquare, MoreHorizontal, RotateCcw, TextQuote, X } from "lucide-react";
import type { JSONContent } from "@tiptap/core";
import { useQueryClient } from "@tanstack/react-query";
import { intlLocale, t, type CommentFormat, type CommentInfo, type CommentThread, type UserDirectoryEntry } from "@nibloft/shared";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { useSession } from "../lib/session";
import { Avatar } from "../components/Avatar";
import { usePart } from "../components/LazyPart";
import { Popover } from "../database/Popover";
import { Button, useClosing } from "../components/ui";
import { useComments, useThreadUpdate } from "./queries";
import { createPortal } from "react-dom";
import { usePaneOverlay } from "../lib/panes";
import { toastError } from "../components/Toasts";
import { code } from "../lib/screens";
import type { CommentStart } from "./CommentEditor";
import { MentionedPerson } from "./MentionedPerson";
import { filesIn } from "./pastedFiles";
import { AddReaction, Reactions } from "./Reactions";

/** Once somebody makes an item of a comment. */
const itemFromComment = code(() => import("./itemFromComment"));
/** With the first comment that has formatting. */
const formatted = code(() => import("./FormattedComment"));
/** Once somebody writes: comments are read without the editor. */
const commentEditor = code(() => import("./CommentEditor"));

/** What is sent. Without a format, a comment keeps the one it has, and a new one is plain text. */
interface Written {
  body: string;
  format?: CommentFormat;
  /** By id. Without them, a comment keeps those it has. */
  files?: string[];
}

/** A passage picked in the page, waiting for its first comment. */
export interface DraftAnchor {
  anchor: { start: string; end: string };
  quote: string;
}

/** What is being written in the comments of a page, by where: it is there again after another tab, or another arrangement of the page. */
export type CommentDrafts = Map<string, { text: string; mentioned: Map<string, string>; doc?: JSONContent }>;
export const CommentDraftsContext = createContext<CommentDrafts | null>(null);

/**
 * The page's discussions, in a panel beside the page: the open threads (and the resolved ones on demand), a new
 * comment on the whole page, and the draft of a comment on the passage just picked. Or in the page itself (`inline`): in the
 * details of one that fills the window, or as one of its sections, as long as it gets (`onPassage`).
 */
export function CommentsPanel({
  pageId,
  canComment,
  canDeleteAll,
  active,
  onActive,
  draft,
  onDraftDone,
  onClose,
  closeRef,
  inline = false,
  onPassage,
}: {
  pageId: string;
  canComment: boolean;
  /** With full access to the page: the comments of others too. */
  canDeleteAll: boolean;
  active: string | null;
  onActive: (threadId: string | null) => void;
  draft: DraftAnchor | null;
  onDraftDone: () => void;
  onClose?: () => void;
  /** Filled with the animated close, to close from outside (the page's comments button). */
  closeRef?: MutableRefObject<(() => void) | null>;
  inline?: boolean;
  /** For a section of the page: shows the passage of a thread, which may be on another tab. */
  onPassage?: (threadId: string) => void;
}) {
  const section = !!onPassage;
  // It slides in from the right, and back out before it goes.
  const { closing, close } = useClosing(onClose ?? (() => {}), 200);
  useEffect(() => {
    if (!closeRef) return;
    closeRef.current = close;
    return () => {
      closeRef.current = null;
    };
  }, [closeRef, close]);
  const threads = useComments(pageId);
  const update = useThreadUpdate(pageId);
  const [showResolved, setShowResolved] = useState(false);
  const list = (threads.data ?? []).filter((th) => showResolved || !th.resolvedAt || th.id === active);
  // Paper has the open ones: `print:hidden` below leaves out the resolved, also while they are shown.
  const printed = list.some((th) => !th.resolvedAt);
  const resolvedCount = (threads.data ?? []).filter((th) => th.resolvedAt).length;

  const panel = useRef<HTMLElement>(null);
  // In a section the whole page would scroll: only to a thread picked while it is open.
  const seen = useRef(section ? active : null);
  useEffect(() => {
    if (section && seen.current === active) return;
    if (threads.data) seen.current = active;
    if (active) panel.current?.querySelector(`[data-thread="${active}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active, threads.data, section]);
  // With two panes, it covers the right of its own pane rather than of the window.
  const overlay = usePaneOverlay();

  const aside = (
    <aside
      ref={panel}
      aria-label={t("comments.title")}
      className={
        inline
          ? section
            ? `mt-4 ${printed ? "" : "print:hidden"}`
            : "flex max-h-80 min-h-0 flex-col"
          : `nt-panel-right inset-y-0 right-0 z-40 flex w-full flex-col border-l border-neutral-200 bg-white shadow-xl dark:border-neutral-800 dark:bg-neutral-900 ${overlay ? "absolute max-w-96" : "fixed sm:w-96"}`
      }
      data-closing={closing || undefined}
      {...{ [section ? "data-comments-section" : "data-comments-panel"]: true }}
    >
      <header className={`flex items-center gap-2 ${section ? "pb-1 text-sm" : "border-b border-neutral-200 px-4 py-2.5 dark:border-neutral-800"}`}>
        <MessageSquare size={16} className="text-neutral-500" />
        <h2 className="flex-1 font-semibold">{t("comments.title")}</h2>
        {resolvedCount > 0 && (
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-neutral-500" data-print-hide>
            <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} />
            {t("comments.showResolved", { count: resolvedCount })}
          </label>
        )}
        {!section && (
          <button
            onClick={inline ? onClose : close}
            className="rounded p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            aria-label={t("common.close")}
          >
            <X size={16} />
          </button>
        )}
      </header>
      <div className={section ? "space-y-3 pt-1" : "nt-smooth-scroll min-h-0 flex-1 space-y-3 overflow-y-auto p-3"}>
        {draft && canComment && (
          <div className="nt-pop rounded-lg border border-blue-300 p-3 dark:border-blue-800" data-comment-draft>
            <Quote text={draft.quote} />
            <Composer
              pageId={pageId}
              autoFocus
              placeholder={t("comments.addPlaceholder")}
              onCancel={onDraftDone}
              onSubmit={async (written) => {
                const thread = await update(() => api<{ thread: CommentThread }>(`/pages/${pageId}/comments`, { method: "POST", body: { ...written, ...draft } }));
                onDraftDone();
                if (thread) onActive(thread.id);
              }}
            />
          </div>
        )}
        {list.map((th) => (
          <Thread key={th.id} thread={th} pageId={pageId} canComment={canComment} canDeleteAll={canDeleteAll} active={th.id === active} onActive={onActive} onPassage={onPassage} />
        ))}
        {threads.isSuccess && !list.length && !draft && (
          <p className={section ? "text-sm text-neutral-500" : "px-1 py-6 text-center text-sm text-neutral-500"}>{t("comments.empty")}</p>
        )}
      </div>
      {canComment && (
        <div className={section ? "pt-3" : "border-t border-neutral-200 p-3 dark:border-neutral-800"} data-print-hide>
          <Composer
            pageId={pageId}
            draft="page"
            placeholder={t("comments.pagePlaceholder")}
            onSubmit={async (written) => {
              const thread = await update(() => api<{ thread: CommentThread }>(`/pages/${pageId}/comments`, { method: "POST", body: written }));
              if (thread) onActive(thread.id);
            }}
          />
        </div>
      )}
    </aside>
  );
  return overlay && !inline ? createPortal(aside, overlay) : aside;
}

function Quote({ text }: { text: string }) {
  if (!text) return null;
  return <p className="mb-2 line-clamp-3 border-l-2 print:line-clamp-none border-amber-400 pl-2 text-sm text-neutral-500">{text}</p>;
}

function Thread({
  thread,
  pageId,
  canComment,
  canDeleteAll,
  active,
  onActive,
  onPassage,
}: {
  thread: CommentThread;
  pageId: string;
  canComment: boolean;
  /** With full access to the page: the comments of others too. */
  canDeleteAll: boolean;
  active: boolean;
  onActive: (id: string | null) => void;
  onPassage?: (id: string) => void;
}) {
  const update = useThreadUpdate(pageId);
  const resolved = !!thread.resolvedAt;
  const resolve = (value: boolean) =>
    update(() => api<{ thread: CommentThread }>(`/comments/threads/${thread.id}/resolve`, { method: "POST", body: { resolved: value } }));
  return (
    <div
      className={`rounded-lg border p-3 transition-colors duration-150 ${active ? "border-amber-300 bg-amber-50/40 dark:border-amber-700 dark:bg-amber-950/20" : "border-neutral-200 dark:border-neutral-800"} ${resolved ? "opacity-70 print:hidden" : ""}`}
      // A click on the open thread (not on its buttons, nor in its reply) shows its passage again: it may be in a tab or a
      // toggle closed since.
      onClick={(e) => (!active || !(e.target as Element).closest("button, a, input, textarea, [contenteditable]")) && onActive(thread.id)}
      data-thread={thread.id}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {thread.anchor ? <Quote text={thread.quote} /> : <p className="mb-2 text-xs text-neutral-400">{t("comments.onPage")}</p>}
        </div>
        {onPassage && thread.anchor && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              onPassage(thread.id);
            }}
            className="rounded p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
            title={t("comments.showPassage")}
            aria-label={t("comments.showPassage")}
            data-print-hide
          >
            <TextQuote size={14} />
          </button>
        )}
        {canComment && (
          <button
            data-print-hide
            onClick={(e) => {
              e.stopPropagation();
              void resolve(!resolved);
            }}
            className="rounded p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
            title={resolved ? t("comments.reopen") : t("comments.resolve")}
            aria-label={resolved ? t("comments.reopen") : t("comments.resolve")}
          >
            {resolved ? <RotateCcw size={14} /> : <Check size={14} />}
          </button>
        )}
      </div>
      <div className="space-y-3">
        {thread.comments.map((c) => (
          <Comment key={c.id} comment={c} pageId={pageId} threadId={thread.id} canComment={canComment} canDeleteAll={canDeleteAll} />
        ))}
      </div>
      {resolved && <p className="mt-2 text-xs text-neutral-500">{t("comments.resolvedBy", { name: thread.resolvedByName ?? "?" })}</p>}
      {canComment && active && (
        <div className="mt-3" data-print-hide>
          <Composer
            pageId={pageId}
            draft={`reply ${thread.id}`}
            autoFocus={false}
            placeholder={t("comments.replyPlaceholder")}
            onSubmit={(written) => update(() => api<{ thread: CommentThread }>(`/comments/threads/${thread.id}/replies`, { method: "POST", body: written }))}
          />
        </div>
      )}
    </div>
  );
}

const when = (iso: string) => {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString(intlLocale(), { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString(intlLocale(), { day: "numeric", month: "short" });
};

function Comment({
  comment,
  pageId,
  threadId,
  canComment,
  canDeleteAll,
}: {
  comment: CommentInfo;
  pageId: string;
  threadId: string;
  canComment: boolean;
  canDeleteAll: boolean;
}) {
  const { user } = useSession();
  const update = useThreadUpdate(pageId);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const draft = `edit ${comment.id}`;
  const begun = useContext(CommentDraftsContext)?.has(draft) ?? false;
  const [editing, setEditing] = useState(begun);
  const mine = canComment && comment.authorId === user?.id;
  const qc = useQueryClient();
  const users = useUserDirectory();
  const createItem = () =>
    itemFromComment
      .get()
      .then((module) =>
        module.itemFromComment({ qc, pageId, threadId, comment, update, person: (id) => users.data?.find((one) => one.id === id)?.name }),
      )
      .catch(toastError);
  return (
    <div className="group text-sm" data-comment={comment.id}>
      <div className="mb-0.5 flex items-center gap-2">
        <Avatar name={comment.authorName} url={comment.authorAvatarUrl} size={20} />
        <span className="font-medium">{comment.authorName}</span>
        <span className="text-xs text-neutral-400" title={new Date(comment.createdAt).toLocaleString(intlLocale())}>
          {when(comment.createdAt)}
          {comment.editedAt && ` · ${t("comments.edited")}`}
        </span>
        {canComment && !editing && (
          <span className="ml-auto flex gap-1">
            <AddReaction comment={comment} pageId={pageId} />
            <button
              data-print-hide
              onClick={(e) => {
                e.stopPropagation();
                setMenu(e.currentTarget);
              }}
              className="rounded p-0.5 text-neutral-400 opacity-0 group-hover:opacity-100 hover:bg-neutral-100 focus:opacity-100 touch:opacity-100 dark:hover:bg-neutral-800"
              aria-label={t("comments.options")}
            >
              <MoreHorizontal size={14} />
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <Composer
          pageId={pageId}
          autoFocus={!begun}
          draft={draft}
          initial={comment}
          submitLabel={t("common.save")}
          onCancel={() => setEditing(false)}
          onSubmit={async (written) => {
            await update(() => api<{ thread: CommentThread }>(`/comments/${comment.id}`, { method: "PATCH", body: written }));
            setEditing(false);
          }}
        />
      ) : comment.format === "markdown" || filesOf(comment).length ? (
        <div className="pl-7 text-neutral-800 dark:text-neutral-200">
          <Formatted comment={comment} pageId={pageId} />
        </div>
      ) : (
        <PlainText body={comment.body} className="pl-7 text-neutral-800 dark:text-neutral-200" />
      )}
      <Reactions comment={comment} pageId={pageId} canReact={canComment} />
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={240}>
          <button
            // The menu stands at the end of the page, where Tab doesn't reach: opening it goes to its first entry.
            autoFocus
            className="w-full rounded px-2 py-1.5 text-left outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-blue-400 dark:hover:bg-neutral-800"
            onClick={() => {
              // Where the focus returns once the window is closed.
              menu.focus();
              setMenu(null);
              void createItem();
            }}
            onKeyDown={(e) => e.key === "Escape" && menu.focus()}
            data-item-from-comment
          >
            {t("newItem.fromThis")}
          </button>
          {mine && (
            <button
              className="w-full rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
              onClick={() => {
                setMenu(null);
                setEditing(true);
              }}
            >
              {t("comments.edit")}
            </button>
          )}
          {(mine || canDeleteAll) && (
            <button
              className="w-full rounded px-2 py-1.5 text-left text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
              onClick={() => {
                setMenu(null);
                if (confirm(t("comments.confirmDelete")))
                  void update(() => api<{ thread: CommentThread | null }>(`/comments/${comment.id}`, { method: "DELETE" }), threadId);
              }}
            >
              {t("comments.delete")}
            </button>
          )}
        </Popover>
      )}
    </div>
  );
}

/** A comment without formatting: its text as it was written, with mentions shown as names. */
function PlainText({ body, className = "" }: { body: string; className?: string }) {
  return (
    <p className={`whitespace-pre-wrap break-words ${className}`}>
      {body.split(/(<@[A-Za-z0-9-]+>)/).map((part, i) => {
        const id = /^<@([A-Za-z0-9-]+)>$/.exec(part)?.[1];
        return id ? <MentionedPerson key={i} id={id} /> : part;
      })}
    </p>
  );
}

/** None in a copy that was kept for offline before comments had files. */
const filesOf = (comment: CommentInfo): CommentInfo["files"] => comment.files ?? [];

/** One with formatting or files. Until the code for it is there, and if it can't be loaded, the text with its signs can be read. */
function Formatted({ comment, pageId }: { comment: CommentInfo; pageId: string }) {
  const { body, format } = comment;
  const { module, failure } = usePart(formatted);
  if (!module)
    return (
      <div data-print-wait={failure ? undefined : ""}>
        <PlainText body={body} />
      </div>
    );
  if (format !== "markdown")
    return (
      <>
        <PlainText body={body} />
        <module.FilesUnder files={filesOf(comment)} placed={[]} />
      </>
    );
  return (
    <div className="nt-comment" data-comment-formatted>
      <module.FormattedComment body={body} files={filesOf(comment)} pageId={pageId} />
    </div>
  );
}

/**
 * Where a comment is written. A plain field stands there until somebody writes in it: then the editor for comments is
 * loaded and takes its place, with what was typed meanwhile. Without it (offline, or a file that can't be loaded) a
 * comment is written in the field, as text: "@" offers the people of the instance, and a picked one is written "@Name"
 * and sent as a mention.
 */
function Composer({
  pageId,
  onSubmit,
  onCancel,
  placeholder,
  initial: edited,
  submitLabel = t("comments.send"),
  autoFocus,
  draft = "",
}: {
  pageId: string;
  onSubmit: (written: Written) => Promise<unknown>;
  onCancel?: () => void;
  placeholder?: string;
  /** The comment that is edited. */
  initial?: CommentInfo;
  submitLabel?: string;
  autoFocus?: boolean;
  /** What its text is kept under, while the page keeps drafts. */
  draft?: string;
}) {
  const initial = edited?.body ?? "";
  const users = useUserDirectory();
  const { user } = useSession();
  const people = useMemo(() => users.data ?? [], [users.data]);
  const drafts = useContext(CommentDraftsContext);
  const kept = draft ? drafts?.get(draft) : undefined;
  const [mentioned, setMentioned] = useState<Map<string, string>>(() => kept?.mentioned ?? new Map());
  const [text, setText] = useState(
    () => kept?.text ?? initial.replace(/<@([A-Za-z0-9-]+)>/g, (_, id: string) => `@${people.find((u) => u.id === id)?.name ?? "?"}`),
  );
  const written = useRef(!!kept);
  const [editor, setEditor] = useState<CommentStart | null>(() => {
    if (!commentEditor.loaded()) return null;
    if (kept?.doc) return { comment: { body: "", format: "plain" }, doc: kept.doc, focus: !!autoFocus };
    return autoFocus && !kept ? { comment: { body: initial, format: edited?.format ?? "plain" }, focus: true, files: edited && filesOf(edited) } : null;
  });
  useEffect(() => {
    // The editor keeps its own (`onChange`).
    if (!draft || !drafts || editor) return;
    if (written.current && (text || initial)) drafts.set(draft, { text, mentioned });
    else drafts.delete(draft);
  }, [draft, drafts, initial, text, mentioned, editor]);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState<{ at: number; text: string } | null>(null);
  const [selected, setSelected] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  // Where the caret goes once a picked name is in the text, before anything else is typed.
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    ref.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [text]);

  // People mentioned in a comment being edited stay mentions.
  useEffect(() => {
    if (!initial || written.current) return;
    const ids = [...initial.matchAll(/<@([A-Za-z0-9-]+)>/g)].map((m) => m[1]!);
    setMentioned(new Map(people.filter((u) => ids.includes(u.id)).map((u) => [u.name, u.id])));
  }, [initial, people]);

  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

  const matches = useMemo(() => {
    if (!query) return [];
    const q = query.text.toLowerCase();
    return people.filter((u) => u.id !== user?.id && (u.name.toLowerCase().includes(q) || u.email.toLowerCase().startsWith(q))).slice(0, 6);
  }, [query, people, user?.id]);

  function onChange(value: string, caret: number) {
    written.current = true;
    setText(value);
    const before = value.slice(0, caret);
    const m = /(^|\s)@([^\s@]{0,30})$/.exec(before);
    setQuery(m ? { at: caret - m[2]!.length - 1, text: m[2]! } : null);
    setSelected(0);
  }

  function pick(person: UserDirectoryEntry) {
    if (!query) return;
    const caret = query.at + 1 + query.text.length;
    const next = `${text.slice(0, query.at)}@${person.name} ${text.slice(caret)}`;
    setText(next);
    setMentioned((m) => new Map(m).set(person.name, person.id));
    setQuery(null);
    pendingCaret.current = query.at + person.name.length + 2;
  }

  /** The text with people by their ids. Longest names first, so "@Ada Lovelace" wins over "@Ada". */
  const withIds = (text: string) =>
    [...mentioned].sort((a, b) => b[0].length - a[0].length).reduce((body, [name, id]) => body.split(`@${name}`).join(`<@${id}>`), text);

  // The editor takes over as soon as it is there, but never in the middle of a word that is being composed.
  const [wanted, setWanted] = useState(0);
  const composing = useRef(false);
  const takeOver = useRef(() => {});
  // Files are for the editor: it takes them over.
  const dropped = useRef<File[]>([]);
  function onFiles(e: ClipboardEvent | DragEvent, data: DataTransfer) {
    const files = filesIn(data);
    if (!files.length) return;
    e.preventDefault();
    dropped.current.push(...files);
    setWanted((n) => n + 1);
  }
  takeOver.current = () => {
    const field = ref.current;
    if (!field || composing.current || busy || editor || !commentEditor.loaded()) return;
    const caret = withIds(text.slice(0, field.selectionStart)).length;
    setQuery(null);
    // What is only opened to be edited is taken as it is stored, whoever is named in it.
    setEditor({
      comment: { body: written.current ? withIds(text) : initial, format: edited?.format ?? "plain" },
      caret: written.current ? caret : undefined,
      focus: document.activeElement === field || !!dropped.current.length,
      files: edited && filesOf(edited),
      added: dropped.current,
    });
    dropped.current = [];
  };
  useEffect(() => {
    if (!wanted) return;
    let open = true;
    void commentEditor.preload().then(() => open && takeOver.current());
    return () => void (open = false);
  }, [wanted]);

  /** Sent, or put aside: nothing is left to keep. */
  function forget() {
    written.current = false;
    if (draft) drafts?.delete(draft);
  }

  async function submit() {
    const body = withIds(text.trim());
    if (!body || busy) return;
    setBusy(true);
    if (await send({ body })) {
      setText("");
      setMentioned(new Map());
    }
    setBusy(false);
  }

  async function send(written: Written): Promise<boolean> {
    try {
      await onSubmit(written);
      forget();
      return true;
    } catch (e) {
      toastError(e);
      return false;
    }
  }

  function cancel() {
    forget();
    onCancel?.();
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (query && matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setSelected((i) => (i + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(matches[selected]!);
        return;
      }
    }
    if (e.key === "Escape") {
      if (query) setQuery(null);
      else if (onCancel) cancel();
      e.stopPropagation();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  }

  const module = commentEditor.loaded();
  if (editor && module)
    return (
      <div onClick={(e) => e.stopPropagation()}>
        <module.CommentEditor
          pageId={pageId}
          start={editor}
          before={initial}
          placeholder={placeholder}
          submitLabel={submitLabel}
          onChange={(doc) => {
            if (!draft || !drafts) return;
            if (doc || initial) drafts.set(draft, { text: "", mentioned: new Map(), doc: doc ?? undefined });
            else drafts.delete(draft);
          }}
          onSubmit={send}
          onCancel={onCancel && cancel}
        />
      </div>
    );

  return (
    <div className="relative" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={ref}
        rows={Math.min(6, Math.max(1, text.split("\n").length))}
        value={text}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
        onKeyDown={onKeyDown}
        onFocus={() => setWanted((n) => n + 1)}
        onPaste={(e) => onFiles(e, e.clipboardData)}
        onDrop={(e) => onFiles(e, e.dataTransfer)}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => {
          composing.current = false;
          setTimeout(() => takeOver.current());
        }}
        aria-label={placeholder}
        className="w-full resize-none rounded-md border border-neutral-300 bg-white px-2.5 py-1.5 text-sm outline-none transition-colors focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-800"
        data-comment-input
      />
      {query && matches.length > 0 && (
        <ul
          className="nt-pop absolute bottom-full left-0 z-10 mb-1 w-64 rounded-lg border border-neutral-200 bg-white p-1 text-sm shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
          data-mention-list
        >
          {matches.map((u, i) => (
            <li key={u.id}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(u);
                }}
                className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left ${i === selected ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}
              >
                <Avatar name={u.name} url={u.avatarUrl} size={20} />
                <span className="truncate">{u.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {(text.trim() || onCancel) && (
        <div className="mt-1.5 flex justify-end gap-1.5">
          {onCancel && (
            <Button variant="ghost" className="px-2 py-1 text-xs" onClick={cancel}>
              {t("common.cancel")}
            </Button>
          )}
          <Button className="px-2.5 py-1 text-xs" disabled={busy || !text.trim()} onClick={() => void submit()}>
            {submitLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
