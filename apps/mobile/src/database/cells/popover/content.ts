import type { DateDraftPayload, PopoverConfiguration, PopoverListItem } from "../../../../modules/popover";
import { optionChip } from "../../../design/tokens";
import { conditionOfNewOption, STATUS_GROUPS, statusGroupOf, type DatabaseProperty, type MessageKey } from "../../../reuse/database";
import { normalizeChoice } from "../../model/relationChoices";
import { notOffered, offerNames, optionActions, optionsToChoose, type OfferRow } from "../../offers";
import { optionName } from "../../schema/options";
import type { DateDraft } from "../advanced/date";

type T = (key: MessageKey, values?: Record<string, string | number>) => string;
type Scheme = "light" | "dark";
type ListContent = Extract<PopoverConfiguration, { kind: "list" }>["list"];

/** Cells edited in an anchored native popover. Text-like cells edit inline; files keep their sheet. */
export const popoverCells: ReadonlySet<string> = new Set(["date", "select", "status", "multi_select", "person", "relation"]);

/** Show a search field once a list is longer than this, as in components.md. */
export const searchThreshold = 7;

/** `#rrggbb` or `rgba(r, g, b, a)` to `#rrggbb[aa]`, which the native side reads. */
export function nativeColor(color: string): string {
  if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(color)) return color;
  const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(color);
  if (!match) return color;
  const hex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  const alpha = match[4] === undefined ? "" : hex(Number(match[4]) * 255);
  return "#" + hex(Number(match[1])) + hex(Number(match[2])) + hex(Number(match[3])) + alpha;
}

/**
 * Select, status and multi-select options as coloured chips. Status options are grouped by category, as on the web.
 * `row`, in a column whose options are for some rows only: those offered there, and what it has already with a mark. What a
 * typed name stands for depends on the row then, so the list is made for `query` here and not by the popover.
 */
export function optionContent(
  prop: DatabaseProperty,
  selected: readonly string[],
  scheme: Scheme,
  t: T,
  canCreate: boolean,
  row?: OfferRow,
  query = "",
): ListContent {
  const all = optionsToChoose(prop, selected, row);
  const needle = normalizeChoice(query.trim());
  const options = row && needle ? all.filter((option) => normalizeChoice(optionName(option, t)).includes(needle)) : all;
  const item = (option: (typeof options)[number]): PopoverListItem => {
    const chip = optionChip[option.color ?? "gray"] ?? optionChip.gray;
    const hint = notOffered(option, row, t);
    return {
      id: option.id,
      title: optionName(option, t),
      selected: selected.includes(option.id),
      fill: nativeColor(chip.fill[scheme]),
      label: nativeColor(chip.label[scheme]),
      ...(hint && { hint }),
    };
  };
  const sections =
    prop.type === "status"
      ? STATUS_GROUPS.map((group) => ({
          title: t(`status.group.${group}`),
          items: options.filter((option) => statusGroupOf(option) === group).map(item),
        })).filter((section) => section.items.length)
      : [{ items: options.map(item) }];
  const multiple = prop.type === "multi_select";
  const content = {
    multiple,
    searchable: canCreate || all.length > searchThreshold,
    searchPrompt: t(canCreate ? (multiple ? "option.searchMany" : "option.searchOne") : "search.button"),
    filtersLocally: !row,
    sections,
  };
  if (row) {
    const { actions } = canCreate ? optionActions(prop, selected, row, query, t) : { actions: [] };
    const mine = conditionOfNewOption(prop, row.properties, row.values);
    const none = mine ? t("option.noneOfferedFor", { name: offerNames(mine, row.properties, row, t) }) : t("option.noneOffered");
    return {
      ...content,
      ...(actions.length && { actions: actions.map(({ id, title }) => ({ id, title })) }),
      ...(!all.length && !needle && { message: none }),
    };
  }
  return {
    ...content,
    ...(canCreate && { create: t("option.create", { name: "%@" }) }),
    ...(!options.length && { message: t(canCreate ? "option.none" : "cell.empty") }),
  };
}

export function dateContent(draft: DateDraft, language: string, mondayFirst: boolean, t: T) {
  const payload: DateDraftPayload = {
    start: draft.start,
    startTime: draft.startTime,
    end: draft.end,
    endTime: draft.endTime,
    hasEnd: draft.hasEnd,
    withTime: draft.withTime,
  };
  return {
    draft: payload,
    language,
    mondayFirst,
    labels: {
      date: t("cell.date"),
      start: t("cell.start"),
      end: t("cell.end"),
      endDate: t("cell.endDate"),
      includeTime: t("cell.includeTime"),
      time: t("date.time"),
      startTime: t("cell.startTime"),
      endTime: t("cell.endTime"),
      clear: t("cell.clearDate"),
      today: t("calendar.today"),
    },
  };
}

export function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]!, words.at(-1)!] : words;
  return letters.map((word) => [...word][0]!.toLocaleUpperCase()).join("") || "?";
}
