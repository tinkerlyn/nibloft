import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { MAX_LINKED_ROWS, t } from "@nibloft/shared";
import { LINK_COLUMN_NAMES } from "@nibloft/shared/link-kinds";
import { STATUS_CATEGORIES, type ColumnMeaning, type StatusCategory } from "@nibloft/shared/property-meanings";
import { projectKeySchema } from "@nibloft/shared/row-keys";
import type { TrackerSetupInfo } from "@nibloft/shared/tracker-setup";
import {
  ADOPT_PARTS,
  adoptDraftInput,
  COMPARISON_CHANGED,
  FIRST_PROJECT,
  linkChoice,
  NEW_COLUMN,
  NO_COLUMN,
  type AdoptColumn,
  type AdoptComparison,
  type AdoptDatabase,
  type AdoptDraftInput,
  type AdoptPart,
  type AdoptProblem,
  type AdoptStatus,
  type ProjectAccess,
} from "@nibloft/shared/tracker-adopt";
import { Button, CancelButton, ErrorText, Field, Select, useModalClose } from "../components/ui";
import { ApiError } from "../lib/api";
import { pageTitle } from "../lib/tree";
import { useAdoptable, useComparison, useSetup } from "./api";
import { Check, HELP, Items, LABEL, Left, Stopped } from "./Setup";

/**
 * "Use existing databases": which databases, and then what would happen to them, before anything does. All of it is worked out by
 * the server from what is chosen so far (apps/server/src/adopt-comparison.ts); each change asks it again.
 */

const NOTICE = "rounded-md border border-amber-300 bg-amber-50 p-2 text-xs dark:border-amber-800 dark:bg-amber-950";
const ROW = "grid gap-x-3 gap-y-1 sm:grid-cols-[10rem_1fr] sm:items-center";
const CONTROL = "w-full min-w-0 touch:min-h-11";

const meaningText = (meaning: ColumnMeaning): string =>
  meaning === "number.key"
    ? t("trackerSetup.key")
    : meaning === "task.status"
      ? t("taskList.status")
      : meaning === "task.assignee"
        ? t("taskList.assignee")
        : meaning === "task.due"
          ? t("taskList.due")
          : t(meaning);

/** A value as it is once nobody has changed it for a moment: not every letter of a name is a question for the server. */
function useSettled<T>(value: T): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 300);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

