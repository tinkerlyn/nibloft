import { Fragment, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Bot, FileInput, MessageSquare, Workflow } from "lucide-react";
import { intlLocale, t, type DatabaseProperty, type SelectOption } from "@nibloft/shared";
import {
  ACTIVITY_FILTERS,
  activityCellKey,
  activityLine,
  activityParts,
  activityValues,
  type ActivityCell,
  type ActivityEntry,
  type ActivityFilter,
  type ActivityLine,
  type ActivityValue,
} from "@nibloft/shared/activity";
import { formatDate, formatNumber } from "../database/format";
import { OptionChip } from "../database/OptionPicker";
import { ReadState } from "../database/ReadState";
import { activityQuery } from "../lib/activity";
import { RowTitle } from "../lib/icons";
import { useChangePolling } from "../lib/live-stream";
import type { ActivityProps } from "./Activity";
import { Avatar } from "./Avatar";
import { Button } from "./ui";

/** Shown under a text until somebody asks for more. */
const NEWEST = 5;
/** Of a text in a cell. All of it is in the cell, or was. */
const LONGEST = 160;

const FILTERS = { all: "itemActivity.filterAll", changes: "itemActivity.filterChanges", comments: "itemActivity.filterComments" } as const satisfies Record<
  ActivityFilter,
  string
>;
const EMPTY = { all: "itemActivity.empty", changes: "itemActivity.emptyChanges", comments: "itemActivity.emptyComments" } as const satisfies Record<
  ActivityFilter,
  string
>;

export function ActivityList({ pageId, databaseId, whole }: ActivityProps) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [more, setMore] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const read = useInfiniteQuery({ ...activityQuery(pageId, databaseId, filter), ...useChangePolling("database", 20_000) });
  const entries = read.data?.pages.flatMap((page) => page.entries);
  const open = whole || more;
  const shown = open ? entries : entries?.slice(0, NEWEST);
  const folded = !open && !!entries && entries.length > NEWEST;
  // The button goes away or down: the keyboard goes on from the first of the new entries.
  const goOnFrom = (at: number) => requestAnimationFrame(() => list.current?.children[at]?.querySelector<HTMLElement>("[tabindex]")?.focus());

  return (
    <div className={entries ? undefined : "print:hidden"}>
      {open && <Filter value={filter} onChange={setFilter} />}
      <ReadState read={read} lost={null} lines={3} className="mt-3" />
      {entries && !entries.length && <p className="mt-3 text-neutral-500">{t(EMPTY[filter])}</p>}
      {!!shown?.length && (
        <ul ref={list} className="mt-3 space-y-3" aria-busy={read.isFetchingNextPage}>
          {shown.map((entry) => (
            <Entry key={entry.id} entry={entry} pageId={pageId} />
          ))}
        </ul>
      )}
      {folded && (
        <More
          onClick={() => {
            setMore(true);
            goOnFrom(NEWEST);
          }}
        >
          {t("itemActivity.showMore")}
        </More>
      )}
      {open && read.hasNextPage && (
        <More
          disabled={read.isFetchingNextPage}
          onClick={() => {
            const at = entries!.length;
            void read.fetchNextPage().then(() => goOnFrom(at));
          }}
        >
          {t("itemActivity.showOlder")}
        </More>
      )}
      {open && read.data?.pages.at(-1)?.unrecorded && <p className="mt-3 text-xs text-neutral-500">{t("itemActivity.unrecorded")}</p>}
    </div>
  );
}

const More = (props: React.ComponentProps<"button">) => (
  <Button type="button" variant="ghost" {...props} className="mt-1 -ml-3 text-neutral-500! print:hidden" />
);

function Filter({ value, onChange }: { value: ActivityFilter; onChange: (filter: ActivityFilter) => void }) {
  const name = useId();
  return (
    <fieldset className="mt-3 inline-flex rounded-md bg-neutral-100 p-0.5 print:hidden dark:bg-neutral-800">
      <legend className="sr-only">{t("itemActivity.filter")}</legend>
      {ACTIVITY_FILTERS.map((filter) => (
        <label
          key={filter}
          className="cursor-pointer rounded px-2.5 py-1 text-xs text-neutral-600 has-checked:bg-white has-checked:font-medium has-checked:text-neutral-900 has-checked:shadow-sm has-focus-visible:ring-2 has-focus-visible:ring-neutral-400/60 dark:text-neutral-300 dark:has-checked:bg-neutral-600 dark:has-checked:text-white"
        >
          <input type="radio" name={name} value={filter} checked={value === filter} onChange={() => onChange(filter)} className="sr-only" />
          {t(FILTERS[filter])}
        </label>
      ))}
    </fieldset>
  );
}

