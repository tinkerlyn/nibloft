import { NavLink } from "react-router-dom";
import type { WorkspaceSummary } from "@nibloft/shared";
import { featurePlaces } from "../lib/screens";

/** In the sidebar, under the name of a space: the places of the features that are on in it. */
export function FeatureLinks({ workspace }: { workspace: Pick<WorkspaceSummary, "id" | "features"> }) {
  return featurePlaces
    .filter(({ feature }) => workspace.features?.includes(feature))
    .map(({ path, title, icon: Icon }) => (
      <NavLink
        key={path}
        to={`/workspace/${workspace.id}/${path}`}
        className="nt-tree-row min-h-8 gap-2 px-2 text-sm aria-[current=page]:bg-neutral-200/80 touch:min-h-11 dark:aria-[current=page]:bg-neutral-800"
        data-feature-place={path}
      >
        <Icon size={16} className="shrink-0 text-neutral-500" /> <span className="truncate">{title()}</span>
      </NavLink>
    ));
}
