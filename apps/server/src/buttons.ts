import { randomUUID } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { rowKeyText } from "@nibloft/shared/row-keys";
import {
  atLeast,
  buttonConfigSchema,
  cellFromText,
  dateOrderFor,
  fillTemplate,
  FormulaError,
  PEOPLE_TYPES,
  type DatabaseRow,
  t,
  type ButtonConfig,
  type ButtonStep,
  type DatabaseProperty,
  type FormField,
  type FormulaResult,
  type RunButtonInput,
  type RunButtonResult,
} from "@nibloft/shared";
import { NEW_DAYS, type TakenWork } from "@nibloft/shared/server/database-evaluation";
import type { DbLike } from "./db/index.js";
import { pages, users } from "./db/schema.js";
import { readContent, type Collab, type ProseMirrorNode } from "./collab.js";
import { addKeys } from "./item-keys.js";
import { canReadAs, evaluateExpressions, listProperties, getRowPage, toRow } from "./databases.js";
import type { Spend } from "./formula-turns.js";
import { withPluginFormulaScope } from "./plugin-policy.js";
import { getPageMeta } from "./pages.js";
import { columnsForNewRow, columnsToWrite, narrowedToRow } from "./narrowing.js";
import { valuesByIds } from "./row-creation.js";
import { databaseAccess, getPageRole, pageReader, requirePageRole } from "./permissions.js";
import { assertChoosablePeople } from "./person-cells.js";
import { HttpError, notFound } from "./http.js";
import { knownUserIds, type UserRow } from "./users.js";
import { ACT_AS_HEADER, INTERNAL_HEADER, INTERNAL_SECRET } from "./internal.js";
import { outboundRequest, PrivateAddressError, type OutboundResponse } from "./net.js";
import { getInstanceSettings } from "./settings.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEBHOOK_TIMEOUT_MS = 10_000;
/**
 * What all formulas of one press of a button, or one run of an automation, may take together, in units (formula-work.ts):
 * worked out for every step before the first one changes anything, and while the steps run. The second is larger, since
 * the steps change what the formulas read. Costly formulas that take all of both hold the server for about 0.7 s on an
 * Apple M3 Pro. Reading the linked pages comes on top, about 0.07 s for 2,000 of them, once per step.
 *
 * Twenty steps that each go through 2,000 linked pages with everyday formulas take up to about 130 million.
 */
export const RUN_FORMULA_WORK = { before: 400_000_000, during: 600_000_000 };

/** Blocks of days the calendar keeps the time difference of (formula-calendar.ts). */
const KEPT_DAYS = 8_192;

/**
 * What cells take when many are computed after each other: the days that several of them read are looked up once.
 * A cell's own allowance counts them each time, so that its result never depends on the cells before it.
 */
function sharedWork() {
  const known = new Map<number, number>();
  return ({ units, days }: TakenWork) => {
    let lookups = 0;
    for (const [day, count] of days ?? []) {
      const before = known.get(day) ?? 0;
      units -= count * NEW_DAYS;
      if (count <= before) continue;
      lookups += count - before;
      if (known.size >= KEPT_DAYS) known.clear();
      known.set(day, count);
    }
    return { units, days: lookups * NEW_DAYS };
  };
}

/** A button block's settings, found in its page's content by id. */
export function findButtonBlock(collab: Collab | null, db: DbLike, pageId: string, blockId: string): ButtonConfig | null {
  let found: unknown = null;
  const walk = (n: ProseMirrorNode) => {
    if (found) return;
    if (n.type === "buttonBlock" && n.attrs?.id === blockId) found = n.attrs.config ?? {};
    n.content?.forEach(walk);
  };
  walk(readContent(collab, db, pageId));
  if (!found) return null;
  const parsed = buttonConfigSchema.safeParse(found);
  return parsed.success ? parsed.data : null;
}

/** Where a button was clicked: its page (or row), and the row when there is one. */
export interface ButtonContext {
  config: ButtonConfig;
  pageId: string;
  row: { databaseId: string; id: string } | null;
  /** A button of a column, set up by an editor of the whole database: whoever has a part of it isn't sent its steps. */
  ofColumn?: true;
}

export function requireButtonSource(db: DbLike, userId: string, source: RunButtonInput["source"], includeTrashed = false) {
  const access = requirePageRole(db, userId, source.kind === "block" ? source.pageId : source.rowId, "viewer", { includeTrashed });
  if (source.kind === "column" && (access.page.kind !== "row" || access.page.parentId !== source.databaseId)) throw notFound();
  return access;
}

