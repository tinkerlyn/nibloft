import { useState } from "react";
import { Link } from "react-router-dom";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { t, type DatabaseProperty } from "@nibloft/shared";
import { canHoldOne, holdsOne, NEXT_NUMBER_MAX, type KeyProblem, type NumberingPreview, type SetPropertyMeaning } from "@nibloft/shared/property-meanings";
import { projectKeySchema } from "@nibloft/shared/row-keys";
import { Button, CancelButton, Modal, useModalClose } from "../components/ui";
import { api } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { useDatabase } from "./hooks";

const box = "rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900";
const field = `w-full ${box}`;
const label = "mb-0.5 block text-xs text-neutral-500";

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const problemText = (problem: KeyProblem, key: string) =>
  problem === "format" ? t("error.projectKeyFormat") : problem === "taken" ? t("error.projectKeyTaken", { key }) : t("numberPer.missing");

interface Props {
  prop: DatabaseProperty;
  properties: DatabaseProperty[];
  databaseId: string;
  onSetMeaning: (change: SetPropertyMeaning) => Promise<unknown>;
  onClose: () => void;
}

/** "Number per" of an ID column: each project counts for itself and gives its key. It shows what the setting gives before it is saved. */
export default function NumberPer(props: Props) {
  return (
    <Modal title={t("numberPer.title")} onClose={props.onClose} wide>
      <Settings {...props} />
    </Modal>
  );
}

