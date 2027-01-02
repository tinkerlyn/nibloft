import { intlLocale, t } from "@nibloft/shared";
import type { NamesShown, ProjectAccess } from "@nibloft/shared/project-sharing";
import { pageRoleLabel } from "../lib/labels";
import { pageTitle } from "../lib/tree";

const HELP = "mt-1 block text-xs text-neutral-500";
const listed = (names: readonly string[]) => new Intl.ListFormat(intlLocale(), { type: "conjunction" }).format(names);

/** The options of each column, by name. */
export const optionNames = (options: NamesShown["options"]) =>
  options.map(({ column, names }) => t("itemAccess.optionsOf", { column, names: names.join(", ") })).join(" · ");

/** Who gets access to items through which project, or loses it. `adding`: columns are about to be added as well. */
export function AccessList({
  access: { projects, columns, options, outside },
  adding = false,
  ends = false,
}: {
  access: ProjectAccess;
  adding?: boolean;
  ends?: boolean;
}) {
  return (
    <div className="space-y-2" data-access-list>
      {!projects.length && <p className="text-neutral-500">{t(ends ? "itemAccess.loseNobody" : "adopt.shareNobody")}</p>}
      {projects.length > 0 && (
        <ul className="max-h-[40dvh] space-y-2 overflow-y-auto">
          {projects.map(({ id, title, items, people, groups, invitations }) => (
            <li key={id}>
              <span className="font-medium wrap-anywhere">{pageTitle(title)}</span>{" "}
              <span className="text-neutral-500">({t("adopt.shareItems", { count: items })})</span>
              <ul className="ml-4 list-disc wrap-anywhere">
                {people.map(({ name, role }, i) => (
                  <li key={`person ${i}`}>{`${name} (${pageRoleLabel(role)})`}</li>
                ))}
                {groups.map(({ name, role }, i) => (
                  <li key={`group ${i}`}>{`${t("adopt.shareGroup", { name })} (${pageRoleLabel(role)})`}</li>
                ))}
                {invitations.map(({ email, role, ends: stops }, i) => (
                  <li key={`invitation ${i}`}>
                    {stops && !ends ? t("itemAccess.invitedEnds", { email }) : t("itemAccess.invited", { email, role: pageRoleLabel(role) })}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {!ends && projects.length > 0 && columns.length > 0 && (
        <p className={HELP}>{t(adding ? "adopt.shareColumns" : "adopt.shareColumnsOnly", { names: listed(columns) })}</p>
      )}
      {!ends && options.length > 0 && <p className={HELP}>{t("itemAccess.options", { names: optionNames(options) })}</p>}
      {!ends && outside > 0 && <p className={HELP}>{t("itemAccess.outside", { count: outside })}</p>}
    </div>
  );
}
