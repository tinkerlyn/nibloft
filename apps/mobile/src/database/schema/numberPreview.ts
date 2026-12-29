import {
  canHoldOne,
  holdsOne,
  NEXT_NUMBER_MAX,
  projectKeySchema,
  spokenKey,
  type DatabaseProperty,
  type KeyProblem,
  type MessageKey,
  type NumberBy,
  type NumberingPreview,
  type SetPropertyMeaning,
} from "../../reuse/database";

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** What is chosen in the settings, before it is saved. */
export type NumberPerChoice = {
  relationId: string;
  keyId: string;
  /** Absent: not typed in, so the prefix the column has is offered. */
  prefix?: string;
  /** The next numbers as typed, by project; "" for rows without one. */
  next: Readonly<Record<string, string>>;
  keepFirst: boolean;
};

export const storedChoice = ({ config: { numberBy } }: DatabaseProperty): NumberPerChoice => ({
  relationId: numberBy?.relationPropertyId ?? "",
  keyId: numberBy?.keyPropertyId ?? "",
  prefix: numberBy?.prefix,
  next: {},
  keepFirst: false,
});

export type NumberPerLine = {
  id: string;
  title: string;
  key: string;
  items: number;
  given: number;
  next?: number;
  problem?: KeyProblem;
  trashed?: boolean;
};

/** The relations an ID column can count by: one entry each, to another database. */
export const numberRelations = (properties: readonly DatabaseProperty[], databaseId: string) =>
  properties.filter((property) => property.type === "relation" && canHoldOne(property) && !!property.config.databaseId && property.config.databaseId !== databaseId);

const isKeyColumn = ({ config }: DatabaseProperty) => !!config.meaning?.includes("number.key");
export const sameNumbering = (a: NumberBy | undefined, b: NumberBy | undefined, prefix = true) =>
  !!a && !!b && a.relationPropertyId === b.relationPropertyId && a.keyPropertyId === b.keyPropertyId && (!prefix || a.prefix === b.prefix);

/**
 * The settings of "Number per" as the web's dialogue has them: what can be chosen, what it gives, and what stands in the way.
 * `targets`: the columns of the related database, undefined until this iPad has them. `answer`: the last preview, and what
 * it was asked for.
 */
export function numberPer({
  property,
  properties,
  databaseId,
  targets,
  choice,
  answer,
  t,
}: {
  property: DatabaseProperty;
  properties: readonly DatabaseProperty[];
  databaseId: string;
  targets: (relation: DatabaseProperty) => readonly DatabaseProperty[] | undefined;
  choice: NumberPerChoice;
  answer?: { asked: NumberBy; preview: NumberingPreview };
  t: Translate;
}) {
  const stored = property.config.numberBy;
  const relations = numberRelations(properties, databaseId);
  const relation = relations.find(({ id }) => id === choice.relationId);
  const columns = relation && targets(relation);
  const texts = columns?.filter(({ type }) => type === "text");
  // The only text column, or the one that has the keys already, needs no choice.
  const keyColumn = texts && (texts.find(({ id }) => id === choice.keyId) ?? texts.find(isKeyColumn) ?? (texts.length === 1 ? texts[0] : undefined));
  const columnsChosen = relation && keyColumn ? { relationPropertyId: relation.id, keyPropertyId: keyColumn.id } : undefined;
  const known = sameNumbering(answer?.asked, columnsChosen, false) ? answer!.preview : undefined;
  // Rows without a project then keep the texts they have. Not where a project has that key: its rows would mean them.
  const own = !stored && property.config.prefix ? projectKeySchema.safeParse(property.config.prefix).data : undefined;
  const prefix = choice.prefix ?? (known && known.replacing === undefined ? own : undefined) ?? "";
  const fallback = prefix.trim() ? projectKeySchema.safeParse(prefix).data : undefined;
  const badPrefix = !!prefix.trim() && !fallback;
  const numberBy: NumberBy | undefined = columnsChosen && { ...columnsChosen, ...(fallback && { prefix: fallback }) };
  const current = !!known && sameNumbering(answer!.asked, numberBy);

  const lines: NumberPerLine[] = [
    ...(known?.projects ?? []),
    ...(known?.trashed ?? []).map((row) => ({ ...row, items: 0, given: 0, trashed: true })),
    ...(fallback && known?.without ? [{ id: "", title: t("numberPer.without", { name: relation!.name }), key: fallback, ...known.without }] : []),
  ];
  const numbers = lines.flatMap(({ id, key, next }) => {
    const text = choice.next[id];
    return next !== undefined && text?.trim() && Number(text) !== next ? [{ id, key, least: next, number: Number(text) }] : [];
  });
  const low = numbers.find(({ number, least }) => !Number.isInteger(number) || number < least || number > NEXT_NUMBER_MAX);
  const several = known?.several ?? 0;
  const blocked = lines.some(({ problem }) => problem) || !!low || badPrefix || (several > 0 && !choice.keepFirst);

  // What is stored, whatever is chosen here.
  const counting = relations.find(({ id }) => id === stored?.relationPropertyId);
  const storedColumns = counting && targets(counting);
  const paused =
    !!stored &&
    (!counting || !holdsOne(counting) || (!!storedColumns && !storedColumns.some((column) => column.type === "text" && column.id === stored.keyPropertyId && isKeyColumn(column))));

  // Said before the texts change that people know.
  const former = !stored && known ? property.config.prefix : undefined;
  const warnings = [
    former && !fallback && known!.without.items ? t("numberPer.bare", { name: relation!.name, prefix: former }) : undefined,
    former && known!.replacing !== undefined
      ? t("numberPer.replacing", { name: known!.replacing || t("common.untitled"), prefix: former.toUpperCase() })
      : undefined,
  ].filter((text) => text !== undefined);

  const change: SetPropertyMeaning | undefined = numberBy
    ? current && !blocked
      ? {
          numberBy,
          ...(choice.keepFirst && several > 0 && { keep: "first" }),
          ...(numbers.length && { next: Object.fromEntries(numbers.map(({ id, number }) => [id, number])) }),
        }
      : undefined
    : !relation && stored
      ? { numberBy: null }
      : undefined;

  return {
    relations,
    relation,
    texts,
    keyColumn,
    prefix,
    badPrefix,
    numberBy,
    current,
    lines,
    more: known ? known.total - known.projects.length : 0,
    several,
    low,
    paused,
    warnings,
    /** What saving sends; absent while there is nothing to save, or something stands in the way. */
    change,
  };
}

/** What a project gives, or why its key can't be used. `spoken`: for VoiceOver, which reads WEB-1 as "web minus one". */
export function lineDetail({ items, given, key, next, problem }: NumberPerLine, typed: string | undefined, t: Translate): { text: string; spoken: string } {
  if (problem) {
    const text = problem === "format" ? t("error.projectKeyFormat") : problem === "taken" ? t("error.projectKeyTaken", { key }) : t("numberPer.missing");
    return { text, spoken: text };
  }
  if (!key) return { text: t("numberPer.noKey"), spoken: t("numberPer.noKey") };
  const start = Number(typed) || next;
  const say = (shown: (key: string) => string) =>
    [
      t("numberPer.rows", { count: items }),
      given > 0 &&
        start &&
        (given > 1 ? t("numberPer.gives", { first: shown(`${key}-${start}`), last: shown(`${key}-${start + given - 1}`) }) : shown(`${key}-${start}`)),
    ]
      .filter(Boolean)
      .join(" · ");
  return { text: say((shown) => shown), spoken: say(spokenKey) };
}
