import type { NotSent } from "../sync";
import { breadcrumb, pageTitle, type Translate, type indexCatalog } from "./model";

type Catalog = ReturnType<typeof indexCatalog>;
type Value = NotSent["values"][string]["intent"];

function location(catalog: Catalog, value: Value | undefined, t: Translate) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const space = typeof value.workspaceId === "string" ? catalog.spaces.get(value.workspaceId) : undefined;
  const parent = typeof value.parentId === "string" ? catalog.pages.get(value.parentId) : undefined;
  if (parent) {
    const path = breadcrumb(catalog, parent, t);
    return [path.space, ...path.ancestors.map(({ title }) => title), pageTitle(parent, t)].join(" › ");
  }
  if (space) return [space.name, t("page.moveRoot")].join(" › ");
}

export function describeNotSent({ command, values, reason }: NotSent, catalog: Catalog, t: Translate) {
  const id = "id" in command.payload && typeof command.payload.id === "string" ? command.payload.id : undefined;
  const page = id ? catalog.pages.get(id) : undefined;
  const title = page ? pageTitle(page, t) : t("common.untitled");
  const label =
    command.type === "page.rename"
      ? t("common.rename")
      : command.type === "page.move"
        ? t("page.moveSpaceButton")
        : command.type === "page.create"
          ? t("page.new")
          : t("mobileSidebar.changesNotSent");
  const titleText = (value: Value | undefined) => (typeof value === "string" ? value.trim() || t("common.untitled") : undefined);
  const rename = values.title;
  const move = values.location;
  const intent = rename ? titleText(rename.intent) : location(catalog, move?.intent, t);
  const current = rename ? titleText(rename.current) : location(catalog, move?.current, t);
  const message =
    reason === "locked"
      ? t("error.pageLocked")
      : reason === "conflict"
        ? t("mobileSidebar.syncConflicted")
        : command.type === "page.move"
          ? t("mobileSidebar.moveFailed")
          : t("mobileSidebar.editFailed");
  return { title, label, intent, current, message };
}