export function readButton(db: DbLike, collab: Collab | null, page: ReturnType<typeof requireButtonSource>["page"], source: RunButtonInput["source"]): ButtonContext | null {
  if (source.kind === "block") {
    const config = findButtonBlock(collab, db, page.id, source.blockId);
    return config && { config, pageId: page.id, row: page.kind === "row" && page.parentId ? { databaseId: page.parentId, id: page.id } : null };
  }
  const prop = listProperties(db, source.databaseId).find((p) => p.id === source.propertyId);
  if (prop?.type !== "button") return null;
  return { config: buttonConfigSchema.parse(prop.config.button ?? {}), pageId: page.id, row: { databaseId: source.databaseId, id: page.id }, ofColumn: true };
}

/** Finds the button clicked and checks the user may see it. */
export function resolveButton(app: FastifyInstance, user: UserRow, source: RunButtonInput["source"]): ButtonContext {
  const { page } = requireButtonSource(app.db, user.id, source);
  const button = readButton(app.db, app.collab, page, source);
  if (!button) throw notFound();
  return button;
}

/** A form answer as text, checked against its field. */
function answerText(field: FormField, value: unknown): string {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) {
    if (field.required) throw new HttpError(400, "form_required", t("button.fieldRequired", { name: field.label }));
    return field.type === "checkbox" ? "false" : "";
  }
  switch (field.type) {
    case "checkbox":
      return value === true ? "true" : "false";
    case "number": {
      const n = Number(String(value).replace(",", "."));
      if (!Number.isFinite(n)) throw new HttpError(400, "form_invalid", t("button.fieldInvalid", { name: field.label }));
      return String(n);
    }
    case "select":
      if (!field.options?.includes(String(value))) throw new HttpError(400, "form_invalid", t("button.fieldInvalid", { name: field.label }));
      return String(value);
    case "date":
      if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(String(value))) throw new HttpError(400, "form_invalid", t("button.fieldInvalid", { name: field.label }));
      return String(value);
    case "person":
      return (Array.isArray(value) ? value : [value]).map(String).join(", ");
    default:
      return String(value).slice(0, 100_000);
  }
}

/** A cell's value as text, for {{row.<column>}}: option and people names, dates as written. */
export function cellText(prop: DatabaseProperty, value: unknown, names: Map<string, string>, key?: string): string {
  if (value === null || value === undefined) return "";
  const option = (id: string) => prop.config.options?.find((o) => o.id === id)?.name ?? "";
  switch (prop.type) {
    case "select":
    case "status":
      return option(String(value));
    case "multi_select":
      return (value as string[]).map(option).filter(Boolean).join(", ");
    case "person":
    case "created_by":
    case "last_edited_by":
      return (value as string[]).map((id) => names.get(id) ?? id).join(", ");
    case "unique_id":
      return rowKeyText(prop.config, value, key);
    case "date": {
      const d = value as { start: string; end?: string | null };
      return d.start;
    }
    case "checkbox":
      return value ? "true" : "false";
    case "file":
      return (value as { name: string }[]).map((f) => f.name).join(", ");
    case "relation":
      return (value as string[]).join(", ");
    default:
      return typeof value === "object" ? "" : String(value);
  }
}

export type Call = <T>(method: "GET" | "POST" | "PATCH", url: string, body?: unknown) => Promise<T>;

/** Who the steps run as: the person clicking, or (public forms) the author of the form's link. */
export interface Runner {
  user: UserRow;
  /** Headers that authenticate the API calls the steps make. */
  headers: Record<string, string>;
  /** Answers from someone without an account: only adding rows and webhooks run. */
  anonymous: boolean;
}

/** The person making this request. */
export function requestRunner(req: FastifyRequest): Runner {
  const headers: Record<string, string> = {};
  for (const h of ["cookie", "authorization", "accept-language"] as const) if (req.headers[h]) headers[h] = String(req.headers[h]);
  return { user: req.user!, headers, anonymous: false };
}

/** A user the server acts as, with a secret only this process knows (see app.ts). */
export function actingAs(user: UserRow, locale: string | undefined): Runner {
  return { user, headers: { [ACT_AS_HEADER]: user.id, [INTERNAL_HEADER]: INTERNAL_SECRET, ...(locale ? { "accept-language": locale } : {}) }, anonymous: true };
}