function Entry({ entry, pageId }: { entry: ActivityEntry; pageId: string }) {
  const line = activityLine(entry);
  return (
    <li className="flex gap-2.5 break-inside-avoid" data-activity-entry={entry.type === "change" ? `${entry.kind} ${entry.source}` : entry.type}>
      <Sign line={line} entry={entry} />
      {/* Where "Show more" goes on from: not a stop of its own for the keyboard. */}
      <div className="min-w-0 flex-1 leading-6 break-words outline-none" tabIndex={-1}>
        <Sentence say={(slots) => t(line.key, { ...slots, count: line.count ?? 0 })} cell={line.cell} who={line.who} />
        {/* Each dot goes along with what follows it when the line breaks. */}
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          {line.ways.map(({ text, name = "" }) => (
            <Fragment key={text}> ·&nbsp;{t(text, { name })}</Fragment>
          ))}{" "}
          <span className="whitespace-nowrap">
            · <Time at={entry.at} />
          </span>
        </span>
        {line.cells.length > 0 && (
          <ul className="text-neutral-600 dark:text-neutral-400">
            {line.cells.map((cell, at) => (
              <li key={cell.propertyId ?? `gone ${at}`}>
                <Sentence say={(slots) => t(activityCellKey(cell), slots)} cell={cell} who={null} />
              </li>
            ))}
          </ul>
        )}
        {entry.type === "comment" && (
          <Link
            to={`/page/${pageId}?comment=${entry.threadId}`}
            className="mt-0.5 line-clamp-3 rounded border-l-2 border-neutral-300 pl-2 text-neutral-600 hover:border-neutral-500 hover:text-neutral-900 dark:border-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200"
          >
            {entry.text}
          </Link>
        )}
      </div>
    </li>
  );
}

/** A person's picture, or a sign of what did it. */
function Sign({ line: { who }, entry }: { line: ActivityLine; entry: ActivityEntry }) {
  if (who && "person" in who)
    return (
      <span aria-hidden className="mt-0.5 shrink-0">
        <Avatar name={who.person.name} url={who.person.avatarUrl} size={20} />
      </span>
    );
  const source = entry.type === "change" ? entry.source : null;
  const Icon = entry.type === "comment" ? MessageSquare : source === "form" ? FileInput : source === "automation" || source === "recurrence" ? Workflow : Bot;
  return (
    <span aria-hidden className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-neutral-100 text-neutral-500 dark:bg-neutral-800">
      <Icon size={12} />
    </span>
  );
}

const name = (text: string) => <span className="font-medium text-neutral-900 dark:text-neutral-100">{text}</span>;

function Sentence({ say, cell, who }: { say: Parameters<typeof activityParts>[0]; cell?: ActivityCell; who: ActivityLine["who"] }) {
  return activityParts(say).map((part, at) => {
    if (typeof part === "string") return <Fragment key={at}>{part}</Fragment>;
    if (part.slot === "who") return <Fragment key={at}>{who && name("person" in who ? who.person.name : t(who.text, { name: who.name ?? "" }))}</Fragment>;
    if (!cell) return null;
    if (part.slot === "column") return <Fragment key={at}>{name(cell.name || t("common.untitled"))}</Fragment>;
    const { values, more } = activityValues(cell, part.slot);
    const all: ReactNode[] = values.map((value, index) => <Value key={index} value={value} cell={cell} />);
    if (more) all.push(<Fragment key="more">{t("itemActivity.more", { count: more })}</Fragment>);
    return <Fragment key={at}>{all.flatMap((one, index) => (index ? [", ", one] : [one]))}</Fragment>;
  });
}

function Value({ value, cell }: { value: ActivityValue; cell: ActivityCell }) {
  switch (value.type) {
    case "option":
      return (
        <span className="inline-flex max-w-full align-middle">
          <OptionChip option={{ id: "", ...value.option } satisfies SelectOption} status={cell.type === "status"} />
        </span>
      );
    case "row":
      return value.id === null ? (
        <span className="text-neutral-500 italic">{t("itemActivity.deletedItem")}</span>
      ) : (
        <Link
          to={`/page/${value.id}`}
          className="font-medium underline decoration-neutral-300 underline-offset-2 hover:decoration-current dark:decoration-neutral-600"
        >
          {value.key && <span className="mr-1 text-neutral-500 tabular-nums">{value.key}</span>}
          <RowTitle row={value} />
        </Link>
      );
    case "person":
      return value.name === null ? <span className="text-neutral-500 italic">{t("itemActivity.deletedAccount")}</span> : name(value.name);
    case "number":
      return name(formatNumber(value.number, { type: cell.type ?? "number", config: cell.format ?? {} } as DatabaseProperty, intlLocale()));
    case "date":
      return name(formatDate(value, intlLocale()));
    case "checkbox":
      return name(t(value.checked ? "itemActivity.checked" : "itemActivity.unchecked"));
    case "file":
      return name(value.name);
    case "text":
      return name(value.text.length > LONGEST ? `${value.text.slice(0, LONGEST)}…` : value.text);
  }
}

/** "10:42" today, else with the day. The whole of it is in its title. */
function Time({ at }: { at: string }) {
  const date = new Date(at);
  const now = new Date();
  const day: Intl.DateTimeFormatOptions =
    date.toDateString() === now.toDateString()
      ? {}
      : { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) };
  const said = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlLocale(), options).format(date);
  return (
    <time dateTime={at} title={said({ dateStyle: "full", timeStyle: "short" })}>
      {said({ ...day, hour: "2-digit", minute: "2-digit" })}
    </time>
  );
}
