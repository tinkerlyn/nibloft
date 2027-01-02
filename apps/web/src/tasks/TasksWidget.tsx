import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { ListChecks } from "lucide-react";
import { dayString, t } from "@nibloft/shared";
import { empty, isPublic, Widget } from "../editor/HomeWidgets";
import { tool } from "../editor/widgets/shared";
import { byDate, listedKey, ListedLine } from "./TasksPage";
import { useRowTasks, useTasks } from "./queries";

/** The first to-dos still to do, from every page and every task list: the dated ones first, soonest first. */
export function TasksListView({ node, extension }: NodeViewProps) {
  const hidden = isPublic(extension);
  const query = useTasks({}, { enabled: !hidden });
  const assigned = useRowTasks({}, { enabled: !hidden });
  const ready = !!query.data && (!!assigned.data || assigned.isError);
  const limit = Number(node.attrs.limit) || 5;
  const today = dayString(new Date());
  const sorted = useMemo(() => (ready ? byDate(assigned.data?.tasks ?? [], query.data!.tasks) : []), [ready, query.data, assigned.data]);
  if (hidden) return <NodeViewWrapper />;
  const more = sorted.length - limit;
  return (
    <Widget
      name="tasks"
      icon={<ListChecks size={14} />}
      title={t("tasks.title")}
      tools={
        <Link to="/tasks" className={tool}>
          {t("tasks.seeAll")}
        </Link>
      }
    >
      {ready && !sorted.length && <p className={empty}>{t("widget.tasksEmpty")}</p>}
      {sorted.length > 0 && (
        <ul className="nt-tasks -mx-3 list-none! pl-0!" data-tasks-widget>
          {sorted.slice(0, limit).map((entry) => (
            <ListedLine key={listedKey(entry)} entry={entry} today={today} />
          ))}
        </ul>
      )}
      {more > 0 && (
        <Link to="/tasks" className="mt-1 inline-block text-xs text-neutral-500 hover:underline">
          {t("tasks.more", { count: more })}
        </Link>
      )}
    </Widget>
  );
}
