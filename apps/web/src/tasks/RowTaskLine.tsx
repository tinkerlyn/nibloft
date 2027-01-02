import { useRef, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { CalendarDays, FileText } from "lucide-react";
import { t, type SelectOption } from "@nibloft/shared";
import type { RowTask, TaskPlace } from "@nibloft/shared/row-tasks";
import { OptionChip } from "../database/OptionPicker";
import { Popover } from "../database/Popover";
import { pageIcon } from "../lib/icons";
import { formatMentionDate } from "../lib/reminders";
import { pageTitle } from "../lib/tree";
import { useSetRowStatus } from "./queries";

/** A row of a task list: its box, its key and title (a link to it), its status and date, and where it is from. */
export function RowTaskLine({ task, place, today }: { task: RowTask; place?: TaskPlace; today: string }) {
  const setStatus = useSetRowStatus(task);
  const line = useRef<HTMLLIElement>(null);
  const [choosing, setChoosing] = useState(false);
  const { done, finish, reopen, due, status, key } = task;
  const overdue = !done && !!due && due.slice(0, 10) < today;
  const name = pageTitle(task.title);
  const can = done ? !!reopen : finish.length > 0;
  const tick = () => {
    if (done) void setStatus(reopen!);
    else if (finish.length === 1) void setStatus(finish[0]!);
    else setChoosing(true);
  };
  return (
    <li ref={line} className="group flex items-start gap-2.5 px-3 py-1.5 text-sm" data-row-task={task.id} data-checked={done || undefined}>
      <input
        type="checkbox"
        className="mt-[1px]"
        checked={done}
        disabled={!can}
        title={can ? undefined : t(task.canEdit ? "tasks.rowNoDone" : "tasks.rowReadOnly")}
        aria-label={key ? `${key} ${name}` : name}
        onChange={tick}
      />
      {choosing && (
        <Popover anchor={line.current} onClose={() => setChoosing(false)} width={220}>
          <WaysToBeDone
            options={finish}
            onChoose={(option) => {
              setChoosing(false);
              void setStatus(option);
            }}
          />
        </Popover>
      )}
      <span className="min-w-0 flex-1">
        <Link to={`/page/${task.id}`} className={`break-words hover:underline ${done ? "text-neutral-400 line-through dark:text-neutral-500" : ""}`}>
          {key && <span className="mr-0.5 tabular-nums text-neutral-500">{key}</span>}
          {key && " "}
          {name}
        </Link>
        {(status || due || place) && (
          <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-neutral-500">
            {status && <OptionChip option={status} status />}
            {due && (
              <span className={`flex items-center gap-1 ${overdue ? "font-medium text-red-600 dark:text-red-400" : ""}`} data-task-date>
                <CalendarDays size={12} /> {formatMentionDate(due)}
              </span>
            )}
            {place && (
              <Link to={`/page/${place.id}`} className="flex min-w-0 items-center gap-1 hover:text-neutral-800 dark:hover:text-neutral-200">
                <span className="shrink-0">{pageIcon(place.icon) ?? <FileText size={12} />}</span>
                <span className="truncate">{pageTitle(place.title)}</span>
              </Link>
            )}
          </span>
        )}
      </span>
    </li>
  );
}

/** Where a list has several statuses that count as done: which of them. */
function WaysToBeDone({ options, onChoose }: { options: SelectOption[]; onChoose: (option: SelectOption) => void }) {
  const list = useRef<HTMLDivElement>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const items = [...list.current!.querySelectorAll<HTMLElement>("button")];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + step + items.length) % items.length]?.focus();
  };
  return (
    <div ref={list} role="group" aria-label={t("tasks.finishAs")} onKeyDown={onKeyDown} data-finish>
      <p className="px-2 pb-1 text-xs text-neutral-500">{t("tasks.finishAs")}</p>
      {options.map((option, i) => (
        <button
          key={option.id}
          type="button"
          autoFocus={!i}
          onClick={() => onChoose(option)}
          className="flex w-full items-center rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <OptionChip option={option} status />
        </button>
      ))}
    </div>
  );
}
