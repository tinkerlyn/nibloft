import { useId, useState, type ReactNode } from "react";
import { ChevronRight, EyeOff } from "lucide-react";
import { t } from "@nibloft/shared";
import type { ArrangedSection } from "@nibloft/shared/page-arrangement";
import { usePrinting } from "../lib/print";

const FOLD_KEY = "nibloft-sections-";

function readFolds(databaseId: string): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(FOLD_KEY + databaseId) ?? "{}") as Record<string, boolean>;
  } catch {
    return {};
  }
}

/** What a person folded or unfolded themselves, in this browser, for all rows of the database. The rest is as the section says. */
export function useFoldedSections(databaseId: string) {
  const [own, setOwn] = useState(() => readFolds(databaseId));
  const toggle = (id: string, folded: boolean) => {
    setOwn({ ...own, [id]: folded });
    // Others may have changed theirs since: another page of the database, or another column of this one.
    const { [id]: _, ...next } = readFolds(databaseId);
    try {
      localStorage.setItem(FOLD_KEY + databaseId, JSON.stringify(Object.fromEntries([...Object.entries(next), [id, folded]].slice(-200))));
    } catch {
      // Private browsing: kept until the page is left.
    }
  };
  return [own, toggle] as const;
}

export const sectionName = ({ id, title }: Pick<ArrangedSection, "id" | "title">) => title || t(id === null ? "arrange.more" : "row.properties");

/** The sections of a row's page, with a line for each property (`children`). `databaseId`: whose folded sections are remembered; "public": under links. */
export function PropertySections({
  databaseId,
  sections,
  children,
}: {
  databaseId: string;
  sections: readonly ArrangedSection[];
  children: (propertyId: string) => ReactNode;
}) {
  const [folds, fold] = useFoldedSections(databaseId);
  const base = useId();
  // Paper can't be unfolded.
  const printing = usePrinting();
  return sections.map((section) => {
    const key = section.id ?? "more";
    const folded = !printing && section.headed && (folds[key] ?? section.folded);
    const body = `${base}-${key}`;
    return (
      // The same elements with a heading or without: a section that comes or goes must not take another one's focus.
      <section key={key} aria-label={section.headed ? sectionName(section) : undefined} data-section={key}>
        {section.headed && (
          <h2 className="mt-2 first:mt-0">
            <button
              type="button"
              aria-expanded={!folded}
              aria-controls={body}
              onClick={() => fold(key, !folded)}
              className="-ml-1 flex max-w-full items-center gap-1 rounded px-1 py-1 text-left text-xs font-medium text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
            >
              <ChevronRight
                size={14}
                aria-hidden
                className={`shrink-0 transition-transform motion-reduce:transition-none print:hidden ${folded ? "" : "rotate-90"}`}
              />
              <span className="truncate">{sectionName(section)}</span>
            </button>
          </h2>
        )}
        <div id={body} hidden={folded} className="space-y-0.5">
          {!folded && section.propertyIds.map(children)}
        </div>
      </section>
    );
  });
}

/** "2 hidden properties · Show": so that nobody has to guess why a field is missing. Draws nothing when there are none. */
export function HiddenProperties({ count, open, onToggle, children }: { count: number; open: boolean; onToggle: () => void; children: ReactNode }) {
  const body = useId();
  if (!count) return null;
  return (
    <div data-hidden-properties data-print-hide={!open || undefined}>
      <button
        type="button"
        data-print-hide
        aria-expanded={open}
        aria-controls={body}
        onClick={onToggle}
        className="-ml-1 mt-1 flex items-center gap-1.5 rounded px-1 py-1 text-xs text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
      >
        <EyeOff size={13} aria-hidden />
        <span>
          {t("arrange.hiddenCount", { count })} · <span className="underline">{t(open ? "arrange.hide" : "arrange.show")}</span>
        </span>
      </button>
      <div id={body} hidden={!open} className="space-y-0.5">
        {open && children}
      </div>
    </div>
  );
}
