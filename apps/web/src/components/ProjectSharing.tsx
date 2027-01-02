import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { atLeast, intlLocale, t, type PageRole } from "@nibloft/shared";
import { MANY_PROJECTS, roleOnItems, type ItemsShared, type SharedThrough } from "@nibloft/shared/project-sharing";
import { optionNames } from "../database/AccessList";
import { AccessDialog } from "../database/ItemAccess";
import { api } from "../lib/api";
import { pageRoleLabel } from "../lib/labels";
import { OPEN_SHARING } from "../lib/openSharing";
import { pageTitle } from "../lib/tree";
import { Button, ErrorText } from "./ui";

/** The parts of the share dialog that tell of projects and their items (docs/TRACKER_CONTRACTS.md, "Access to rows"). */

const BOX = "space-y-2 rounded-lg border border-neutral-200 p-3 text-sm dark:border-neutral-800";
const SMALL = "text-xs text-neutral-500";
const listed = (names: string[]) => new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(names);

/** Whether this person can share the page at all: not without the items that would come along. */
export const canGiveItems = (items: ItemsShared[] = []) => items.every(({ follows, most }) => !follows || !!most);
/** Whether this person can give a role. The server refuses what would be more than they have on the items themselves. */
export const canGive = (items: ItemsShared[] = [], role: PageRole) => items.every(({ follows, most }) => !follows || atLeast(most, roleOnItems(role)));

/** What people get with a project, said before it is shared. */
export function ItemsAlong({ pageId, items }: { pageId: string; items: ItemsShared[] }) {
  if (!canGiveItems(items))
    return (
      <p className={BOX} data-items-along="none">
        {t("projectShare.needsItems")}
      </p>
    );
  const most = items.find((one) => one.follows && one.most !== "editor")?.most;
  return (
    <>
      {items.map((one) => one.database && <ItemsOf key={one.database.id} pageId={pageId} shared={{ ...one, database: one.database }} />)}
      {most && <p className={SMALL}>{t("projectShare.most", { role: pageRoleLabel(most) })}</p>}
    </>
  );
}

function ItemsOf({ pageId, shared }: { pageId: string; shared: ItemsShared & Required<Pick<ItemsShared, "database">> }) {
  const qc = useQueryClient();
  const [turningOn, setTurningOn] = useState(false);
  const { follows, database, items = 0, names, shown, mayShow, maySwitch } = shared;
  const title = pageTitle(database.title);
  const show = useMutation({
    mutationFn: () => api(`/pages/${pageId}/items-section`, { method: "POST", body: { databaseId: database.id } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["shares", pageId] }),
  });
  if (!follows)
    return (
      <div className={BOX} data-items-along="off">
        <p>{t("projectShare.off", { title })}</p>
        {maySwitch && (
          <Button type="button" variant="ghost" onClick={() => setTurningOn(true)}>
            {t("itemAccess.title")}…
          </Button>
        )}
        {turningOn && (
          <AccessDialog databaseId={database.id} column={{ id: database.propertyId, name: database.column }} change="on" onClose={() => setTurningOn(false)} />
        )}
      </div>
    );
  return (
    <div className={BOX} data-items-along="on">
      <p>
        {t("projectShare.gives", { title })} <span className="text-neutral-500">{t("projectShare.now", { count: items })}</span>
      </p>
      <details>
        <summary className="cursor-pointer text-neutral-600 touch:min-h-11 dark:text-neutral-300">{t("projectShare.sees")}</summary>
        <div className={`mt-1 space-y-1 ${SMALL}`}>
          {!!names?.columns.length && <p>{t("adopt.shareColumnsOnly", { names: listed(names.columns) })}</p>}
          {!!names?.options.length && <p>{t("itemAccess.options", { names: optionNames(names.options) })}</p>}
          <p>{t("projectShare.editors")}</p>
          <p>{t("projectShare.seesNot")}</p>
          <p>{t("projectShare.onlyAdds")}</p>
        </div>
      </details>
      {shown === false && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs dark:border-amber-800 dark:bg-amber-950" data-items-hidden>
          <p>{t("projectShare.hidden")}</p>
          {mayShow && (
            <>
              <p className="mt-1">{t("projectShare.showHelp")}</p>
              <Button type="button" variant="ghost" disabled={show.isPending} onClick={() => show.mutate()}>
                {t("projectShare.show")}
              </Button>
            </>
          )}
          <ErrorText error={show.error} />
        </div>
      )}
    </div>
  );
}

/** Said of people with many projects one by one: sharing the whole tracker is better. */
export const ManyProjects = ({ names }: { names: string[] }) =>
  names.length ? (
    <p className={BOX} data-many-projects>
      {t("projectShare.many", { names: listed(names), count: MANY_PROJECTS })}
    </p>
  ) : null;

/** Who has an item by its project: shown with it, and changed where the project is shared. */
export function ThroughProject({
  through: { project, shares, groupShares },
  badges,
  onClose,
}: {
  through: SharedThrough;
  badges: { group: ReactNode; guest: ReactNode };
  onClose: () => void;
}) {
  const rows = [
    ...groupShares.map((g) => ({
      key: `group:${g.groupId}`,
      name: g.name,
      badge: badges.group,
      about: t("group.memberCount", { count: g.memberCount }),
      role: g.role,
    })),
    ...shares.map((s) => ({ key: s.userId, name: s.name, badge: s.guest && badges.guest, about: s.email, role: s.role })),
  ];
  const title = pageTitle(project.title);
  return (
    <>
      {rows.map(({ key, name, badge, about, role }) => (
        <li key={`project ${key}`} className="flex items-center justify-between gap-2 py-2 text-sm" data-through-project>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 truncate font-medium">
              {name}
              {badge}
            </div>
            <div className="text-xs text-neutral-500 wrap-anywhere">
              {about} · {t("projectShare.through", { title })}
            </div>
          </div>
          <span className="shrink-0 text-neutral-500">{pageRoleLabel(role)}</span>
        </li>
      ))}
      <li className="py-2 text-sm">
        <Link
          to={`/page/${project.id}`}
          state={project.mayShare ? OPEN_SHARING : undefined}
          onClick={onClose}
          className="inline-block text-blue-600 hover:underline touch:min-h-11 dark:text-blue-400"
        >
          {project.mayShare ? t("projectShare.ofProject", { title }) : title}
        </Link>
      </li>
    </>
  );
}
