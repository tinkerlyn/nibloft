import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Maximize2, Minimize2 } from "lucide-react";
import { t } from "@nibloft/shared";
import type { ViewSection } from "@nibloft/shared/presentation";
import { isLost } from "../lib/busy-read";
import { pageIcon } from "../lib/icons";
import { usePrinting } from "../lib/print";
import { pageTitle } from "../lib/tree";
import { DatabaseTable } from "./DatabaseTable";
import { useDatabase } from "./hooks";
import { ReadState } from "./ReadState";
import { sectionAt } from "./sectionAt";

/**
 * A view of a database as a section of a row's page: the rows that name the page, in a box of limited height. They are opened, edited
 * and made there as in a linked view. Somebody who can't open the database is not sent the section; one who loses it meanwhile
 * sees nothing of it.
 */
export function ViewSectionBody({ section, pageId }: { section: ViewSection; pageId: string }) {
  const { databaseId, within } = section;
  const at = sectionAt(section, pageId);
  const read = useDatabase(databaseId, at);
  const { data } = read;
  const [full, setFull] = useState(false);
  const printing = usePrinting();
  const box = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false);
  const lost = isLost(read.error);
  const there = !!data && !lost;
  useEffect(() => {
    const element = box.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setCut(element.scrollHeight > element.clientHeight + 1));
    observer.observe(element);
    observer.observe(element.firstElementChild!);
    return () => observer.disconnect();
  }, [there]);
  if (lost) return null;
  if (!data)
    return (
      <div data-print-wait={read.isPending ? "" : undefined}>
        <ReadState read={read} lost={null} className="mt-4 min-h-40" />
      </div>
    );

  const name = section.title || pageTitle(data.title);
  const gone = !data.views.length
    ? t("view.sectionGone")
    : within && !data.properties.some(({ id, type }) => id === within && type === "relation")
      ? t("view.sectionColumnGone")
      : null;
  const heading = (
    <>
      <span aria-hidden>{pageIcon(data.icon) ?? "🗃"}</span>
      <span className="truncate">{name}</span>
    </>
  );
  return (
    <section aria-label={name} className="mt-4">
      <div className="flex items-center gap-2">
        <h2 className="min-w-0 flex-1 font-semibold">
          {data.partial ? (
            // With only a part of the database, there is no page of it to open.
            <span className="inline-flex max-w-full items-center gap-1.5">{heading}</span>
          ) : (
            <Link to={`/page/${databaseId}`} title={t("linkedView.openOriginal")} className="inline-flex max-w-full items-center gap-1.5 hover:underline">
              {heading}
            </Link>
          )}
        </h2>
        {!gone && (cut || full) && (
          <button
            type="button"
            data-print-hide
            aria-expanded={full}
            className="flex shrink-0 items-center gap-1 rounded px-2 py-1 text-sm text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
            onClick={() => setFull(!full)}
          >
            {full ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
            {t(full ? "view.sectionLess" : "view.sectionFull")}
          </button>
        )}
      </div>
      {gone ? (
        <p className="mt-1 text-sm text-neutral-500">{gone}</p>
      ) : (
        <div ref={box} className={full || printing ? "" : "max-h-112 overflow-y-auto"} data-view-box>
          <div>
            <DatabaseTable id={databaseId} compact owner={at} />
          </div>
        </div>
      )}
    </section>
  );
}
