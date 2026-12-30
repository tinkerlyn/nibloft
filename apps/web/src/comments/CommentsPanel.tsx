import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
import { Check, MessageSquare, MoreHorizontal, RotateCcw, TextQuote, X } from "lucide-react";
import { intlLocale, t, type CommentInfo, type CommentThread, type UserDirectoryEntry } from "@nibloft/shared";
import { api } from "../lib/api";
import { useUserDirectory } from "../lib/queries";
import { useSession } from "../lib/session";
import { Avatar } from "../components/Avatar";
import { Popover } from "../database/Popover";
import { Button, useClosing } from "../components/ui";
import { useComments, useThreadUpdate } from "./queries";
import { createPortal } from "react-dom";
import { usePaneOverlay } from "../lib/panes";
import { toastError } from "../components/Toasts";

/** A passage picked in the page, waiting for its first comment. */
export interface DraftAnchor {
  anchor: { start: string; end: string };
  quote: string;
}

/** What is being written in the comments of a page, by where: it is there again after another tab, or another arrangement of the page. */
export type CommentDrafts = Map<string, { text: string; mentioned: Map<string, string> }>;
export const CommentDraftsContext = createContext<CommentDrafts | null>(null);

/**
 * The page's discussions, in a panel beside the page: the open threads (and the resolved ones on demand), a new
 * comment on the whole page, and the draft of a comment on the passage just picked. Or in the page itself (`inline`): in the
 * details of one that fills the window, or as one of its sections, as long as it gets (`onPassage`).
 */
export function CommentsPanel({
  pageId,
  canComment,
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
            ? "mt-4"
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
              autoFocus
              placeholder={t("comments.addPlaceholder")}
              onCancel={onDraftDone}
              onSubmit={async (body) => {
                const thread = await update(() => api<{ thread: CommentThread }>(`/pages/${pageId}/comments`, { method: "POST", body: { body, ...draft } }));
                onDraftDone();
                if (thread) onActive(thread.id);
              }}
            />
          </div>
        )}
        {list.map((th) => (
          <Thread key={th.id} thread={th} pageId={pageId} canComment={canComment} active={th.id === active} onActive={onActive} onPassage={onPassage} />
        ))}
        {threads.isSuccess && !list.length && !draft && (
          <p className={section ? "text-sm text-neutral-500" : "px-1 py-6 text-center text-sm text-neutral-500"}>{t("comments.empty")}</p>
        )}
      </div>
      {canComment && (
        <div className={section ? "pt-3" : "border-t border-neutral-200 p-3 dark:border-neutral-800"} data-print-hide>
          <Composer
            draft="page"
            placeholder={t("comments.pagePlaceholder")}
            onSubmit={async (body) => {
              const thread = await update(() => api<{ thread: CommentThread }>(`/pages/${pageId}/comments`, { method: "POST", body: { body } }));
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
  return <p className="mb-2 line-clamp-3 border-l-2 border-amber-400 pl-2 text-sm text-neutral-500">{text}</p>;
}

function Thread({
  thread,
  pageId,
  canComment,
  active,
  onActive,
  onPassage,
}: {
  thread: CommentThread;
  pageId: string;
  canComment: boolean;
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
      className={`rounded-lg border p-3 transition-colors duration-150 ${active ? "border-amber-300 bg-amber-50/40 dark:border-amber-700 dark:bg-amber-950/20" : "border-neutral-200 dark:border-neutral-800"} ${resolved ? "opacity-70" : ""}`}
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
          <Comment key={c.id} comment={c} pageId={pageId} threadId={thread.id} canComment={canComment} />
        ))}
      </div>
      {resolved && <p className="mt-2 text-xs text-neutral-500">{t("comments.resolvedBy", { name: thread.resolvedByName ?? "?" })}</p>}
      {canComment && active && (
        <div className="mt-3" data-print-hide>
          <Composer
            draft={`reply ${thread.id}`}
            autoFocus={false}
            placeholder={t("comments.replyPlaceholder")}
            onSubmit={(body) => update(() => api<{ thread: CommentThread }>(`/comments/threads/${thread.id}/replies`, { method: "POST", body: { body } }))}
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

function Comment({ comment, pageId, threadId, canComment }: { comment: CommentInfo; pageId: string; threadId: string; canComment: boolean }) {
  const { user } = useSession();
  const update = useThreadUpdate(pageId);
  const users = useUserDirectory();
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const draft = `edit ${comment.id}`;
  const begun = useContext(CommentDraftsContext)?.has(draft) ?? false;
  const [editing, setEditing] = useState(begun);
  const mine = canComment && comment.authorId === user?.id;
  return (
    <div className="group text-sm" data-comment={comment.id}>
      <div className="mb-0.5 flex items-center gap-2">
        <Avatar name={comment.authorName} url={comment.authorAvatarUrl} size={20} />
        <span className="font-medium">{comment.authorName}</span>
        <span className="text-xs text-neutral-400" title={new Date(comment.createdAt).toLocaleString(intlLocale())}>
          {when(comment.createdAt)}
          {comment.editedAt && ` · ${t("comments.edited")}`}
        </span>
        {mine && !editing && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              setMenu(e.currentTarget);
            }}
            className="ml-auto rounded p-0.5 text-neutral-400 opacity-0 group-hover:opacity-100 hover:bg-neutral-100 focus:opacity-100 touch:opacity-100 dark:hover:bg-neutral-800"
            aria-label={t("comments.options")}
          >
            <MoreHorizontal size={14} />
          </button>
        )}
      </div>
      {editing ? (
        <Composer
          autoFocus={!begun}
          draft={draft}
          initial={comment.body}
          submitLabel={t("common.save")}
          onCancel={() => setEditing(false)}
          onSubmit={async (body) => {
            await update(() => api<{ thread: CommentThread }>(`/comments/${comment.id}`, { method: "PATCH", body: { body } }));
            setEditing(false);
          }}
        />
      ) : (
        <p className="whitespace-pre-wrap break-words pl-7 text-neutral-800 dark:text-neutral-200">
          <CommentText body={comment.body} users={users.data ?? []} />
        </p>
      )}
      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={180}>
          <button
            className="w-full rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
            onClick={() => {
              setMenu(null);
              setEditing(true);
            }}
          >
            {t("comments.edit")}
          </button>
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
        </Popover>
      )}
    </div>
  );
}

