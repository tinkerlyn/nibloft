import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { AccessibilityInfo, Alert, StyleSheet } from "react-native";
import { NativePopoverAnchor, type PopoverConfiguration, type PopoverEvent, type PopoverListItem } from "../../../../modules/popover";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { intlLocale, type CellValue, type DatabaseProperty, type DateValue, type LinkChange } from "../../../reuse/database";
import { nativePageId } from "../../../sync/native";
import type { RelatedRowDraft } from "../../model";
import { choiceNames, normalizeChoice, relationWindowSize } from "../../model/relationChoices";
import { failureText } from "../../refusals";
import { refusalText } from "../../links/kinds";
import { AdvancedCellContext } from "../advanced/context";
import { dateDraft, dateValue } from "../advanced/date";
import { personChoices, personName, usePersonDirectory } from "../advanced/people";
import { linkChange, linkChoice, linkLimit } from "../advanced/registry";
import { useRelationChoices } from "../advanced/RelationFields";
import type { CellFormat } from "../core/value";
import { DraftRefusal } from "../core/useCellDraftEditor";
import { offersIn, optionActions, type NewOption, type OfferRow } from "../../offers";
import { dateContent, initials, optionContent, searchThreshold } from "./content";

export type PopoverEditorHandle = { submit: () => Promise<boolean>; cancel: () => void };

/** Adds an option of this name, or offers one that is there for other rows in this one too. */
export type CreateOption = (name: string, option?: NewOption) => Promise<string | undefined>;

type Props = {
  prop: DatabaseProperty;
  value: CellValue;
  format: CellFormat;
  rowId?: string;
  rowTitle?: string;
  editorRef?: Ref<PopoverEditorHandle>;
  commit: (value: CellValue, relatedRows?: readonly RelatedRowDraft[], live?: undefined, links?: LinkChange) => Promise<void>;
  cancel: () => void;
  retainDraft?: () => () => void;
  /** Adds a select option and returns its id. Absent where the schema can't change (as on the web). */
  createOption?: CreateOption;
  /** The cells of the row and the columns, by which options are offered. */
  offers?: Pick<OfferRow, "properties" | "values">;
  /** The cell as displayed, kept under the popover so its arrow points at it. */
  children?: ReactNode;
};

const same = (a: CellValue, b: CellValue) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const ids = (value: CellValue) =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : typeof value === "string" ? [value] : [];

/**
 * Date, select, status, multi-select, person and relation cells. Like the web, every change is written
 * at once and closing the popover is the only way to finish; there is no Save or Cancel.
 */
