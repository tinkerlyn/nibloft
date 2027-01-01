import { Link } from "react-router-dom";
import { Table2 } from "lucide-react";
import { t } from "@nibloft/shared";
import { ErrorText } from "../components/ui";
import { RowGlyph } from "../lib/icons";
import { useWorkspaces } from "../lib/queries";
import { pageTitle } from "../lib/tree";
import { useTrackers } from "./api";
import { Setups, SetUpTracker } from "./Setup";

/** The place "Trackers" of a space: its trackers with their databases, and for its owners the way to a new one. */
export function TrackersPage({ workspaceId }: { workspaceId: string }) {
  const { data: trackers, error } = useTrackers(workspaceId);
  const owner = useWorkspaces().data?.find(({ id }) => id === workspaceId)?.role === "owner";
  return (
    <div className="mx-auto max-w-3xl space-y-5 px-(--nt-gutter) py-(--nt-gutter-y)" data-trackers-page>
      <h1 className="text-2xl font-bold">{t("trackers.title")}</h1>
      <ErrorText error={error} />
      {!trackers && !error && <p className="text-sm text-neutral-500">{t("common.loading")}</p>}
      {trackers?.length === 0 && <p className="text-neutral-600 dark:text-neutral-300">{t(owner ? "trackerSetup.invite" : "trackerSetup.inviteOthers")}</p>}
      {owner && <Setups workspaceId={workspaceId} />}
      {trackers?.map(({ id, title, parts }) => (
        <section
          key={id}
          className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800"
          aria-label={title || t("trackers.items")}
          data-tracker={id}
        >
          <h2 className="mb-1 px-2 font-semibold break-words">{title || t("trackers.items")}</h2>
          <ul>
            {parts.map(
              ({ part, database }) =>
                database && (
                  <li key={part}>
                    <Link
                      to={`/page/${database.id}`}
                      className="flex min-h-9 items-center gap-2 rounded-md px-2 text-sm hover:bg-neutral-100 touch:min-h-11 dark:hover:bg-neutral-800"
                    >
                      <span className="flex w-5 shrink-0 justify-center">
                        <RowGlyph row={{ icon: database.icon }} fallback={<Table2 size={16} className="text-neutral-500" />} />
                      </span>
                      <span className={`min-w-0 break-words ${part === "items" ? "font-medium" : ""}`}>{pageTitle(database.title)}</span>
                    </Link>
                  </li>
                ),
            )}
          </ul>
        </section>
      ))}
      {trackers && owner && <SetUpTracker workspaceId={workspaceId} first={!trackers.length} />}
    </div>
  );
}