/** A comment's text, with mentions shown as names. */
function CommentText({ body, users }: { body: string; users: UserDirectoryEntry[] }) {
  return (
    <>
      {body.split(/(<@[A-Za-z0-9-]+>)/).map((part, i) => {
        const id = /^<@([A-Za-z0-9-]+)>$/.exec(part)?.[1];
        if (!id) return part;
        return (
          <span key={i} className="rounded bg-blue-50 px-0.5 font-medium text-blue-700 dark:bg-blue-950 dark:text-blue-300">
            @{users.find((u) => u.id === id)?.name ?? "?"}
          </span>
        );
      })}
    </>
  );
}

/**
 * Where a comment is written. Typing "@" offers the people of the instance; a picked person is written "@Name" and
 * sent as a mention.
 */
function Composer({
  onSubmit,
  onCancel,
  placeholder,
  initial = "",
  submitLabel = t("comments.send"),
  autoFocus,
  draft = "",
}: {
  onSubmit: (body: string) => Promise<unknown>;
  onCancel?: () => void;
  placeholder?: string;
  initial?: string;
  submitLabel?: string;
  autoFocus?: boolean;
  /** What its text is kept under, while the page keeps drafts. */
  draft?: string;
}) {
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
  useEffect(() => {
    if (!draft || !drafts) return;
    if (written.current && (text || initial)) drafts.set(draft, { text, mentioned });
    else drafts.delete(draft);
  }, [draft, drafts, initial, text, mentioned]);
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

  /** Sent, or put aside: nothing is left to keep. */
  function forget() {
    written.current = false;
    if (draft) drafts?.delete(draft);
  }

  async function submit() {
    let body = text.trim();
    if (!body || busy) return;
    // Longest names first, so "@Ada Lovelace" wins over "@Ada".
    for (const [name, id] of [...mentioned].sort((a, b) => b[0].length - a[0].length)) body = body.split(`@${name}`).join(`<@${id}>`);
    setBusy(true);
    try {
      await onSubmit(body);
      forget();
      setText("");
      setMentioned(new Map());
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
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

  return (
    <div className="relative" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={ref}
        rows={Math.min(6, Math.max(1, text.split("\n").length))}
        value={text}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
        onKeyDown={onKeyDown}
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