/** Steps a public form runs: the others need someone signed in. */
export const PUBLIC_STEPS: readonly ButtonStep["type"][] = ["add_row", "webhook"];

/** Calls the API as the runner, with the same checks as their own requests. */
export function caller(app: FastifyInstance, auth: Record<string, string>): Call {
  return async (method, url, body) => {
    const res = await app.inject({
      method,
      url: `/api${url}`,
      headers: { ...auth, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    const json = res.body ? JSON.parse(res.body) : {};
    if (res.statusCode >= 400) throw new HttpError(res.statusCode, json.error ?? "step_failed", json.message ?? `HTTP ${res.statusCode}`);
    return json;
  };
}

export type ButtonOperation =
  | { type: "add_row"; databaseId: string; values: Record<string, unknown>; markdown?: string }
  | { type: "update_row"; databaseId: string; rowId: string; values: Record<string, unknown> }
  | { type: "create_page"; workspaceId: string; parentId: string; title: string; templateId?: string }
  | { type: "write_content"; pageId: string; markdown: string }
  /** `kept`: who presses isn't sent the steps, so the address isn't told either. */
  | { type: "webhook"; url: string; body: string; index: number; kept?: true };
type Created = RunButtonResult["created"][number];

/** The formulas of a step, by the operation they are computed for: a new page gets its content after its title. */
function formulasOf(step: ButtonStep): string[][] {
  const read = (...texts: (string | undefined)[]) => {
    const found = new Set<string>();
    for (const text of texts) if (text) fillTemplate(text, {}, undefined, (expression) => (found.add(expression), ""));
    return [...found];
  };
  switch (step.type) {
    case "add_row":
      return [read(step.content, ...Object.values(step.values))];
    case "update_row":
      return [read(...Object.values(step.values))];
    case "create_page":
      return [read(step.title), read(step.content)];
    case "open":
      return [read(step.url)];
    case "webhook":
      return [read(step.url, step.body)];
  }
}

/** Evaluates one step at a time so each step can refer to the result of earlier steps. */
export function* buttonExecution(
  db: DbLike,
  base: string,
  { user, anonymous }: Pick<Runner, "user" | "anonymous">,
  ctx: ButtonContext,
  input: Pick<RunButtonInput, "now" | "form">,
  formulaNow?: () => number,
): Generator<ButtonOperation, RunButtonResult, Created | undefined> {
  const { config } = ctx;
  const now = new Date(`${input.now}:00`);

  // Variables offered to the steps.
  const vars: Record<string, string> = {
    today: input.now.slice(0, 10),
    now: input.now,
    user: anonymous ? "" : user.name,
    "user.email": anonymous ? "" : user.email,
    me: anonymous ? "" : user.id,
  };
  const page = getPageMeta(db, ctx.pageId);
  if (page) Object.assign(vars, { "page.id": page.id, "page.title": page.title, "page.url": `${base}/page/${page.id}` });
  const form: Record<string, string> = {};
  for (const field of config.form?.fields ?? []) {
    form[field.label] = answerText(field, input.form[field.id]);
    vars[`form.${field.label}`] = form[field.label]!;
  }
  let rowValues: Record<string, string> = {};
  // The row's values, read again after a step changed it.
  const loadRow = () => {
    if (!ctx.row) return;
    const all = listProperties(db, ctx.row.databaseId);
    // Its columns and options as the runner is sent them: the rest of the database isn't theirs to send on.
    const access = databaseAccess(db, user.id, ctx.row.databaseId);
    const role = access?.kind === "part" ? access.roleOf(ctx.row.id) : undefined;
    // A step can have taken it out of their reach, or their access can have ended meanwhile: nothing of it is read again.
    if (role === null || (!access && !anonymous && !getPageRole(db, user.id, ctx.row.id))) return;
    const properties = role ? narrowedToRow(db, user.id, ctx.row.databaseId, ctx.row.id, role, { properties: all }).properties : all;
    const rowPage = getRowPage(db, ctx.row.databaseId, ctx.row.id);
    if (rowPage) {
      const row: DatabaseRow = toRow(rowPage, all);
      addKeys(db, all, [row], canReadAs(db, user.id));
      // Of related rows, only those the runner can read: a text or a web request would carry the ids of the others out.
      const relations = properties.filter((p) => p.type === "relation" && row.values[p.id]);
      const canRead = pageReader(db, user.id, relations.flatMap((p) => row.values[p.id] as string[]));
      for (const p of relations) row.values[p.id] = (row.values[p.id] as string[]).filter(canRead);
      const people = properties.filter((p) => PEOPLE_TYPES.includes(p.type)).flatMap((p) => (row.values[p.id] as string[] | null) ?? []);
      const names = new Map(
        people.length
          ? db
              .select({ id: users.id, name: users.name })
              .from(users)
              .where(inArray(users.id, people))
              .all()
              .map((u) => [u.id, u.name])
          : [],
      );
      rowValues = Object.fromEntries(properties.map((p) => [p.name, cellText(p, row.values[p.id], names, row.keys?.[p.id])]));
      Object.assign(vars, { "row.id": row.id, "row.title": row.title, "row.url": `${base}/page/${row.id}` });
      for (const [name, value] of Object.entries(rowValues)) vars[`row.${name}`] = value;
    }
  };
  loadRow();

  const result: RunButtonResult = { open: null, created: [] };
  /** What the formulas of the steps gave since the last operation, which may have changed what they read. */
  const computed = new Map<string, FormulaResult | FormulaError | null>();
  const shared = sharedWork();
  const tooCostly = () => new HttpError(400, "formulas_too_costly", t("button.formulasTooCostly"));
  const compute = (expressions: string[], spend: Spend, reads?: (expression: string, columns: string[]) => void) => {
    const missing = [...new Set(expressions)].filter((expression) => !computed.has(expression));
    if (!missing.length) return;
    const results = withPluginFormulaScope(db, ctx.pageId, () =>
      evaluateExpressions(db, missing, ctx.row ?? null, canReadAs(db, user.id), { now: formulaNow, spend, reads }),
    );
    for (const [expression, value] of results) computed.set(expression, value);
  };
  /** Computes the formulas of all steps at once, and refuses them if they would take too long one step after the other. */
  const check = () => {
    const operations = config.steps.flatMap(formulasOf);
    const perColumn = new Map<string, number>();
    const columnsOf = new Map<string, string[]>();
    let total = 0;
    const add = (units: number) => {
      total += units;
      if (total > RUN_FORMULA_WORK.before) throw tooCostly();
    };
    compute(
      operations.flat(),
      (taken, column) => {
        const { units, days } = shared(taken);
        perColumn.set(column, (perColumn.get(column) ?? 0) + units);
        add(units + days);
      },
      (expression, columns) => columnsOf.set(expression, columns),
    );
    // Each operation computes its formulas anew, with all they read.
    const once = new Set<string>();
    for (const expressions of operations)
      for (const column of new Set(expressions.flatMap((expression) => columnsOf.get(expression) ?? []))) {
        if (once.has(column)) add(perColumn.get(column) ?? 0);
        once.add(column);
      }
  };
  let spent = 0;
  const spendDuring: Spend = (taken) => {
    const { units, days } = shared(taken);
    spent += units + days;
    if (spent > RUN_FORMULA_WORK.during) throw tooCostly();
  };
  /** The formulas computed together: those of what the step running now writes in one operation. */
  let together: string[] = [];
  /**
   * {{= formula}}: computed as a formula column of the current row would be, e.g. {{= dateAdd(prop("Due"), 1, "weeks")}}.
   * Someone without an account gets none: a formula reads the row's columns.
   */
  const formula = (expression: string) => {
    if (anonymous) return "";
    compute([expression, ...together], spendDuring);
    const value = computed.get(expression)!;
    if (value instanceof FormulaError)
      throw new HttpError(400, "bad_formula", t("button.formulaFailed", stepsKept() ? { expression: "…", message: "…" } : { expression: expression.trim(), message: value.message }));
    return formulaText(value);
  };
  const fill = (text: string, escape?: (v: string) => string) => fillTemplate(text, vars, escape, formula);
  const created = (id: string, title: string) => {
    result.created.push({ id, title });
    Object.assign(vars, { "created.id": id, "created.title": title, "created.url": `${base}/page/${id}` });
  };

  /**
   * Whether the runner isn't sent the steps, as without a role on the database (`withoutButtonSteps`): a refusal then says nothing
   * of what is written in them. As it was when they pressed: access that ends while the steps run doesn't open them.
   */
  const kept = !!ctx.ofColumn && !!ctx.row && !getPageRole(db, user.id, ctx.row.databaseId);
  const stepsKept = () => kept;

  /** Somebody a step names whom the runner doesn't know. `id` null: there is no such account. */
  type Stranger = { prop: DatabaseProperty; id: string | null; refusal: HttpError };
  let directory: { known: ReadonlySet<string> | null } | undefined;
  /** The people a cell names, by id. Whom the runner doesn't know is noted in `strangers`, whether or not there is such an account. */
  const peopleNamed = (prop: DatabaseProperty, texts: string[], anyone: boolean, name: string, strangers: Stranger[]) =>
    texts.filter(Boolean).map((text) => {
      if (UUID.test(text)) return text;
      const { known } = (directory ??= { known: knownUserIds(db, user) });
      const found = lookUpUser(db, text, known);
      if (found) return found;
      const id = anyone && known ? lookUpUser(db, text) : null;
      const refusal = stepsKept() ? new HttpError(400, "unknown_person", t("error.unknownPerson", { name })) : nobodyNamed(text);
      strangers.push({ prop, id, refusal });
      return id ?? randomUUID();
    });
  /**
   * Refuses a stranger who can't be chosen in the words for one who doesn't exist, before anything else could tell the two apart: whether
   * there is an account of that name is only for who knows its person.
   */
  const refuseStrangers = (databaseId: string, properties: DatabaseProperty[], strangers: Stranger[], values: Record<string, unknown>, rowId?: string) => {
    if (!strangers.length) return;
    const createIn = rowId ? undefined : databaseAccess(db, user.id, databaseId)?.createIn;
    const mayWrite = rowId ? atLeast(getPageRole(db, user.id, rowId), "editor") : createIn === "anywhere" || !!createIn?.size;
    const page = rowId ? getRowPage(db, databaseId, rowId) : undefined;
    const stored = page ? toRow(page, properties).values : null;
    for (const { prop, id, refusal } of strangers) {
      if (!id || !mayWrite) throw refusal;
      try {
        assertChoosablePeople(db, user.id, databaseId, [prop], { [prop.id]: [id] }, stored, { rowId, values: { ...stored, ...values } });
      } catch (error) {
        throw error instanceof HttpError ? refusal : error;
      }
    }
  };

  /**
   * The same for somebody with a part of that database. A column they aren't sent is left out, like one that was deleted, and
   * whatever is wrong with its text. A name finds the people they know, or whom the owner of the button wrote there.
   */
  const cellsInPart = (databaseId: string, values: Record<string, string>, rowId?: string) => {
    const properties = listProperties(db, databaseId);
    const strangers: Stranger[] = [];
    const out: Record<string, unknown> = {};
    const refused = new Map<string, unknown>();
    for (const [key, text] of Object.entries(values)) {
      const prop = properties.find((p) => p.id === key);
      if (!prop) continue;
      try {
        const filled = fill(text);
        let value: unknown;
        try {
          value = cellFromText(prop.type, filled, { now, userId: user.id, order: dateOrderFor(user.locale, user.dateOrder) });
        } catch (error) {
          throw stepsKept() ? new HttpError(400, "invalid_value", t("error.invalidValue", { name: prop.name })) : error;
        }
        if (value === undefined) continue;
        if (prop.type === "person") value = peopleNamed(prop, value as string[], !!ctx.ofColumn && filled === text, prop.name, strangers);
        out[key] = value;
      } catch (error) {
        refused.set(key, error);
      }
    }
    const change = () => valuesByIds(properties, out);
    const theirs = rowId ? columnsToWrite(db, user.id, databaseId, rowId, properties, change) : columnsForNewRow(db, user.id, databaseId, properties, change());
    const sent = new Set(theirs.map(({ id }) => id));
    for (const [key, error] of refused) if (sent.has(key)) throw error;
    refuseStrangers(
      databaseId,
      properties,
      strangers.filter(({ prop }) => sent.has(prop.id)),
      out,
      rowId,
    );
    return Object.fromEntries(Object.entries(out).filter(([key]) => sent.has(key)));
  };

  /** Cell values from a step's texts, by column id; people may be named by name or email. */
  const cells = (databaseId: string, values: Record<string, string>, rowId?: string) => {
    if (!anonymous && databaseAccess(db, user.id, databaseId)?.kind === "part") return cellsInPart(databaseId, values, rowId);
    const properties = listProperties(db, databaseId);
    // A step may write to another database than the button's, which the runner may not even read: then its column has no name here.
    const named = ({ name }: { name: string }) => ({ name: getPageRole(db, user.id, databaseId) ? name : "…" });
    const strangers: Stranger[] = [];
    const out: Record<string, unknown> = {};
    for (const [key, text] of Object.entries(values)) {
      const prop = properties.find((p) => p.id === key);
      if (!prop) continue;
      // Looking up a person would let a public form's response reveal whether an account exists.
      if (anonymous && prop.type === "person") continue;
      const filled = fill(text);
      let value: unknown;
      try {
        value = cellFromText(prop.type, filled, { now, userId: anonymous ? "" : user.id, order: dateOrderFor(user.locale, user.dateOrder) });
      } catch (error) {
        throw stepsKept() ? new HttpError(400, "invalid_value", t("error.invalidValue", named(prop))) : error;
      }
      if (value === undefined) continue;
      if (prop.type === "person") value = peopleNamed(prop, value as string[], true, named(prop).name, strangers);
      out[key] = value;
    }
    refuseStrangers(databaseId, properties, strangers, out, rowId);
    return out;
  };

  function* run(step: ButtonStep, index: number): Generator<ButtonOperation, void, Created | undefined> {
    switch (step.type) {
      case "add_row": {
        const content = step.content ? fill(step.content) : "";
        const row = (yield {
          type: "add_row",
          databaseId: step.databaseId,
          values: cells(step.databaseId, step.values),
          ...(content.trim() ? { markdown: content } : {}),
        })!;
        created(row.id, row.title);
        if (step.open) result.open = `/page/${row.id}`;
        return;
      }
      case "update_row": {
        if (!ctx.row) throw new HttpError(400, "no_row", t("button.noRow"));
        yield { type: "update_row", databaseId: ctx.row.databaseId, rowId: ctx.row.id, values: cells(ctx.row.databaseId, step.values, ctx.row.id) };
        loadRow();
        return;
      }
      case "create_page": {
        const parentId = step.parentId ?? ctx.pageId;
        const parent = getPageMeta(db, parentId);
        if (!parent) throw notFound();
        const title = fill(step.title).trim().slice(0, 500);
        const made = (yield {
          type: "create_page",
          workspaceId: parent.workspaceId,
          parentId,
          title,
          templateId: step.templateId ?? undefined,
        })!;
        const content = step.content ? fill(step.content) : "";
        if (content.trim()) yield { type: "write_content", pageId: made.id, markdown: content };
        const final = db.select({ title: pages.title }).from(pages).where(eq(pages.id, made.id)).get();
        created(made.id, final?.title ?? title);
        if (step.open) result.open = `/page/${made.id}`;
        return;
      }
      case "open": {
        const url = fill(step.url).trim().replace(base, "");
        if (!/^(\/page\/[\w-]+|https?:\/\/\S+)$/i.test(url)) throw new HttpError(400, "bad_url", t("button.badUrl"));
        result.open = url;
        return;
      }
      case "webhook": {
        const url = fill(step.url).trim();
        if (!/^https?:\/\/\S+$/i.test(url)) throw new HttpError(400, "bad_url", t("button.badUrl"));
        // Someone without an account never chooses the server called: the host is the one the author wrote.
        if (anonymous && hostOf(url) !== hostOf(fillTemplate(step.url, {}).trim())) throw new HttpError(400, "bad_url", t("button.badUrl"));
        const body = step.body?.trim()
          ? fill(step.body, (v) => JSON.stringify(v).slice(1, -1))
          : JSON.stringify({
              button: config.label,
              user: anonymous ? null : { id: user.id, name: user.name, email: user.email },
              page: page ? { id: page.id, title: page.title, url: vars["page.url"] } : null,
              row: ctx.row ? { id: ctx.row.id, values: rowValues } : null,
              form,
              created: result.created,
            });
        yield { type: "webhook", url, body, index, ...(stepsKept() && { kept: true }) };
        return;
      }
    }
  }

  if (!anonymous) check();

  for (const [i, step] of config.steps.entries()) {
    if (anonymous && !PUBLIC_STEPS.includes(step.type)) continue;
    try {
      const formulas = formulasOf(step);
      together = formulas[0]!;
      const operations = run(step, i);
      let next = operations.next();
      while (!next.done) {
        const result = yield next.value;
        computed.clear();
        together = formulas.at(-1)!;
        next = operations.next(result);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof HttpError ? err.statusCode : 400;
      throw new HttpError(status, err instanceof HttpError ? err.code : "step_failed", t("button.stepFailed", { number: i + 1, message }));
    }
  }
  return result;
}

export async function deliverButtonWebhook(db: DbLike, operation: Extract<ButtonOperation, { type: "webhook" }>, anonymous = false, eventId?: string) {
  const { url, body, index, kept } = operation;
  let res: OutboundResponse;
  try {
    res = await outboundRequest(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Nibloft",
        ...(eventId ? { "idempotency-key": `${eventId}:${index}` } : {}),
      },
      body,
      timeoutMs: WEBHOOK_TIMEOUT_MS,
      maxRedirects: 3,
      allowPrivate: getInstanceSettings(db).webhookPrivateNetworks,
    });
  } catch (err) {
    if (err instanceof PrivateAddressError) throw new HttpError(400, "webhook_private", t("button.webhookPrivate"));
    // Hide server network details from a public form.
    throw new HttpError(502, "webhook_failed", t("button.webhookFailed", { reason: anonymous || kept ? "…" : (err as Error).message }));
  }
  if (!res.ok) throw new HttpError(502, "webhook_failed", t("button.webhookFailed", { reason: `HTTP ${res.status}` }));
}

/** Runs web steps through the same HTTP handlers as a request from the user. */
export async function runButton(app: FastifyInstance, runner: Runner, ctx: ButtonContext, input: RunButtonInput, eventId?: string): Promise<RunButtonResult> {
  const call = caller(app, runner.headers);
  const execution = buttonExecution(app.db, app.config.appUrl, runner, ctx, input);
  const perform = async (operation: ButtonOperation): Promise<Created | undefined> => {
    switch (operation.type) {
      case "add_row": {
        const { databaseId, values, markdown } = operation;
        const { row } = await call<{ row: Created }>("POST", `/databases/${encodeURIComponent(databaseId)}/rows`, { values, markdown });
        return row;
      }
      case "update_row":
        await call("PATCH", `/databases/${operation.databaseId}/rows/${operation.rowId}`, { values: operation.values });
        return;
      case "create_page": {
        const { workspaceId, parentId, title, templateId } = operation;
        const { page } = await call<{ page: Created }>("POST", "/pages", { workspaceId, parentId, title, templateId });
        return page;
      }
      case "write_content":
        await call("POST", `/pages/${operation.pageId}/content`, { markdown: operation.markdown });
        return;
      case "webhook":
        await deliverButtonWebhook(app.db, operation, runner.anonymous, eventId);
        return;
    }
  };
  let next = execution.next();
  while (!next.done) {
    let result: Created | undefined;
    try {
      result = await perform(next.value);
    } catch (error) {
      execution.throw(error);
      throw error;
    }
    next = execution.next(result);
  }
  return next.value;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A formula's result as a step writes it: a date as "2026-11-18" or "2026-11-18T09:00" (local time), a list with commas. */
export function formulaText(result: FormulaResult | null): string {
  if (!result) return "";
  switch (result.kind) {
    case "date": {
      if (result.value.length <= 10) return result.value;
      const d = new Date(result.value);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    case "list":
      return result.value.join(", ");
    case "error":
      return "";
    default:
      return String(result.value);
  }
}

/** The host of an address, or null when it has none. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

const nobodyNamed = (name: string) => new HttpError(400, "unknown_person", t("button.unknownPerson", { name }));

/** A user by email or name. `among`: only these people (null: anyone). */
function lookUpUser(db: DbLike, nameOrEmail: string, among: ReadonlySet<string> | null = null): string | null {
  const key = nameOrEmail.trim().toLowerCase();
  const found = db
    .select({ id: users.id })
    .from(users)
    .where(
      and(or(eq(users.email, key), eq(users.name, nameOrEmail.trim())), among ? sql`${users.id} IN (SELECT value FROM json_each(${JSON.stringify([...among])}))` : undefined),
    )
    .get();
  return found?.id ?? null;
}

/** A user named by email or name, for person columns. */
export function findUser(db: DbLike, nameOrEmail: string): string {
  const found = lookUpUser(db, nameOrEmail);
  if (!found) throw nobodyNamed(nameOrEmail);
  return found;
}