export function Adopt({ workspaceId, ways, onClose }: { workspaceId: string; ways: ReactNode; onClose: () => void }) {
  const close = useModalClose(onClose);
  const navigate = useNavigate();
  const { data: list, error: listError } = useAdoptable(workspaceId);
  const [given, setGiven] = useState<AdoptDraftInput>();
  const { start } = useSetup(workspaceId);
  const suggested = list?.suggested;
  const [first] = useState(() => ({ items: "", projects: null, sprints: null, releases: null }));
  const draft: AdoptDraftInput = given ?? (suggested ? { databases: { ...first, ...suggested } } : { databases: first });
  const text = JSON.stringify(draft);
  const settled = useSettled(text);
  const isValid = adoptDraftInput.safeParse(draft).success;
  const asked = useComparison(workspaceId, settled, isValid && settled === text);
  // While the next one is on its way, the last one stays. Of other databases, it says nothing.
  const comparison =
    asked.data && JSON.stringify(asked.data.answers.databases) === JSON.stringify(adoptDraftInput.shape.databases.parse(draft.databases))
      ? asked.data
      : undefined;
  const isCurrent = !!comparison && settled === text && !asked.isFetching && !asked.isPlaceholderData;

  const change = (more: Partial<AdoptDraftInput>) => {
    start.reset();
    setGiven({ ...draft, ...more });
  };
  const choose = (part: AdoptPart, id: string) => {
    start.reset();
    // What was said of the columns of another database says nothing of this one.
    setGiven({ databases: { ...draft.databases, [part]: part === "items" ? id : id || null } });
  };

  const sent = useRef({ text: "", id: "" });
  const submit = () => {
    if (!comparison || !isCurrent || comparison.blocked) return;
    const answers = { ...comparison.answers, basis: comparison.basis };
    const body = JSON.stringify(answers);
    if (sent.current.text !== body) sent.current = { text: body, id: crypto.randomUUID() };
    start.mutate(
      { id: sent.current.id, kind: "adopt", answers },
      {
        onSuccess: done,
        // The databases are not as they were: the comparison as it is now is what there is to decide on.
        onError: (error) => void (error instanceof ApiError && [COMPARISON_CHANGED, "adopt_blocked"].includes(error.code) && asked.refetch()),
      },
    );
  };
  const open = (setup: TrackerSetupInfo) => {
    close();
    navigate(`/page/${setup.opens}`);
  };
  const [finished, setFinished] = useState<TrackerSetupInfo>();
  const done = (setup: TrackerSetupInfo) => {
    if (setup.state !== "finished") return;
    // What was left is said before they go on.
    if (setup.left) setFinished(setup);
    else open(setup);
  };

  if (finished) return <Left setup={finished} onOpen={() => open(finished)} />;
  if (start.data && start.data.state !== "finished") return <Stopped setup={start.data} workspaceId={workspaceId} onDone={done} onForgotten={close} />;
  const taken = new Set(ADOPT_PARTS.flatMap((part) => draft.databases[part] || []));
  return (
    <form
      className="space-y-4 text-sm"
      data-tracker-adopt
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {ways}
      <p className="text-neutral-600 dark:text-neutral-300">{t("adopt.intro")}</p>
      <ErrorText error={listError} />
      {list && !list.databases.some(({ refusal }) => !refusal) && <p>{t("adopt.tooFew")}</p>}
      {list &&
        ADOPT_PARTS.map((part) => (
          <label key={part} className={ROW}>
            <span>{t(`trackers.${part}`)}</span>
            <Select
              className={CONTROL}
              value={draft.databases[part] ?? ""}
              required={part === "items"}
              onChange={(e) => choose(part, e.target.value)}
              data-adopt-part={part}
            >
              <option value="">{t(part === "items" ? "common.choose" : part === "projects" ? "adopt.makeProjects" : "trackers.none")}</option>
              {list.databases
                .filter(({ id }) => id === draft.databases[part] || !taken.has(id))
                .map(({ id, title, refusal }) => (
                  <option key={id} value={id} disabled={!!refusal}>
                    {pageTitle(title)}
                    {refusal && ` (${t(`adopt.mark.${refusal}`)})`}
                  </option>
                ))}
            </Select>
          </label>
        ))}
      <div role="alert">{!asked.isFetching && settled === text && <ErrorText error={asked.error} />}</div>
      {comparison && !asked.error && <Comparison comparison={comparison} draft={draft} change={change} isCurrent={isCurrent} />}
      <div role="alert">
        <ErrorText error={start.error} />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span role="status" className="mr-auto text-xs text-neutral-500">
          {asked.isFetching ? t("adopt.working") : isCurrent && comparison.blocked ? t("adopt.blocked") : ""}
        </span>
        <CancelButton onClose={onClose} />
        <Button type="submit" disabled={start.isPending || !isCurrent || comparison.blocked || !isValid}>
          {t(start.isPending ? "trackerSetup.working" : "trackerSetup.start")}
        </Button>
      </div>
    </form>
  );
}

interface Shown {
  comparison: AdoptComparison;
  draft: AdoptDraftInput;
  change: (more: Partial<AdoptDraftInput>) => void;
}

