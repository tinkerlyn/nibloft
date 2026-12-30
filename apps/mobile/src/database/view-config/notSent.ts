import type { Translate } from "../../sidebar/model";
import type { NotSent } from "../../sync/types";
import type { ViewCommand } from "./command";

const labels: Record<string, Parameters<Translate>[0]> = {
  name: "common.rename",
  position: "mobileView.reorder",
  type: "view.layout",
  "config:columns": "view.columns",
  "config:calculations": "table.calculations",
  "config:sorts": "view.sort",
  "config:filters": "view.filter",
  "config:simpleFilters": "view.filter",
  "config:filterMode": "view.filter",
  "config:groupBy": "view.group",
  "config:groupCategories": "view.group",
  "config:groupOrder": "view.group",
  "config:collapsedGroups": "view.group",
  "config:subGroupBy": "view.group",
  "config:subGroupCategories": "view.group",
  "config:subGroupOrder": "view.group",
  "config:collapsedSubGroups": "view.group",
  "config:dateProperty": "view.dateProperty",
  "config:calendarMode": "view.layout",
  "config:timelineScale": "view.layout",
};

export function describeViewFailure({ reason, values, outcome, filterRows }: NotSent, command: ViewCommand, title: string | undefined, t: Translate) {
  const keys = Object.keys(values).map((field) => labels[field] ?? "mobileView.settings");
  const label =
    command.type === "view.create"
      ? t(command.payload.duplicateOf ? "view.duplicate" : "view.new")
      : command.type === "view.delete"
        ? t("view.delete")
        : [...new Set(keys)].map((key) => t(key)).join(", ");
  const deleted = outcome?.outcome === "conflicted" && outcome.current.fields.view?.value === null;
  const message =
    outcome?.outcome === "refused" && outcome.reason === "validation"
      ? outcome.message
      : t(deleted || reason === "target_deleted" || reason === "not_found" ? "mobileView.deleted" : viewReason(reason));
  const name = values.name;
  return {
    title: title ?? t("view.tabs"),
    label,
    message,
    intent: command.type === "view.create" ? command.payload.name : typeof name?.intent === "string" ? name.intent : filterRows?.map((title) => title.trim() || t("common.untitled")).join(", "),
    current: typeof name?.current === "string" ? name.current : undefined,
    canRetry: !deleted && reason !== "target_deleted" && reason !== "not_found",
    copyText: undefined,
  };
}

function viewReason(reason: string): Parameters<Translate>[0] {
  switch (reason) {
    case "conflict":
    case "conflicted":
      return "mobileView.conflict";
    case "locked":
      return "error.pageLocked";
    case "clock_skew":
      return "mobileAccount.checkClock";
    case "access_changed":
    case "no_permission":
      return "mobileView.accessChanged";
    case "edit_base_requires_review":
      return "mobileView.baseChanged";
    case "dependency_failed":
      return "mobileView.dependencyFailed";
    case "view_commands_unavailable":
      return "mobileView.unsupported";
    case "delivery_unconfirmed_after_reset":
    case "delivery_unconfirmed_after_expiry":
    case "id_reused":
      return "mobileView.unconfirmed";
    case "last_view":
      return "error.lastView";
    default:
      return "mobileView.refused";
  }
}
