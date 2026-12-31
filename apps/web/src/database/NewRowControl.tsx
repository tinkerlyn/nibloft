import { cloneElement, useState, type MouseEvent, type ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";
import { t, type DatabaseData, type NewRowValues } from "@nibloft/shared";
import { CreationSplit, useTypedCreation } from "../components/TypedCreation";
import { pageTitle } from "../lib/tree";
import { Popover } from "./Popover";
import { inProject, placed } from "./rowRights";
import { foundRows } from "./rowSearch";

/** The button a view shows to add a row. */
export type RowButton = ReactElement<{ onClick?: (e: MouseEvent<HTMLElement>) => void }>;

/**
 * Adds a row (`add`) with what the view gives it (`prefill`), or one of another type. Somebody who can add rows in some projects
 * only chooses the project here when nothing else names it, and finds no button where theirs wouldn't fit.
 */
export function NewRowControl({
  data,
  prefill,
  add,
  primary,
  className,
  toggleClassName,
  onCreated,
}: {
  data: DatabaseData;
  prefill: () => NewRowValues;
  add: (row: NewRowValues) => void;
  primary: RowButton;
  className?: string;
  toggleClassName?: string;
  onCreated?: (id: string) => void;
}) {
  const { types, choose, dialog } = useTypedCreation();
  const [button, setButton] = useState<HTMLElement | null>(null);
  const [asking, setAsking] = useState<{ then: (row: NewRowValues) => void } | null>(null);
  if (data.createIn && placed(data, prefill()) === null) return null;
  const make = (then: (row: NewRowValues) => void) => {
    const row = placed(data, prefill());
    if (row === "ask") setAsking({ then });
    else if (row) then(row);
  };
  const create = (type: (typeof types)[number]) => make((row) => void choose(type, { databaseId: data.id, prefill: row }, onCreated));
  const main = cloneElement(primary as ReactElement<Record<string, unknown>>, {
    ref: setButton,
    // In a view filtered on Files, it asks for the PDF: a Document row would leave the view at once.
    onClick: () => (prefill().pageType === "file" && types.includes("file") ? create("file") : make(add)),
  });
  return (
    <>
      <CreationSplit
        types={types}
        primary={main}
        className={className}
        toggleClassName={toggleClassName}
        onChoice={(type) => {
          if (type !== "document") create(type);
        }}
      />
      {asking && button && (
        <ProjectChoice
          data={data}
          anchor={button}
          onClose={() => setAsking(null)}
          onChoose={(project) => {
            setAsking(null);
            asking.then(inProject(data.accessPropertyId!, project, prefill()));
          }}
        />
      )}
      {dialog}
    </>
  );
}

/** The projects in which they can add rows, by title. */
function ProjectChoice({
  data,
  anchor,
  onClose,
  onChoose,
}: {
  data: DatabaseData;
  anchor: HTMLElement;
  onClose: () => void;
  onChoose: (project: string) => void;
}) {
  const column = data.properties.find(({ id }) => id === data.accessPropertyId);
  const found = useQuery(foundRows(column?.config.databaseId ?? "", ""));
  const titles = new Map((found.data?.rows ?? []).map(({ id, title }) => [id, title]));
  // Those that the search left out, having found enough, are known by the rows on screen.
  const projects = data.createIn!.flatMap((id) => {
    const title = titles.get(id) ?? data.related[id]?.title;
    return title === undefined ? [] : [{ id, title: pageTitle(title) }];
  });
  return (
    <Popover anchor={anchor} onClose={onClose} width={240}>
      <div role="menu" aria-label={column?.name} className="max-h-72 overflow-y-auto" data-project-choice>
        <div className="truncate px-2 pb-1 pt-1 text-xs font-medium text-neutral-500">{t("table.newRowIn", { name: column?.name ?? "" })}</div>
        {projects.map(({ id, title }) => (
          <button
            key={id}
            type="button"
            role="menuitem"
            onClick={() => onChoose(id)}
            className="flex w-full items-center rounded px-2 py-1.5 text-left hover:bg-neutral-100 pointer-coarse:min-h-10 dark:hover:bg-neutral-800"
          >
            <span className="truncate">{title}</span>
          </button>
        ))}
        {found.isError && !projects.length && <p className="px-2 py-1 text-neutral-500">{t("cell.relatedUnavailable")}</p>}
      </div>
    </Popover>
  );
}
