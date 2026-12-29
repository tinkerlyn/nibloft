import { readButton } from "../../forms/admin/draft";
import type { DatabaseProperty, PropertyConfig } from "../../reuse/database";
import { pageTitle, type Translate } from "../../sidebar/model";
import type { NotSent, PageFrame, PropertyCommand } from "../../sync/types";
import { offerNames } from "../offers";
import { canWriteProperties } from "./choices";
import { severalEntriesLines, typeLabel } from "./labels";
import { cellsChanged, refusedProperty, severalEntries } from "./definition";
import { optionName } from "./options";

type Column = Partial<Pick<DatabaseProperty, "name" | "type" | "config">>;

const asColumn = (value: unknown): Column | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value : undefined);

function formLines(form: NonNullable<PropertyConfig["button"]>["form"] | undefined) {
  return form ? [form.title, ...form.fields.map(({ label }) => label)].filter((line) => line?.trim()) : [];
}

/** What a person would look at to tell two versions of a column apart. */
function summary({ name, type, config }: Column, offers: NotSent["offers"], t: Translate) {
  const options = config?.options
    ?.map((option) => optionName(option, t) + (option.when && offers ? ` (${offerNames(option.when, offers.properties, offers, t)})` : ""))
    .join(", ");
  return (
    [
      name,
      type && typeLabel(type, t),
      options && `${t("property.options")}: ${options}`,
      config?.expression,
      config?.prefix && `${t("property.prefix")}: ${config.prefix}`,
      config?.single && t("property.oneEntry"),
      ...formLines(config?.button?.form),
    ]
      .filter(Boolean)
      .join("\n") || undefined
  );
}

export function describePropertyFailure(record: NotSent, command: PropertyCommand, source: PageFrame | undefined, t: Translate) {
  const { values, reason, outcome, propertyName } = record;
  const several = severalEntries(record);
  const current = source ? asColumn(refusedProperty(record)) : undefined;
  const payload = command.type === "property.create" || command.type === "property.update" ? command.payload : undefined;
  const config = payload?.config as PropertyConfig | undefined;
  const button = config?.button;
  const name = (button && current?.name) || (propertyName ?? payload?.name);
  const action = {
    "property.create": "table.addProperty",
    "property.update": undefined,
    "property.setMeaning": "property.oneEntry",
    "property.delete": "property.delete",
    "properties.reorder": "mobileProperty.reorder",
  } as const;
  const key = action[command.type];
  const isPresent = command.type === "properties.reorder" ? values.order?.current !== undefined : !!current;
  const conflicted = command.type !== "property.create" && reason === "conflicted" && isPresent && canWriteProperties(source);
  const message =
    outcome?.outcome === "refused" && outcome.reason === "validation"
      ? outcome.message
      : t(
          reason === "conflicted"
            ? cellsChanged(record)
              ? "mobileProperty.cellsChanged"
              : "mobileProperty.conflict"
            : reason === "locked" || (reason === "access_changed" && source?.locked)
              ? "error.pageLocked"
              : reason === "clock_skew"
                ? "mobileAccount.checkClock"
                : reason === "dependency_failed"
                  ? "mobileView.dependencyFailed"
                  : "mobileSidebar.editFailed",
        );
  return {
    title: source ? pageTitle(source, t) : t(button ? "button.form" : "common.untitled"),
    label: [key && !button && t(key), name].filter(Boolean).join(": ") || t(button ? "button.form" : "row.properties"),
    intent: several
      ? severalEntriesLines(several, t).join("\n")
      : button
        ? formLines(button.form).join("\n") || undefined
        : payload && summary({ name: payload.name, type: payload.type, config }, record.offers, t),
    current: button
      ? formLines(current && readButton(current as DatabaseProperty)?.form).join("\n") || undefined
      : several
        ? undefined
        : current && summary(current, record.offers, t),
    message,
    canRetry: reason === "clock_skew" || conflicted || (!!several && canWriteProperties(source)),
    copyLabel: button ? ("mobileForm.copy" as const) : ("common.copy" as const),
    copyText: button ? JSON.stringify(button.form, null, 2) : config && JSON.stringify({ name: payload?.name, config }, null, 2),
  };
}