function Comparison({ isCurrent, ...shown }: Shown & { isCurrent: boolean }) {
  const { comparison, draft, change } = shown;
  const { answers, databases, items, views, templates, sharing } = comparison;
  const project = { name: "", key: "", ...answers.project, ...draft.project };
  const firstProblem = answers.databases.projects ? undefined : comparison.numbers.projects.find(({ id }) => id === FIRST_PROJECT)?.problem;
  const chosenViews = draft.views ?? answers.views ?? [];
  const layouts = draft.layouts ?? answers.layouts ?? [];
  const toggle = <T,>(all: readonly T[], one: T, on: boolean) => (on ? [...all, one] : all.filter((other) => other !== one));
  const access = sharing.access;
  const isShared = !!access && draft.share === access.fingerprint;
  return (
    <div className="space-y-4" aria-busy={!isCurrent} data-comparison>
      {!answers.databases.projects && (
        <div className="grid grid-cols-[1fr_7rem] gap-x-3">
          <Field
            label={t("trackerSetup.project")}
            value={project.name}
            onChange={(e) => change({ project: { ...project, name: e.target.value } })}
            required
            maxLength={100}
          />
          <Field
            label={t("trackerSetup.key")}
            value={project.key}
            onChange={(e) => change({ project: { ...project, key: e.target.value.toUpperCase() } })}
            required
            maxLength={10}
            autoCapitalize="characters"
            autoComplete="off"
            aria-invalid={!projectKeySchema.safeParse(project.key).success || !!firstProblem}
          />
          {!projectKeySchema.safeParse(project.key).success ? (
            <span className="col-span-2 mt-1 text-xs text-red-600">{t("trackerSetup.keyWrong")}</span>
          ) : (
            firstProblem && <span className="col-span-2 mt-1 text-xs text-red-600">{t(`adopt.keyProblem.${firstProblem}`, { key: project.key })}</span>
          )}
        </div>
      )}
      {items.many && (
        <p role="status" className={NOTICE} data-many-items>
          {t("adopt.many", { count: items.open.toLocaleString(document.documentElement.lang || undefined) })}
        </p>
      )}
      {databases.map((database) => (
        <Database key={database.part} database={database} {...shown} />
      ))}
      <Numbers {...shown} />
      {items.withoutProject > 0 && (
        <Section title={t("adopt.withoutProject", { count: items.withoutProject })} part="without-project">
          <label className={ROW}>
            <span>{t("adopt.assign")}</span>
            <Select
              className={CONTROL}
              value={(draft.defaultProject === undefined ? answers.defaultProject : draft.defaultProject) ?? ""}
              onChange={(e) => change({ defaultProject: e.target.value || null })}
            >
              <option value="">{t("adopt.leave")}</option>
              {answers.databases.projects ? (
                comparison.numbers.projects.map(({ id, title }) => (
                  <option key={id} value={id}>
                    {pageTitle(title)}
                  </option>
                ))
              ) : (
                <option value={FIRST_PROJECT}>{project.name}</option>
              )}
            </Select>
          </label>
          <p className={HELP}>{t("adopt.withoutId")}</p>
          {answers.defaultProject && items.locked.total > 0 && (
            <div className={NOTICE} data-adopt-locked>
              <p>{t("adopt.lockedItems", { count: items.locked.total })}</p>
              <Items items={items.locked} />
            </div>
          )}
        </Section>
      )}
      {items.inTrash > 0 && <p data-adopt-in-trash>{t("adopt.inTrash", { count: items.inTrash })}</p>}
      <Links {...shown} />
      <Section title={t("adopt.extras")} part="extras">
        {views.map(({ view, there }) =>
          there === undefined ? (
            <Check
              key={view}
              label={t(`adopt.view.${view}`)}
              checked={chosenViews.includes(view)}
              onChange={(on) => change({ views: toggle(chosenViews, view, on) })}
            />
          ) : (
            <p key={view}>
              {t(`adopt.view.${view}`)} <span className="text-neutral-500">{t("adopt.thereAs", { name: there })}</span>
            </p>
          ),
        )}
        {templates ? (
          <p className="text-neutral-500">{t("adopt.templatesThere")}</p>
        ) : (
          <Check label={t("adopt.templates")} checked={draft.templates ?? answers.templates ?? true} onChange={(on) => change({ templates: on })} />
        )}
        {databases.map(({ part, id, title, arranged }) =>
          !id ? null : arranged ? (
            <p key={part} className="text-neutral-500">
              {t("adopt.layoutThere", { name: pageTitle(title) })}
            </p>
          ) : (
            <Check
              key={part}
              label={t("adopt.layout", { name: pageTitle(title) })}
              help={t("adopt.layoutHelp")}
              checked={layouts.includes(part)}
              onChange={(on) => change({ layouts: toggle(layouts, part, on) })}
            />
          ),
        )}
        <p className={HELP}>{t("adopt.extrasHelp")}</p>
      </Section>
      <Section title={t("adopt.sharing")} part="sharing">
        {sharing.column !== undefined ? (
          <p className="text-neutral-500">{t("adopt.shareThere", { name: sharing.column })}</p>
        ) : !access ? (
          <p className="text-neutral-500">{t("adopt.shareLater")}</p>
        ) : (
          <>
            {access.projects.length > 0 && <p>{t("adopt.shareNow")}</p>}
            <AccessList access={access} />
            <Check label={t("adopt.share")} checked={isShared} onChange={(on) => change({ share: on ? access.fingerprint : null })} />
            <p className={HELP}>{t("adopt.shareHelp")}</p>
            <div role="status">{draft.share && !isShared && <p className={NOTICE}>{t("adopt.shareChanged")}</p>}</div>
          </>
        )}
      </Section>
      <p className={HELP} data-no-undo>
        {t("adopt.noUndo")} {t("adopt.quiet")}
      </p>
      <p className={HELP} data-adopt-locks>
        {t("adopt.locks")}
      </p>
    </div>
  );
}

