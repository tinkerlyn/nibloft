import { useContext, useEffect, useMemo, useState } from "react";
import { Alert } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Sheet } from "../../design/Sheet";
import type { CellValue, DatabaseProperty, DatabaseRow } from "../../reuse/database";
import { BULK_AUTOMATIONS_TOLD, bulkOptions } from "../../reuse/manyRows";
import { AdvancedCellContext } from "../cells/advanced/context";
import { DateFields } from "../cells/advanced/DateFields";
import { dateDraft } from "../cells/advanced/date";
import { parseAdvancedDraft } from "../cells/advanced/draft";
import { EditorInput, EditorText } from "../cells/advanced/controls";
import { personChoices, usePersonDirectory } from "../cells/advanced/people";
import { parseCellText } from "../cells/core/value";
import type { DatabaseModel, DatabaseSelection, ViewInfo } from "../model";
import { rightsBeside } from "../model/rights";
import { failureText } from "../refusals";
import { optionName } from "../schema/options";
import { Action, Note, SwitchRow } from "../view-config/controls";

/** In more projects than this, everybody is offered, and the server says whom it doesn't take. */
const PROJECTS_ASKED = 20;

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  info: ViewInfo;
  rows: readonly DatabaseRow[];
  prop: DatabaseProperty;
  apply: (value: CellValue) => Promise<void>;
  close: () => void;
};

/** Chooses one value for all the rows. Nothing is changed before the button says for how many. */
export function ValueSheet({ model, selection, info, rows, prop, apply, close }: Props) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const [choice, setChoice] = useState<CellValue>();
  const [text, setText] = useState("");
  const [date, setDate] = useState(() => dateDraft(null, prop.config.includeTime));
  const [empty, setEmpty] = useState(false);
  const [busy, setBusy] = useState(false);
  const count = rows.length;
  const listed = prop.type === "select" || prop.type === "status";
  const options = useMemo(() => (listed ? bulkOptions(prop, info.schema.properties, [...rows]) : []), [listed, prop, info.schema.properties, rows]);
  const typed = prop.type === "date" ? parseAdvancedDraft(prop, JSON.stringify(date), dateOrder) : parseCellText(prop, text, locale, dateOrder);
  const chosen = listed || prop.type === "person" || prop.type === "checkbox";
  // Half a date, or a field with nothing in it, is no value: it isn't taken for an empty one.
  const value: CellValue | undefined = empty ? null : chosen ? choice : (typed ?? undefined);
  const without = empty ? 0 : (options.find((option) => option.value === choice)?.without ?? 0);
  const invalid = !chosen && typed === undefined && !empty;
  const choose = (next: CellValue) => {
    setEmpty(false);
    setChoice(next);
  };
  const submit = () => {
    if (value === undefined || busy) return;
    setBusy(true);
    apply(value).catch((error: unknown) => {
      setBusy(false);
      Alert.alert(failureText(error, t));
    });
  };
  return (
    <Sheet
      scheme={scheme}
      title={t("bulk.title", { column: prop.name, count })}
      cancelLabel={t("common.cancel")}
      onCancel={close}
      primary={{ label: t("bulk.apply", { count }), onPress: submit, enabled: value !== undefined && !busy }}
    >
      {prop.type === "person" ? (
        <People {...{ model, selection, info, rows }} selected={empty ? undefined : (choice as string[] | undefined)?.[0]} choose={(id) => choose([id])} />
      ) : listed ? (
        options.map((option) => (
          <Action
            key={option.id}
            label={[optionName(option, t), option.without > 0 && t("bulk.notOffered", { count: option.without })].filter(Boolean).join(" · ")}
            selected={!empty && choice === option.value}
            press={() => choose(option.value)}
          />
        ))
      ) : prop.type === "checkbox" ? (
        [true, false].map((value) => (
          <Action key={String(value)} label={t(value ? "arrange.checked" : "arrange.unchecked")} selected={choice === value} press={() => choose(value)} />
        ))
      ) : prop.type === "date" ? (
        <DateFields
          draft={date}
          setDraft={(next) => {
            setEmpty(false);
            setDate(next);
          }}
          onBlur={() => undefined}
          submit={submit}
        />
      ) : (
        <EditorInput
          label={prop.name}
          value={text}
          onChange={(next) => {
            setEmpty(false);
            setText(next);
          }}
          submit={submit}
        />
      )}
      {invalid && <Note alert>{t(["number", "currency", "percent"].includes(prop.type) ? "cell.invalidNumber" : "mobileDatabase.invalidValue")}</Note>}
      {prop.type !== "checkbox" && <SwitchRow label={t("bulk.empty")} value={empty} change={setEmpty} last />}
      {without > 0 && <Note>{t("bulk.notOfferedNote", { count: without })}</Note>}
      {count > BULK_AUTOMATIONS_TOLD && <Note>{t("bulk.automationsMaybe", { count })}</Note>}
    </Sheet>
  );
}

/** Everybody, or where only those who can open a row can be put into it, those who can open any of these. */
function People({
  model,
  selection,
  info,
  rows,
  selected,
  choose,
}: Pick<Props, "model" | "selection" | "info" | "rows"> & { selected?: string; choose: (id: string) => void }) {
  const { t } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const online = useContext(AdvancedCellContext)?.online ?? false;
  const { directory, loading } = usePersonDirectory();
  const [query, setQuery] = useState("");
  const [readers, setReaders] = useState<ReadonlySet<string>>();
  const rights = rightsBeside(info.schema);
  const project = rights?.accessPropertyId;
  // Who can open a row goes by its project: one of each is asked about.
  const asked = rights?.limits?.readers
    ? [...new Map(rows.map((row) => [JSON.stringify(project ? (row.values[project] ?? null) : null), row.id])).values()].join()
    : "";
  useEffect(() => {
    const ids = asked.split(",").filter(Boolean);
    if (!online || !ids.length || ids.length > PROJECTS_ASKED) return;
    const abort = new AbortController();
    void Promise.all(ids.map((id) => model.people.ofRow(selection, id, abort.signal))).then(
      (found) => !abort.signal.aborted && found.every(Boolean) && setReaders(new Set(found.flatMap((users) => users!.map(({ id }) => id)))),
      () => undefined,
    );
    return () => abort.abort();
  }, [model, selection, online, asked]);
  const offered = directory && readers ? { users: directory.users.filter(({ id }) => readers.has(id)) } : directory;
  const choices = personChoices(offered, account, {}, [], query);
  return (
    <>
      <EditorInput label={t("mobileDatabase.searchPeople")} value={query} onChange={setQuery} submit={() => undefined} />
      {choices.map(({ id, name }) => (
        <Action key={id} label={name} selected={id === selected} press={() => choose(id)} />
      ))}
      {loading ? (
        <EditorText tone="secondary">{t("common.loading")}</EditorText>
      ) : directory === undefined ? (
        <EditorText tone="secondary">{t("mobileDatabase.peopleLimited")}</EditorText>
      ) : directory === null ? (
        <EditorText tone="secondary">{t("mobileDatabase.peopleOffline")}</EditorText>
      ) : (
        !choices.length && !!query.trim() && <EditorText tone="secondary">{t("search.noResults")}</EditorText>
      )}
    </>
  );
}