function Settings({ prop, properties, databaseId, onSetMeaning, onClose }: Props) {
  const close = useModalClose(onClose);
  const stored = prop.config.numberBy;
  const relations = properties.filter((p) => p.type === "relation" && canHoldOne(p) && p.config.databaseId && p.config.databaseId !== databaseId);
  const [relationId, setRelationId] = useState(stored?.relationPropertyId ?? "");
  const [keyId, setKeyId] = useState(stored?.keyPropertyId ?? "");
  const [typed, setPrefix] = useState(stored?.prefix);
  const [next, setNext] = useState<Record<string, string>>({});
  const [keepFirst, setKeepFirst] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const relation = relations.find((p) => p.id === relationId);
  const projects = useDatabase(relation?.config.databaseId ?? "");
  const texts = projects.data?.properties.filter((p) => p.type === "text") ?? [];
  // The only text column, or the one that has the keys already, needs no choice.
  const keyColumn =
    texts.find((p) => p.id === keyId) ?? texts.find((p) => p.config.meaning?.includes("number.key")) ?? (texts.length === 1 ? texts[0] : undefined);
  // Rows without a project then keep the texts they have. Not where a project has that key: its rows would mean them.
  const own = !stored && prop.config.prefix ? projectKeySchema.safeParse(prop.config.prefix).data : undefined;
  const free = keyColumn && projects.data?.rows.every((row) => projectKeySchema.safeParse(row.values[keyColumn.id]).data !== own);
  const prefix = typed ?? (free ? own : undefined) ?? "";
  const fallback = prefix.trim() ? projectKeySchema.safeParse(prefix).data : undefined;
  const numberBy = relation && keyColumn ? { relationPropertyId: relation.id, keyPropertyId: keyColumn.id, ...(fallback && { prefix: fallback }) } : undefined;
  const preview = useQuery({
    // Not under "database": everything there is taken for a database.
    queryKey: ["numbering", databaseId, prop.id, numberBy],
    queryFn: () => api<NumberingPreview>(`/databases/${databaseId}/properties/${prop.id}/numbering?${new URLSearchParams(numberBy)}`),
    enabled: !!numberBy,
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
  });
  const shown = numberBy ? preview.data : undefined;
  const lines = [
    ...(shown?.projects ?? []),
    ...(shown?.trashed ?? []).map((row) => ({ ...row, items: 0, given: 0, next: undefined, trashed: true })),
    ...(fallback && shown?.without
      ? [{ id: "", title: t("numberPer.without", { name: relation!.name }), key: fallback, problem: undefined, ...shown.without }]
      : []),
  ];
  const numbers = Object.entries(next).flatMap(([id, text]) => {
    const line = lines.find((l) => l.id === id);
    return line?.next !== undefined && text.trim() && Number(text) !== line.next ? [[id, Number(text), line.next] as const] : [];
  });
  const low = numbers.find(([, number, least]) => !Number.isInteger(number) || number < least || number > NEXT_NUMBER_MAX);
  const blocked = lines.some((line) => line.problem) || !!low || (!!prefix.trim() && !fallback) || (!!shown?.several && !keepFirst);
  // What is stored, whatever is chosen here.
  const counting = relations.find((p) => p.id === stored?.relationPropertyId);
  const paused =
    !!stored &&
    (!counting ||
      !holdsOne(counting) ||
      (relation === counting && projects.data && !texts.some((p) => p.id === stored.keyPropertyId && p.config.meaning?.includes("number.key"))));
  // Said before the texts change that people know.
  const former = !stored && shown ? prop.config.prefix : undefined;

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await onSetMeaning(
        numberBy
          ? {
              numberBy,
              ...(keepFirst && { keep: "first" as const }),
              ...(numbers.length && { next: Object.fromEntries(numbers.map(([id, number]) => [id, number])) }),
            }
          : { numberBy: null },
      );
      close();
    } catch (err) {
      setError(messageOf(err));
      void preview.refetch();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {paused && <p className="rounded bg-amber-50 p-2 text-amber-900 dark:bg-amber-950 dark:text-amber-200">{t("numberPer.paused")}</p>}
      <label className="block">
        <span className={label}>{t("numberPer.title")}</span>
        <select
          className={field}
          value={relation?.id ?? ""}
          onChange={(e) => {
            setRelationId(e.target.value);
            setKeyId("");
            setNext({});
          }}
        >
          <option value="">{t("numberPer.all")}</option>
          {relations.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <span className="mt-0.5 block text-xs text-neutral-500">
          {relation ? t("numberPer.help") : stored ? t("numberPer.off") : !relations.length ? t("numberPer.noRelation") : t("property.prefixHelp")}
        </span>
      </label>
      {relation && projects.data && !texts.length && <p role="alert">{t("numberPer.noText", { name: pageTitle(projects.data.title) })}</p>}
      {relation && projects.isError && <p role="alert">{t("relation.unavailable")}</p>}
      {relation && texts.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className={label}>{t("numberPer.key")}</span>
            <select className={field} value={keyColumn?.id ?? ""} onChange={(e) => (setKeyId(e.target.value), setNext({}))}>
              {!keyColumn && <option value="">{t("common.choose")}</option>}
              {texts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={label}>{t("numberPer.prefix", { name: relation.name })}</span>
            <input
              className={`${field} uppercase`}
              value={prefix}
              maxLength={10}
              aria-invalid={!!prefix.trim() && !fallback}
              onChange={(e) => setPrefix(e.target.value)}
            />
            <span className="mt-0.5 block text-xs text-neutral-500">
              {prefix.trim() && !fallback ? t("error.projectKeyFormat") : t("numberPer.prefixHelp")}
            </span>
          </label>
        </div>
      )}
      {numberBy && preview.isError && <p role="alert">{messageOf(preview.error)}</p>}
      {lines.length > 0 && (
        <ul
          className="max-h-[40dvh] divide-y divide-neutral-200 overflow-y-auto border-y border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800"
          aria-label={t("numberPer.next")}
        >
          {lines.map((line) => {
            const start = Number(next[line.id]) || line.next;
            return (
              <li key={line.id} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate">
                    {line.id && !("trashed" in line) ? (
                      <Link to={`/page/${line.id}`} className="underline-offset-2 hover:underline">
                        {pageTitle(line.title)}
                      </Link>
                    ) : line.id ? (
                      `${pageTitle(line.title)} (${t("trash.title")})`
                    ) : (
                      line.title
                    )}
                  </p>
                  <p className={`text-xs ${line.problem ? "text-red-600 dark:text-red-400" : "text-neutral-500"}`}>
                    {line.problem
                      ? problemText(line.problem, line.key)
                      : !line.key
                        ? t("numberPer.noKey")
                        : [
                            t("numberPer.rows", { count: line.items }),
                            line.given > 0 &&
                              start &&
                              (line.given > 1
                                ? t("numberPer.gives", { first: `${line.key}-${start}`, last: `${line.key}-${start + line.given - 1}` })
                                : `${line.key}-${start}`),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                  </p>
                </div>
                {line.next !== undefined && (
                  <label className="flex shrink-0 items-center gap-1.5 text-xs text-neutral-500">
                    <span className="whitespace-nowrap max-sm:sr-only">{t("numberPer.next")}</span>
                    <span className="font-medium">{line.key}-</span>
                    <input
                      type="number"
                      inputMode="numeric"
                      aria-label={`${t("numberPer.next")}: ${line.key}`}
                      className={`${box} w-20 tabular-nums`}
                      min={line.next}
                      max={NEXT_NUMBER_MAX}
                      value={next[line.id] ?? line.next}
                      onChange={(e) => setNext({ ...next, [line.id]: e.target.value })}
                    />
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {shown && shown.total > shown.projects.length && (
        <p className="text-xs text-neutral-500">{t("property.oneEntryMore", { count: shown.total - shown.projects.length })}</p>
      )}
      {former && !fallback && !!shown?.without.items && <p>{t("numberPer.bare", { name: relation!.name, prefix: former })}</p>}
      {former && shown?.replacing !== undefined && <p>{t("numberPer.replacing", { name: pageTitle(shown.replacing), prefix: former.toUpperCase() })}</p>}
      {!!shown?.several && (
        <div role="alert">
          <p>{t("error.severalEntries", { name: relation!.name, count: shown.several })}</p>
          <label className="mt-1 flex items-center gap-2">
            <input type="checkbox" checked={keepFirst} onChange={(e) => setKeepFirst(e.target.checked)} />
            {t("property.oneEntryKeepFirst")}
          </label>
        </div>
      )}
      {low && <p role="alert">{t("error.nextNumberLow", { key: lines.find((l) => l.id === low[0])!.key, next: low[2] })}</p>}
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2 pt-1">
        <CancelButton onClose={onClose} />
        <Button type="submit" disabled={busy || (numberBy ? blocked || !shown || preview.isPlaceholderData : !!relation || !stored)}>
          {t("common.save")}
        </Button>
      </div>
    </form>
  );
}