/** One part of the comparison, folded in where it asks for nothing. */
function Section({ title, aside, part, folded = false, children }: { title: string; aside?: string; part: string; folded?: boolean; children: ReactNode }) {
  return (
    <details className="group rounded-md border border-neutral-200 p-3 dark:border-neutral-800" open={!folded} data-adopt-section={part}>
      <summary className="cursor-pointer font-medium break-words touch:min-h-11">
        {title}
        {aside && <span className="ml-2 text-xs font-normal text-neutral-500">{aside}</span>}
      </summary>
      <div className="mt-3 space-y-3">{children}</div>
    </details>
  );
}

const names = (list: readonly string[]) => list.join(", ");

function Problem({ problem: { message, rows = [], total = rows.length } }: { problem: AdoptProblem }) {
  return (
    <div className={NOTICE} data-adopt-problem>
      <p>{message}</p>
      {rows.length > 0 && (
        <>
          <p className="mt-1">{t("adopt.fixRows")}</p>
          <ul className="list-inside list-disc">
            {rows.map(({ id, title, problem, where }) => (
              <li key={id}>
                <Link to={`/page/${id}`} className="underline">
                  {pageTitle(title)}
                </Link>
                {problem && ` (${t(`linkKinds.problem.${problem}`, { max: MAX_LINKED_ROWS })})`}
                {where && ` (${t(`adopt.where.${where}`)})`}
              </li>
            ))}
          </ul>
          {total > rows.length && <p>{t("adopt.andMore", { count: total - rows.length })}</p>}
        </>
      )}
    </div>
  );
}

function Database({ database, draft, change }: Shown & { database: AdoptDatabase }) {
  const { part, id, title, added, unused, statuses } = database;
  const shown = pageTitle(title);
  const columns = database.columns
    // The keys of projects are for the numbers of the items, and asked with them.
    .filter(({ meaning }) => meaning !== "number.key");
  const isOpen = columns.some(({ choice, problem }) => !choice || problem);
  const see = [...added, ...(part === "items" ? [t("adopt.publicViews")] : [])];
  return (
    <Section title={`${t(`trackers.${part}`)}: ${id ? shown : t("adopt.newDatabase")}`} part={part} folded={part !== "items" && !isOpen && !database.public}>
      {id && (
        <>
          {database.public && see.length > 0 && (
            <p role="status" className={NOTICE} data-adopt-public>
              {t("adopt.public", { name: shown, names: names(see) })}
            </p>
          )}
          <div className="space-y-1" data-adopt-summary>
            <p>{added.length ? t("adopt.added", { names: names(added) }) : t("adopt.addedNone")}</p>
            {unused.length > 0 && <p className="text-neutral-500">{t("adopt.unused", { names: names(unused) })}</p>}
          </div>
          <p className={LABEL}>{t("adopt.columns")}</p>
          {columns.map((column) => (
            <Column
              key={column.meaning}
              column={column}
              value={draft.columns?.[part]?.[column.meaning] ?? column.choice}
              onChange={(choice) => change({ columns: { ...draft.columns, [part]: { ...draft.columns?.[part], [column.meaning]: choice } } })}
            />
          ))}
          {statuses.map((status) => (
            <Statuses key={status.id} status={status} draft={draft} change={change} />
          ))}
        </>
      )}
    </Section>
  );
}