export function PopoverCellEditor({ prop, value, format, rowId, rowTitle, editorRef, commit, cancel, retainDraft, createOption, offers, children }: Props) {
  const { scheme, t, locale } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const context = useContext(AdvancedCellContext);
  const people = usePersonDirectory(prop.type === "person", rowId);
  // The value the popover shows: the last write, until the replica delivers a newer one.
  const [current, setCurrent] = useState(value);
  const written = useRef<CellValue | undefined>(undefined);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [initialDraft] = useState(() => dateDraft(prop.type === "date" ? (value as DateValue | null) : null, prop.config.includeTime));
  const label = t("mobileDatabase.editing", { property: prop.name });

  useEffect(() => {
    if (written.current === undefined || same(value, written.current)) {
      written.current = undefined;
      setCurrent(value);
    }
  }, [value]);
  useLayoutEffect(() => retainDraft?.(), [retainDraft]);
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(rowTitle ? label + ", " + rowTitle : label);
  }, [label, rowTitle]);

  function write(next: CellValue, relatedRows?: readonly RelatedRowDraft[]) {
    const links = linkChange(prop, current, next);
    written.current = next;
    setCurrent(next);
    // Keep writes in order: quick taps in a multi-select must not overtake each other.
    queue.current = queue.current
      .then(() => commit(next, relatedRows, undefined, links))
      .then(
        () => AccessibilityInfo.announceForAccessibility(t("common.saved")),
        (error: unknown) => {
          written.current = undefined;
          Alert.alert(error instanceof DraftRefusal ? t(error.label) : refusalText(error, t));
        },
      );
    return queue.current;
  }

  useImperativeHandle(editorRef, () => ({
    async submit() {
      await queue.current;
      return true;
    },
    cancel,
  }));

  const selected = ids(current);
  const relation = prop.type === "relation";
  // With what this cell holds now: a column's options can depend on it too, but never on themselves.
  const offered = offers && offersIn(prop, offers.properties, offers.values, format);
  const limit = linkLimit(prop);
  const full = limit > 1 && selected.length >= limit;
  const untitled = t("common.untitled");
  const relationQuery = useMemo(() => ({ text: query, offset, untitled }), [query, offset, untitled]);
  const selectedQuery = useMemo(() => ({ ids: selected }), [selected.join("\n")]);
  const choices = useRelationChoices(relation ? prop.id : undefined, relationQuery);
  const existing = useRelationChoices(relation ? prop.id : undefined, selectedQuery);

  function listContent(): Extract<PopoverConfiguration, { kind: "list" }>["list"] {
    if (prop.type === "person") {
      const { directory, loading } = people;
      const name = (id: string) => personName(id, account, format.people, directory) || t("cell.unknownUser");
      const choices = personChoices(directory, account, format.people, selected, query);
      const chosen: PopoverListItem[] = selected
        .filter((id) => normalizeChoice(name(id)).includes(normalizeChoice(query.trim())))
        .map((id) => ({ id, title: name(id), selected: true, initials: initials(name(id)) }));
      const others: PopoverListItem[] = choices.map((choice) => ({
        id: choice.id,
        title: choice.name,
        selected: false,
        initials: initials(choice.name),
        disabled: full,
        ...(full && { hint: t("mobileDatabase.choiceLimit") }),
      }));
      return {
        multiple: limit > 1,
        searchable: selected.length + (directory ? directory.users.length : 1) > searchThreshold,
        searchPrompt: t("mobileDatabase.searchPeople"),
        filtersLocally: false,
        sections: directory ? [{ items: chosen }, { items: others }] : [{ items: [...chosen, ...others] }],
        ...(loading
          ? { message: t("common.loading") }
          : directory === undefined
            ? { footer: t("mobileDatabase.peopleLimited") }
            : directory === null
              ? { message: t("mobileDatabase.peopleOffline") }
              : !others.length && query.trim()
                ? { message: t("search.noResults") }
                : {}),
      };
    }
    if (relation) {
      const title = query.trim();
      const linked: PopoverListItem[] = (existing?.rows ?? []).map((row) => ({
        id: row.id,
        ...choiceNames(row, untitled),
        selected: selected.includes(row.id),
        symbol: "doc.text",
        disabled: existing?.kept && selected.includes(row.id),
      }));
      const others: PopoverListItem[] = (choices?.rows ?? [])
        .filter((row) => !selected.includes(row.id))
        .map((row) => ({
          id: row.id,
          ...choiceNames(row, untitled),
          selected: false,
          symbol: "doc.text",
          disabled: full || !!row.barred,
          hint: full ? t("mobileDatabase.choiceLimit") : row.barred && t(row.barred, { name: prop.name }),
        }));
      const canCreate =
        !!choices?.canCreate &&
        !!title &&
        title.length <= 500 &&
        !full &&
        !choices.rows.some((row) => normalizeChoice(row.title.trim()) === normalizeChoice(title));
      return {
        multiple: limit > 1,
        searchable: true,
        searchPrompt: choices?.title ? t("cell.searchIn", { title: choices.title || untitled }) : t("mobileDatabase.searchRelated"),
        filtersLocally: false,
        sections: [{ items: linked.filter((item) => item.selected) }, { items: others }],
        ...(canCreate && { create: t("option.create", { name: "%@" }) }),
        message:
          choices === undefined
            ? t("common.loading")
            : choices === null
              ? t("cell.relatedUnavailable")
              : !choices.rows.length && !linked.length
                ? t("cell.noRows")
                : undefined,
        ...(offset > 0 && { previous: t("mobileDatabase.previousChoices") }),
        ...(choices?.more && { more: t("mobileDatabase.moreChoices") }),
      };
    }
    return optionContent(prop, selected, scheme, t, !!createOption, offered, query);
  }

  const configuration: PopoverConfiguration =
    prop.type === "date"
      ? {
          kind: "date",
          scheme,
          title: label,
          done: t("common.close"),
          date: dateContent(initialDraft, intlLocale(locale, null), context?.weekStartsOn === 1, t),
        }
      : { kind: "list", scheme, title: label, done: t("common.close"), list: listContent() };

  const take = (id: string) => write(prop.type === "multi_select" ? [...new Set([...selected, id])] : id);
  async function add(name: string, option?: NewOption) {
    if (!createOption) return;
    try {
      const id = await createOption(name, option);
      if (id) await take(id);
    } catch (error) {
      Alert.alert(failureText(error, t));
    }
  }

  async function onEvent(event: PopoverEvent) {
    switch (event.type) {
      case "date": {
        const next = dateValue({ ...initialDraft, ...event });
        if (!same(next, current)) await write(next);
        return;
      }
      case "select": {
        if (prop.type === "select" || prop.type === "status") {
          await write(event.selected ? event.id : null);
          return;
        }
        const has = selected.includes(event.id);
        if (has === event.selected) return;
        if (prop.type === "multi_select") {
          const next = event.selected ? [...selected, event.id] : selected.filter((id) => id !== event.id);
          await write(next.length ? next : null);
          return;
        }
        const next = linkChoice(current, event.id, limit);
        if (next !== undefined) await write(next);
        return;
      }
      case "create": {
        if (relation) {
          const id = nativePageId();
          const next = linkChoice(current, id, limit);
          if (next !== undefined) await write(next, [{ id, title: event.text }]);
          setQuery("");
          setOffset(0);
          return;
        }
        await add(event.text);
        return;
      }
      case "action": {
        if (!offered) return;
        // The text can be ahead of the list that was shown for it.
        const { exact, actions } = optionActions(prop, selected, offered, event.text, t);
        setQuery("");
        if (exact) await take(exact.id);
        else await add(event.text, (actions.find(({ id }) => id === event.id) ?? actions[0])?.option);
        return;
      }
      case "query":
        setQuery(event.text);
        setOffset(0);
        return;
      case "more":
        setOffset(offset + relationWindowSize);
        return;
      case "previous":
        setOffset(Math.max(0, offset - relationWindowSize));
        return;
    }
  }

  return (
    <NativePopoverAnchor
      style={styles.anchor}
      open
      configuration={JSON.stringify(configuration)}
      onPopoverEvent={({ nativeEvent }) => void onEvent(nativeEvent)}
      onDismiss={cancel}
    >
      {children}
    </NativePopoverAnchor>
  );
}

const styles = StyleSheet.create({ anchor: { flex: 1, alignSelf: "stretch", flexDirection: "row" } });
