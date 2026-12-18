import { useEffect, useRef, useState } from "react";
import { DESCRIPTION_MAX, t, type PageDetail } from "@nibloft/shared";

/** Under the title of a database page: the database's description, the place for a few lines of text. */
export function DatabaseIntro({ page, canEdit, onSave }: { page: PageDetail; canEdit: boolean; onSave: (description: string) => void }) {
  const [description, setDescription] = useState(page.description);
  const ref = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const pending = useRef<string | null>(null);

  // Changed elsewhere (another tab, another person, the iPad): shown, unless it is being typed here.
  useEffect(() => {
    if (pending.current === null) setDescription(page.description);
  }, [page.description]);

  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [description]);

  const flush = () => {
    window.clearTimeout(timer.current);
    if (pending.current === null) return;
    const value = pending.current;
    pending.current = null;
    onSave(value);
  };
  // Typed just before leaving the page: still saved.
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  });
  useEffect(() => () => flushRef.current(), []);

  const change = (value: string) => {
    setDescription(value);
    pending.current = value;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 400);
  };

  return (
    <div className="mt-1" data-database-intro>
      {(canEdit || description) && (
        <textarea
          ref={ref}
          rows={1}
          value={description}
          readOnly={!canEdit}
          maxLength={DESCRIPTION_MAX}
          onChange={(e) => change(e.target.value)}
          onBlur={flush}
          placeholder={t("database.descriptionPlaceholder")}
          aria-label={t("database.descriptionLabel")}
          className="mt-2 block w-full resize-none overflow-hidden bg-transparent text-sm text-neutral-600 outline-none placeholder:text-neutral-400 dark:text-neutral-300 dark:placeholder:text-neutral-500"
          data-database-description
        />
      )}
    </div>
  );
}