function Column({ column, value, onChange }: { column: AdoptColumn; value: string | undefined; onChange: (choice: string) => void }) {
  const id = useId();
  const { fitting, almost, required, problem, limited } = column;
  const several = !value;
  const chosen = fitting.find((one) => one.id === value);
  return (
    <div className={ROW} data-adopt-column={column.meaning}>
      <label htmlFor={id}>{meaningText(column.meaning)}</label>
      <Select
        id={id}
        className={`${CONTROL} ${several ? "border-amber-500 dark:border-amber-500" : ""}`}
        value={value ?? ""}
        aria-describedby={`${id}-more`}
        onChange={(e) => onChange(e.target.value)}
      >
        {several && (
          <option value="" disabled>
            {t("common.choose")}
          </option>
        )}
        {fitting.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
        <option value={NEW_COLUMN}>{t("adopt.newColumn")}</option>
        {!required && <option value={NO_COLUMN}>{t("adopt.noColumn")}</option>}
      </Select>
      <div id={`${id}-more`} className="text-xs text-neutral-500 empty:hidden sm:col-start-2">
        {several && <p className="text-amber-700 dark:text-amber-400">{t("adopt.several")}</p>}
        {almost && <p>{t("adopt.almost", { names: names(almost.map(({ name }) => name)) })}</p>}
        {limited && chosen && <p>{t("adopt.oneEntry", { name: chosen.name })}</p>}
        {problem && <Problem problem={problem} />}
      </div>
    </div>
  );
}

function Statuses({ status, draft, change }: { status: AdoptStatus } & Pick<Shown, "draft" | "change">) {
  const given = draft.statuses?.[status.id];
  const categoryOf = ({ id, category }: AdoptStatus["options"][number]) => given?.[id] ?? category;
  const set = (option: string, category: StatusCategory) => {
    const all = Object.fromEntries(status.options.flatMap((one) => [[one.id, categoryOf(one)] as const]).filter(([, is]) => is)) as Record<
      string,
      StatusCategory
    >;
    change({ statuses: { ...draft.statuses, [status.id]: { ...all, [option]: category } } });
  };
  const added = draft.options ?? status.missing;
  return (
    <fieldset className="space-y-2" data-adopt-statuses={status.id}>
      <legend className={LABEL}>{t("adopt.statuses", { name: status.name })}</legend>
      <p className={HELP}>{t("adopt.statusHelp")}</p>
      {status.options.map((option) => {
        const category = categoryOf(option);
        return (
          <div key={option.id} className={ROW}>
            <span className="break-words">{option.name}</span>
            <Select
              className={CONTROL}
              aria-label={t("status.groupOf", { name: option.name })}
              value={category ?? ""}
              onChange={(e) => set(option.id, e.target.value as StatusCategory)}
            >
              {!option.now && <option value="">{t("adopt.noCategory")}</option>}
              {STATUS_CATEGORIES.map((one) => (
                <option key={one} value={one}>
                  {t(`status.group.${one}`)}
                </option>
              ))}
            </Select>
            {option.now && category !== option.now && (
              <span className="text-xs text-neutral-500 sm:col-start-2">{t("adopt.before", { name: t(`status.group.${option.now}`) })}</span>
            )}
          </div>
        );
      })}
      {status.missing.map((category) => (
        <Check
          key={category}
          label={t("adopt.addOption", { name: t(`status.group.${category}`) })}
          checked={added.includes(category)}
          onChange={(on) => change({ options: on ? [...added, category] : added.filter((one) => one !== category) })}
        />
      ))}
    </fieldset>
  );
}

function Numbers({ comparison, draft, change }: Shown) {
  const name = useId();
  const { numbers, answers, databases } = comparison;
  if (numbers.column?.byProject)
    return (
      <Section title={t("adopt.numbers")} part="numbers" folded>
        <p className="text-neutral-500">{t("adopt.numbersThere")}</p>
      </Section>
    );
  const on = draft.numbers?.on ?? false;
  const from = draft.numbers?.from ?? null;
  const leaveOut = draft.numbers?.leaveOut ?? [];
  const keyColumn = databases.find(({ part }) => part === "projects")?.columns.find(({ meaning }) => meaning === "number.key");
  const keys = { ...answers.keys, ...draft.keys };
  return (
    <Section title={t("adopt.numbers")} part="numbers">
      {[false, true].map((option) => (
        <label key={String(option)} className="flex items-start gap-2 touch:min-h-11">
          <input
            type="radio"
            name={name}
            className="mt-0.5 shrink-0 accent-blue-600"
            checked={on === option}
            // The numbers people know their items by are kept, unless they say otherwise.
            onChange={() => change({ numbers: { on: option, from: option && numbers.sources.length === 1 ? numbers.sources[0]!.id : null } })}
          />
          {t(option ? "adopt.numbersOn" : "adopt.numbersOff")}
        </label>
      ))}
      {on && (
        <>
          {numbers.column ? (
            <p className="text-neutral-500">{t("adopt.numbersOwn", { name: numbers.column.name })}</p>
          ) : (
            numbers.sources.length > 0 && (
              <label className={ROW}>
                <span>{t("adopt.numbersFrom")}</span>
                <Select className={CONTROL} value={from ?? ""} onChange={(e) => change({ numbers: { on, from: e.target.value || null } })}>
                  <option value="">{t("adopt.numbersFresh")}</option>
                  {numbers.sources.map((source) => (
                    <option key={source.id} value={source.id}>
                      {t("adopt.numbersKeep", { name: source.name })}
                    </option>
                  ))}
                </Select>
              </label>
            )
          )}
          {numbers.kept > 0 && <p>{t("adopt.kept", { count: numbers.kept })}</p>}
          <Counts numbers={numbers} leaveOut={leaveOut} onChange={(leaveOut) => change({ numbers: { on, from, leaveOut } })} />
          {numbers.refused.total > 0 && (
            <div className={NOTICE} data-adopt-refused>
              <p>{t(numbers.column ? "adopt.refusedOwn" : "adopt.refused", { count: numbers.refused.total })}</p>
              <ul className="list-inside list-disc">
                {numbers.refused.rows.map(({ id, title, text, problem }) => (
                  <li key={id}>
                    <Link to={`/page/${id}`} className="underline">
                      {pageTitle(title)}
                    </Link>
                    {`: ${text} (${t(`adopt.refused.${problem}`)})`}
                  </li>
                ))}
              </ul>
              {numbers.refused.total > numbers.refused.rows.length && (
                <p>{t("adopt.andMore", { count: numbers.refused.total - numbers.refused.rows.length })}</p>
              )}
            </div>
          )}
          {keyColumn && answers.databases.projects && (
            <>
              <p className={LABEL}>{t("adopt.keys")}</p>
              <Column
                column={keyColumn}
                value={draft.columns?.projects?.["number.key"] ?? keyColumn.choice}
                onChange={(choice) => change({ columns: { ...draft.columns, projects: { ...draft.columns?.projects, "number.key": choice } }, keys: {} })}
              />
              {numbers.projects.map(({ id, title, key, problem, locked }) => {
                const own = key ?? keys[id] ?? "";
                const wrong = problem
                  ? t(`adopt.keyProblem.${problem}`, { key: own })
                  : !key && own && !projectKeySchema.safeParse(own).success
                    ? t("trackerSetup.keyWrong")
                    : undefined;
                return (
                  <div key={id} className={ROW} data-adopt-key={id}>
                    <label htmlFor={`${name}-${id}`} className="break-words">
                      {pageTitle(title)}
                    </label>
                    {key || locked ? (
                      <span id={`${name}-${id}`}>{key ?? t("adopt.keyLocked")}</span>
                    ) : (
                      <input
                        id={`${name}-${id}`}
                        className="w-28 rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm touch:min-h-11 dark:border-neutral-700 dark:bg-neutral-800"
                        value={own}
                        maxLength={10}
                        autoCapitalize="characters"
                        autoComplete="off"
                        aria-invalid={!!wrong}
                        onChange={(e) => change({ keys: { ...draft.keys, [id]: e.target.value.toUpperCase() || null } })}
                      />
                    )}
                    {wrong && <span className="text-xs text-red-600 sm:col-start-2">{wrong}</span>}
                  </div>
                );
              })}
              {numbers.projectCount > numbers.projects.length && <p>{t("adopt.andMore", { count: numbers.projectCount - numbers.projects.length })}</p>}
              <p className={HELP}>{t("adopt.keysHelp")}</p>
            </>
          )}
        </>
      )}
    </Section>
  );
}

/** How each project goes on counting, and the numbers that stand far apart from the rest. */
function Counts({ numbers: { counts }, leaveOut, onChange }: { numbers: AdoptComparison["numbers"]; leaveOut: string[]; onChange: (ids: string[]) => void }) {
  if (!counts.length) return null;
  return (
    <div className="space-y-2" data-adopt-counts>
      {counts.map(({ id, title, key, highest, next, stray }) => {
        const name = pageTitle(title);
        return (
          <div key={id} className="space-y-2">
            <p>
              {highest === null
                ? t("adopt.countFirst", { name, next: `${key}-${next}` })
                : t("adopt.count", { name, highest: `${key}-${highest}`, next: `${key}-${next}` })}
            </p>
            {stray && (
              <div className={NOTICE} data-adopt-stray={id}>
                <p>{t("adopt.stray", { name, count: stray.total })}</p>
                <ul className="mb-2 list-inside list-disc">
                  {stray.rows.map(({ id, title, number, where }) => (
                    <li key={id}>
                      <Link to={`/page/${id}`} className="underline">
                        {pageTitle(title)}
                      </Link>
                      {`: ${number}`}
                      {where && ` (${t(`adopt.where.${where}`)})`}
                    </li>
                  ))}
                </ul>
                {stray.total > stray.rows.length && <p>{t("adopt.andMore", { count: stray.total - stray.rows.length })}</p>}
                <Check
                  label={t("adopt.strayLeave", { count: stray.total })}
                  checked={leaveOut.includes(id)}
                  onChange={(on) => onChange(on ? [...leaveOut, id] : leaveOut.filter((other) => other !== id))}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const KIND_TITLES = { subItems: "subItems.title", dependencies: "dependencies.title", duplicates: "duplicates.title", related: "related.title" } as const;

function Links({ comparison: { links, answers }, draft, change }: Shown) {
  const isOpen = links.some(({ kind, problem }) => problem || !answers.links?.[kind]);
  return (
    <Section title={t("adopt.links")} part="links" folded={!isOpen && !links.some(({ columns }) => columns.length)}>
      {links.map(({ kind, there, columns, problem, notes }) => {
        const value = draft.links?.[kind] ?? answers.links?.[kind] ?? "";
        return (
          <label key={kind} className={ROW} data-adopt-link={kind}>
            <span>{t(KIND_TITLES[kind])}</span>
            {there ? (
              <span className="text-neutral-500">{t("adopt.there")}</span>
            ) : (
              <Select className={CONTROL} value={value} onChange={(e) => change({ links: { ...draft.links, [kind]: e.target.value } })}>
                {!value && (
                  <option value="" disabled>
                    {t("common.choose")}
                  </option>
                )}
                <option value={NEW_COLUMN}>{t("adopt.linkNew")}</option>
                {columns.map(({ id, name, role }) => (
                  <option key={linkChoice(id, role)} value={linkChoice(id, role)}>
                    {t("adopt.linkAs", { name, role: t(LINK_COLUMN_NAMES[role]) })}
                  </option>
                ))}
                <option value={NO_COLUMN}>{t("adopt.linkNone")}</option>
              </Select>
            )}
            <span className="text-xs text-neutral-500 empty:hidden sm:col-start-2">
              {!there && !value && <span className="block text-amber-700 dark:text-amber-400">{t("adopt.several")}</span>}
              {notes?.map((note) => (
                <span key={note} className="block">
                  {note}
                </span>
              ))}
            </span>
            {problem && (
              <div className="sm:col-start-2">
                <Problem problem={problem} />
              </div>
            )}
          </label>
        );
      })}
    </Section>
  );
}

/** The list, and the button that agrees to it: never one without the other. */
export function AgreeToAccess({ access, isChanged, disabled, onAgree }: { access: ProjectAccess; isChanged: boolean; disabled: boolean; onAgree: () => void }) {
  return (
    <>
      {access.projects.length > 0 && <p>{t("adopt.shareNow")}</p>}
      <AccessList access={access} later />
      <div role="status">{isChanged && <p>{t("adopt.shareChanged")}</p>}</div>
      <Button type="button" variant="ghost" disabled={disabled} onClick={onAgree}>
        {t("trackerSetup.offerAccept")}
      </Button>
    </>
  );
}

/** Who would get access to items through which project. */
function AccessList({ access: { projects, columns }, later = false }: { access: ProjectAccess; later?: boolean }) {
  if (!projects.length) return <p className="text-neutral-500">{t("adopt.shareNobody")}</p>;
  return (
    <div className="space-y-2" data-access-list>
      <ul className="space-y-1">
        {projects.map(({ id, title, items, people, groups, invitations }) => (
          <li key={id}>
            <span className="font-medium">{pageTitle(title)}</span> <span className="text-neutral-500">({t("adopt.shareItems", { count: items })})</span>:{" "}
            {names([
              ...people.map(({ name, role }) => `${name} (${t(`role.page.${role}`)})`),
              ...groups.map(({ name, role }) => `${t("adopt.shareGroup", { name })} (${t(`role.page.${role}`)})`),
              ...(invitations ? [t("adopt.shareInvited", { count: invitations })] : []),
            ])}
          </li>
        ))}
      </ul>
      <p className={HELP}>{t(later ? "adopt.shareColumnsOnly" : "adopt.shareColumns", { names: names(columns) })}</p>
    </div>
  );
}
