import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copy, Quote, Trash2 } from "lucide-react";
import { intlLocale, t, type AnnotationColor, type FileAnnotation, type ReaderSettings, type TextAnchor } from "@nibloft/shared";
import { ColorDot, ColorDots, colorLabel } from "../components/AnnotationColors";
import { Avatar } from "../components/Avatar";
import { toast } from "../components/Toasts";
import { copyText } from "../lib/browser";
import { useUserDirectory } from "../lib/queries";
import type { Author } from "./annotations";

/** A person's picture, from the people already loaded. */
export function useAvatar(userId: string | null) {
  const users = useUserDirectory().data;
  return users?.find((u) => u.id === userId)?.avatarUrl ?? null;
}

const btn =
  "flex items-center gap-1.5 rounded px-2 py-1 text-xs text-neutral-600 outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:text-neutral-400 dark:hover:bg-neutral-800";

export const formatWhen = (iso: string) =>
  new Intl.DateTimeFormat(intlLocale(), {
    day: "numeric",
    month: "short",
    ...(new Date(iso).getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
  }).format(new Date(iso));

/**
 * An annotation's popover, opened by a click on it: its color, its comment (saved when leaving the field or on
 * Enter), quote to a page, copy, delete. Others' annotations are read-only for those who may not change them.
 */
export function AnnotationPopover({
  annotation: a,
  settings,
  me,
  editable,
  focusComment,
  onColor,
  onDraft,
  onComment,
  canRead,
  onDelete,
  onQuote,
  onClose,
}: {
  annotation: FileAnnotation;
  settings: ReaderSettings;
  me: Author;
  editable: boolean;
  focusComment: boolean;
  onColor: (c: AnnotationColor) => void;
  onDraft: (comment: string | null) => boolean;
  onComment: (previous: FileAnnotation, comment: string | null) => void;
  canRead: () => boolean;
  onDelete: () => void;
  onQuote: () => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(a.comment ?? "");
  const field = useRef<HTMLTextAreaElement>(null);
  const base = useRef<FileAnnotation | null>(null);
  // Someone else's change arrives while the field isn't being typed in.
  useEffect(() => {
    if (document.activeElement !== field.current) {
      setDraft(a.comment ?? "");
    }
  }, [a.comment]);
  useEffect(() => {
    if (!focusComment || !editable) return;
    // Once placed: the popover is hidden until it knows where it goes, and a hidden field can't take the focus.
    const frame = requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [focusComment, editable]);
  // The field grows with its text.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  const save = () => {
    const previous = base.current;
    if (!previous) return;
    base.current = null;
    onComment(previous, draft.trim() || null);
  };
  const saveOnClose = useRef(save);
  saveOnClose.current = save;
  useLayoutEffect(() => () => saveOnClose.current(), []);
  const quote = (a.anchor as TextAnchor).text?.quote ?? null;
  const mine = a.createdBy === me.id;
  const avatar = useAvatar(a.createdBy);

  return (
    <div className="p-2 text-sm" data-annotation-popover={a.id}>
      <div className="flex items-center gap-2">
        {editable ? (
          <ColorDots value={a.color} onPick={onColor} settings={settings} size={14} />
        ) : (
          <span className="flex items-center gap-1.5 px-1 text-xs text-neutral-500">
            <ColorDot color={a.color} /> {colorLabel(a.color, settings)}
          </span>
        )}
      </div>
      {editable ? (
        <textarea
          ref={field}
          rows={1}
          value={draft}
          onChange={(e) => {
            const value = e.target.value;
            if (!onDraft(value.trim() || null)) return;
            base.current ??= a;
            setDraft(value);
          }}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              save();
              onClose();
            }
          }}
          placeholder={t("reader.commentPlaceholder")}
          aria-label={t("reader.comment")}
          className="mt-1.5 block w-full resize-none rounded-md border border-transparent bg-neutral-50 px-2 py-1.5 text-sm outline-none placeholder:text-neutral-400 focus:border-neutral-300 focus:bg-white dark:bg-neutral-800/60 dark:focus:border-neutral-600 dark:focus:bg-neutral-900"
          maxLength={10_000}
          data-annotation-comment
        />
      ) : (
        a.comment && <p className="mt-1.5 px-1 whitespace-pre-wrap text-neutral-800 dark:text-neutral-200">{a.comment}</p>
      )}
      <div className="mt-1.5 flex items-center gap-0.5">
        <button type="button" className={btn} onClick={onQuote} title={t("reader.quoteHint")}>
          <Quote size={13} /> {t("reader.quote")}
        </button>
        {quote && (
          <button
            type="button"
            className={btn}
            onClick={() => {
              if (canRead()) void copyText(quote).then((ok) => ok && toast({ text: t("common.copied") }));
            }}
            title={t("common.copy")}
            aria-label={t("common.copy")}
          >
            <Copy size={13} />
          </button>
        )}
        {editable && (
          <button
            type="button"
            className={`${btn} ml-auto hover:text-red-600 dark:hover:text-red-400`}
            onClick={onDelete}
            title={t("common.delete")}
            aria-label={t("common.delete")}
            data-annotation-delete
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>
      <p className="mt-1 flex items-center gap-1.5 border-t border-neutral-100 px-1 pt-1.5 text-xs text-neutral-400 dark:border-neutral-800">
        {!mine && <Avatar name={a.createdByName} url={avatar} size={16} />}
        <span className="truncate">{mine ? t("common.you") : a.createdByName}</span>
        <span>·</span>
        <span className="shrink-0">{formatWhen(a.createdAt)}</span>
      </p>
    </div>
  );
}
