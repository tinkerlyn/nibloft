import { useContext, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRightLeft, EyeOff, Plus, Trash2, X } from "lucide-react";
import {
  buttonConfigSchema,
  emptyButtonConfig,
  calcLabel,
  type CalcFunction,
  t,
  CREATABLE_TYPES,
  OPTION_COLORS,
  STATUS_GROUPS,
  STRUCTURAL_TYPES,
  hasOptions,
  statusGroupOf,
  type SelectOption,
  type StatusGroup,
  FUNCTIONS,
  FormulaError,
  calcFunctionsFor,
  formulaReferences,
  parseFormula,
  controllingColumn,
  hasConditions,
  type FormulaFunctionRegistry,
  type DatabaseData,
  type DatabaseProperty,
  type OptionInput,
  type OptionColor,
  type PropertyConfig,
  type PropertyType,
} from "@nibloft/shared";
import { canHoldOne, type SetPropertyMeaning, type SeveralEntries } from "@nibloft/shared/property-meanings";
import type { AccessSetting } from "@nibloft/shared/project-sharing";
import { usesOfColumn } from "@nibloft/shared/task-columns";
import type { PRODUCT_MANAGEMENT } from "@nibloft/shared/trackers";
import { ApiError } from "../lib/api";
import { lazyPart } from "../components/LazyPart";
import { toastError } from "../components/Toasts";
import { code } from "../lib/screens";
import { colorLabel, CURRENCIES, OPTION_CLASSES, typeLabel } from "./format";
import { useDatabase, type ChangedConfig } from "./hooks";
import { pageTitle } from "../lib/tree";
import { ButtonEditor } from "../buttons/ButtonEditor";
import { OfferBy, OfferedFor } from "./OptionConditions";
import { newOption, statusGroupLabel } from "./OptionPicker";
import { sideBySide } from "./offers";
import { capturePluginAccess, pluginAvailableInWorkspace, pluginFormulas, useAppPluginsVersion } from "../plugins/registry";
import { DatabasePluginWorkspace } from "../plugins/resourceScope";
import NumberPer from "./NumberPer";
import { AccessDialog, AccessOfItems, useAccessSetting } from "./ItemAccess";
import { Popover } from "./Popover";
import { featureOnAnywhere } from "../lib/features";

const TRACKERS_IN: typeof PRODUCT_MANAGEMENT = "product_management";
/** What the column is in a tracker. Its code is loaded only for somebody who can have one. */
const ColumnUse = lazyPart(
  code(() => import("../trackers/ColumnUse")),
  (m) => m.ColumnUse,
);

/** The settings of a column under its header. Loaded with the dialogs (dialogs.ts): the code that reads formulas is large. */
export function ColumnMenu({ anchor, onClose, ...menu }: { anchor: HTMLElement; onClose: () => void } & ComponentProps<typeof PropertyMenu>) {
  const { data, prop, onSetMeaning } = menu;
  const tracked = featureOnAnywhere(TRACKERS_IN) || !!prop.config.meaning?.some((meaning) => meaning.startsWith("tracker."));
  const access = useAccessSetting(data.id, prop.type === "relation" && prop.config.databaseId !== data.id);
  const [inTracker, setInTracker] = useState<string[] | undefined>(tracked ? undefined : []);
  return (
    <Popover anchor={anchor} onClose={onClose} width={menu.prop.type === "formula" ? 420 : 260}>
      <PropertyMenu
        key={prop.id}
        {...menu}
        inTracker={inTracker}
        access={access}
        trackerUse={tracked && <ColumnUse databaseId={data.id} prop={prop} onSetMeaning={onSetMeaning} onEnds={setInTracker} />}
      />
    </Popover>
  );
}

/** Settings of a column: name, type, type options, hide, delete. */
export function PropertyMenu({
  prop,
  properties,
  data,
  inTracker,
  trackerUse,
  access,
  onRename,
  onChangeType,
  onChangeConfig,
  onSetMeaning,
  onHide,
  onDelete,
}: {
  prop: DatabaseProperty;
  /** Every column of the database (rollups pick one of its relations). */
  properties: DatabaseProperty[];
  data: DatabaseData;
  /** What ends in its tracker without the column. Undefined: not known (yet). */
  inTracker?: string[];
  trackerUse?: ReactNode;
  /** Which column access to the rows follows, if this person is told. */
  access?: AccessSetting;
  onRename: (name: string) => void;
  onChangeType: (type: PropertyType) => void;
  onChangeConfig: (config: ChangedConfig) => void;
  onSetMeaning: (change: SetPropertyMeaning) => Promise<unknown>;
  onHide?: () => void;
  onDelete: () => void;
}) {
  const databaseId = data.id;
  const [name, setName] = useState(prop.name);
  const [buttonEditor, setButtonEditor] = useState(false);
  // The two columns of a kind of link go together.
  const otherSide = prop.config.role && properties.find((p) => p.id !== prop.id && p.id === prop.config.twinPropertyId);
  const [numberPer, setNumberPer] = useState(false);
  const givesAccess = access?.propertyId === prop.id;
  const [deletingAccess, setDeletingAccess] = useState(false);
  const numbered = prop.config.numberBy;
  // Said before the relation goes that an ID column counts by.
  const pauses = properties.some((p) => p.config.numberBy?.relationPropertyId === prop.id) ? t("numberPer.ends", { name: prop.name }) : "";
  // Options that are offered for some values of this column: said before it goes, or can't say so any more.
  const limited = properties.flatMap((p) => (p.id === prop.id ? [] : (p.config.options ?? []))).filter(({ when }) => when?.propertyId === prop.id).length;
  const limitsEnd = limited ? t("option.limitsEnd", { count: limited, name: prop.name }) : "";
  /** A question about the column, followed by what else ends with it: its settings, and the features that use it. */
  const withUse = (question: string, ...ends: string[]) => [question, ...ends, ...usesOfColumn(prop, t, inTracker)].filter(Boolean).join("\n\n");
  const commitName = () => name.trim() && name.trim() !== prop.name && onRename(name.trim());
  const isNumeric = prop.type === "number" || prop.type === "currency" || prop.type === "percent" || prop.type === "formula";
  const isCurrency = prop.type === "currency" || (prop.type === "formula" && prop.config.formulaFormat === "currency");
  const field = "w-full rounded border border-neutral-200 bg-transparent px-2 py-1 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900";

  return (
    <div className="space-y-2 p-1">
      <input
        autoFocus
        aria-label={t("property.name")}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={commitName}
        onKeyDown={(e) => e.key === "Enter" && commitName()}
        className={field}
      />
      <label className="block">
        <span className="mb-0.5 block text-xs text-neutral-500">{t("property.type")}</span>
        <select
          aria-label={t("property.type")}
          className={field}
          value={prop.type}
          disabled={prop.type === "title" || STRUCTURAL_TYPES.includes(prop.type)}
          onChange={(e) => {
            const next = e.target.value as PropertyType;
            const ends = prop.config.single ? t("property.oneEntryEnds") : "";
            const limits = hasOptions(prop.type) && hasOptions(next) ? "" : limitsEnd;
            if (confirm(withUse(t("property.confirmType", { name: prop.name, type: typeLabel(next) }), ends, limits))) onChangeType(next);
          }}
        >
          {(prop.type === "title" || STRUCTURAL_TYPES.includes(prop.type) ? [prop.type] : CREATABLE_TYPES.filter((t) => !STRUCTURAL_TYPES.includes(t))).map((t) => (
            <option key={t} value={t}>
              {typeLabel(t)}
            </option>
          ))}
        </select>
      </label>

      {prop.type === "button" && (
        <button type="button" className={`${field} text-left hover:bg-neutral-50 dark:hover:bg-neutral-800`} onClick={() => setButtonEditor(true)} data-configure-button>
          {t("button.configure")}…
        </button>
      )}
      {buttonEditor && (
        <ButtonEditor
          initial={buttonConfigSchema.safeParse(prop.config.button ?? {}).data ?? emptyButtonConfig()}
          pageId={null}
          rowDatabaseId={databaseId}
          defaultLabel={prop.name}
          onClose={() => setButtonEditor(false)}
          onSave={(button) => {
            onChangeConfig({ ...prop.config, button });
            setButtonEditor(false);
          }}
        />
      )}
      {prop.type === "formula" && <FormulaEditor prop={prop} databaseId={databaseId} properties={properties} onChange={onChangeConfig} field={field} />}
      {isCurrency && (
        <label className="block">
          <span className="mb-0.5 block text-xs text-neutral-500">{t("property.currency")}</span>
          <select className={field} value={prop.config.currency ?? "EUR"} onChange={(e) => onChangeConfig({ ...prop.config, currency: e.target.value })}>
            {CURRENCIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
      )}
      {isNumeric && (
        <label className="block">
          <span className="mb-0.5 block text-xs text-neutral-500">{prop.type === "formula" ? t("property.decimalsFormula") : t("property.decimals")}</span>
          <select
            className={field}
            value={prop.config.decimals ?? ""}
            onChange={(e) => onChangeConfig({ ...prop.config, decimals: e.target.value === "" ? undefined : Number(e.target.value) })}
          >
            <option value="">{t("property.decimalsAuto")}</option>
            {[0, 1, 2, 3, 4].map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
      )}
      {prop.type === "percent" && (
        <label className="block">
          <span className="mb-0.5 block text-xs text-neutral-500">{t("property.showAs")}</span>
          <select
            className={field}
            value={prop.config.showAs ?? "number"}
            onChange={(e) => onChangeConfig({ ...prop.config, showAs: e.target.value === "bar" ? "bar" : undefined })}
          >
            <option value="number">{t("property.showAsNumber")}</option>
            <option value="bar">{t("property.showAsBar")}</option>
          </select>
        </label>
      )}
      {prop.type === "unique_id" && (
        <button
          type="button"
          className={`${field} flex items-baseline justify-between gap-2 text-left hover:bg-neutral-50 dark:hover:bg-neutral-800`}
          onClick={() => setNumberPer(true)}
        >
          <span>{t("numberPer.title")}</span>
          <span className="truncate text-neutral-500">{numbered ? (properties.find((p) => p.id === numbered.relationPropertyId)?.name ?? "⚠") : t("numberPer.all")}</span>
        </button>
      )}
      {numberPer && (
        <NumberPer prop={prop} properties={properties} databaseId={databaseId} onSetMeaning={onSetMeaning} onClose={() => setNumberPer(false)} />
      )}
      {prop.type === "unique_id" && !numbered && (
        <label className="block">
          <span className="mb-0.5 block text-xs text-neutral-500">{t("property.prefix")}</span>
          <input
            className={field}
            defaultValue={prop.config.prefix ?? ""}
            maxLength={20}
            placeholder="TASK"
            onBlur={(e) => {
              const prefix = e.target.value.replace(/[^\p{L}\p{N}_]/gu, "").slice(0, 20);
              e.target.value = prefix;
              if (prefix !== (prop.config.prefix ?? "")) onChangeConfig({ ...prop.config, prefix: prefix || undefined });
            }}
          />
          <span className="mt-0.5 block text-xs text-neutral-500">{t("property.prefixHelp")}</span>
        </label>
      )}
      {prop.type === "relation" && <RelationInfo prop={prop} />}
      {canHoldOne(prop) && <OneEntryOnly prop={prop} pauses={pauses} onSetMeaning={onSetMeaning} />}
      {trackerUse}
      <AccessOfItems setting={access} databaseId={databaseId} prop={prop} />
      {deletingAccess && <AccessDialog databaseId={databaseId} column={prop} change="delete" onDone={onDelete} onClose={() => setDeletingAccess(false)} />}
      {prop.type === "rollup" && <RollupSettings prop={prop} properties={properties} onChange={onChangeConfig} field={field} />}
      {prop.type === "date" && (
        <label className="flex items-center gap-2 px-1">
          <input type="checkbox" checked={!!prop.config.includeTime} onChange={(e) => onChangeConfig({ ...prop.config, includeTime: e.target.checked })} />
          {t("property.includeTime")}
        </label>
      )}
      {hasOptions(prop.type) && <OptionsEditor prop={prop} data={data} onChange={onChangeConfig} />}

      <div className="border-t border-neutral-200 pt-1 dark:border-neutral-700">
        {onHide && (
          <button onClick={onHide} className="flex w-full items-center gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <EyeOff size={14} /> {t("property.hideInView")}
          </button>
        )}
        {prop.type !== "title" && (
          <button
            onClick={() => {
              const ends = otherSide ? t("linkKinds.deletedWith", { name: otherSide.name }) : pauses;
              if (!confirm(withUse(t("property.confirmDelete", { name: prop.name }), ends, limitsEnd, givesAccess ? t("itemAccess.ends") : ""))) return;
              // Who that is, for whoever may know it.
              if (givesAccess && access.columns) setDeletingAccess(true);
              else onDelete();
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-red-600 hover:bg-red-50 dark:hover:bg-red-950"
          >
            <Trash2 size={14} /> {t("property.delete")}
          </button>
        )}
      </div>
    </div>
  );
}

/** "One entry only", for people and relations. Turning it on names the rows that have more, and asks what to do with them. */
function OneEntryOnly({ prop, pauses, onSetMeaning }: { prop: DatabaseProperty; pauses: string; onSetMeaning: (change: SetPropertyMeaning) => Promise<unknown> }) {
  const [several, setSeveral] = useState<SeveralEntries | null>(null);
  const [busy, setBusy] = useState(false);
  const change = async (input: SetPropertyMeaning) => {
    setBusy(true);
    setSeveral(null);
    try {
      await onSetMeaning(input);
    } catch (err) {
      if (err instanceof ApiError && err.code === "several_entries" && err.data) setSeveral(err.data as SeveralEntries);
      else toastError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2 px-1">
        <input type="checkbox" checked={!!prop.config.single} disabled={busy} onChange={(e) => (e.target.checked || !pauses || confirm(pauses)) && void change({ single: e.target.checked })} />
        {t("property.oneEntry")}
      </label>
      {prop.config.single && <p className="px-1 text-xs text-neutral-500">{t("property.oneEntryHelp")}</p>}
      {several && (
        <div role="alert" className="space-y-1 rounded border border-neutral-200 p-2 text-xs dark:border-neutral-700">
          <p>{t("error.severalEntries", { name: prop.name, count: several.total })}</p>
          <ul className="max-h-40 overflow-y-auto">
            {several.rows.map((row) => (
              <li key={row.id} className="flex items-baseline justify-between gap-2 py-0.5">
                <span className="truncate">
                  {row.trashed ? (
                    pageTitle(row.title)
                  ) : (
                    <Link to={`/page/${row.id}`} className="underline">
                      {pageTitle(row.title)}
                    </Link>
                  )}
                  {(row.template || row.trashed) && (
                    <span className="text-neutral-500"> ({[row.template && t("template.mark"), row.trashed && t("trash.title")].filter(Boolean).join(", ")})</span>
                  )}
                </span>
                <span className="shrink-0 text-neutral-500">{row.entries}</span>
              </li>
            ))}
          </ul>
          {several.total > several.rows.length && <p>{t("property.oneEntryMore", { count: several.total - several.rows.length })}</p>}
          <div className="flex flex-wrap gap-1 pt-1">
            <button
              type="button"
              onClick={() => void change({ single: true, keep: "first" })}
              className="rounded bg-neutral-900 px-2 py-1 text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900"
            >
              {t("property.oneEntryKeepFirst")}
            </button>
            <button type="button" onClick={() => setSeveral(null)} className="rounded px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Options of a select, multi-select or status column: color, name, delete; a status's by category. */
function OptionsEditor({ prop, data, onChange }: { prop: DatabaseProperty; data: DatabaseData; onChange: (config: ChangedConfig) => void }) {
  // Those of the same name next to each other: what they are offered for tells them apart.
  const options = sideBySide(prop.config.options ?? []);
  const status = prop.type === "status";
  const set = (next: OptionInput[]) => onChange({ ...prop.config, options: next });
  const stored = prop.config.options ?? [];
  const patch = (id: string, change: Partial<OptionInput>) => set(stored.map((x) => (x.id === id ? { ...x, ...change } : x)));
  // Stays while the last condition is taken off and another one chosen.
  const [chosen, setChosen] = useState(() => controllingColumn(prop, data.properties));
  const by = controllingColumn(prop, data.properties) ?? chosen;
  const line = (o: SelectOption) => (
    <div key={o.id} className="flex items-center gap-1">
      <select
        aria-label={t("option.colorOf", { name: o.name })}
        value={o.color}
        onChange={(e) => patch(o.id, { color: e.target.value as OptionColor })}
        className={`w-20 shrink-0 rounded px-1 py-0.5 text-xs ${OPTION_CLASSES[o.color]}`}
      >
        {OPTION_COLORS.map((c) => (
          <option key={c} value={c}>
            {colorLabel(c)}
          </option>
        ))}
      </select>
      <input
        defaultValue={o.name}
        aria-label={t("option.name")}
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v && v !== o.name) patch(o.id, { name: v });
        }}
        className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 py-0.5 hover:border-neutral-200 focus:border-neutral-400 dark:hover:border-neutral-700"
      />
      {status && (
        // A small icon over an invisible list: moves the option to another category.
        <span title={t("status.groupOf", { name: o.name })} className="relative flex shrink-0 rounded p-0.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-600 dark:hover:bg-neutral-800">
          <ArrowRightLeft size={13} />
          <select
            aria-label={t("status.groupOf", { name: o.name })}
            value={statusGroupOf(o)}
            onChange={(e) => patch(o.id, { group: e.target.value as StatusGroup })}
            className="absolute inset-0 cursor-pointer opacity-0"
          >
            {STATUS_GROUPS.map((g) => (
              <option key={g} value={g}>
                {statusGroupLabel(g)}
              </option>
            ))}
          </select>
        </span>
      )}
      <button
        title={t("option.delete")}
        className="text-neutral-400 hover:text-red-600"
        onClick={() => confirm(t("option.confirmDelete", { name: o.name })) && set(stored.filter((x) => x.id !== o.id))}
      >
        <X size={14} />
      </button>
    </div>
  );
  const row = (o: SelectOption) =>
    by ? (
      <div key={o.id}>
        {line(o)}
        <OfferedFor option={o} by={by} data={data} onChange={(when) => patch(o.id, { when })} />
      </div>
    ) : (
      line(o)
    );
  return (
    <div>
      <span className="mb-0.5 block text-xs text-neutral-500">{t("property.options")}</span>
      <div className={`${status ? "max-h-96" : "max-h-72"} space-y-1 overflow-y-auto`}>
        {status
          ? STATUS_GROUPS.map((g) => (
              <div key={g} className="space-y-1 pb-1">
                <div className="flex items-center justify-between px-1 pt-1 text-xs font-medium text-neutral-500">
                  {statusGroupLabel(g)}
                  <button
                    title={t("status.addOption")}
                    aria-label={`${t("status.addOption")} (${statusGroupLabel(g)})`}
                    className="rounded p-0.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                    onClick={() => set([...stored, newOption(t("status.newOption"), stored, g)])}
                  >
                    <Plus size={12} />
                  </button>
                </div>
                {options.filter((o) => statusGroupOf(o) === g).map(row)}
              </div>
            ))
          : options.map(row)}
        {!status && !options.length && <p className="px-1 text-xs text-neutral-500">{t("option.help")}</p>}
      </div>
      {options.length > 0 && (
        <OfferBy
          prop={prop}
          data={data}
          by={by}
          onChange={(id) => {
            setChosen(id);
            if (hasConditions(prop)) set(stored.map((option) => ({ ...option, when: null })));
          }}
        />
      )}
    </div>
  );
}

function RelationInfo({ prop }: { prop: DatabaseProperty }) {
  const target = useDatabase(prop.config.databaseId ?? "");
  return (
    <p className="px-1 text-xs text-neutral-500">
      {t("relation.linkedTo")}{" "}
      <span className="font-medium text-neutral-700 dark:text-neutral-200">{target.data ? pageTitle(target.data.title) : t("relation.unavailable")}</span>
      {prop.config.twinPropertyId ? t("relation.twoWay") : t("relation.oneWay")}
    </p>
  );
}

function RollupSettings({
  prop,
  properties,
  onChange,
  field,
}: {
  prop: DatabaseProperty;
  properties: DatabaseProperty[];
  onChange: (config: PropertyConfig) => void;
  field: string;
}) {
  const relations = properties.filter((p) => p.type === "relation");
  const relation = relations.find((p) => p.id === prop.config.relationPropertyId);
  const target = useDatabase(relation?.config.databaseId ?? "");
  const targets = (target.data?.properties ?? []).filter((p) => p.type !== "relation" && p.type !== "rollup");
  const targetProp = targets.find((p) => p.id === prop.config.targetPropertyId);
  const functions = targetProp ? ["show_original", ...calcFunctionsFor(targetProp.type)] : [];
  if (!relations.length) return <p className="px-1 text-xs text-neutral-500">{t("rollup.needsRelation")}</p>;
  return (
    <div className="space-y-2">
      <label className="block">
        <span className="mb-0.5 block text-xs text-neutral-500">{t("type.relation")}</span>
        <select
          aria-label={t("rollup.relationLabel")}
          className={field}
          value={prop.config.relationPropertyId ?? ""}
          onChange={(e) => onChange({ ...prop.config, relationPropertyId: e.target.value, targetPropertyId: undefined, rollupFunction: undefined })}
        >
          <option value="">{t("common.choose")}</option>
          {relations.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      {relation && (
        <label className="block">
          <span className="mb-0.5 block text-xs text-neutral-500">{t("rollup.property")}</span>
          <select
            aria-label={t("rollup.propertyLabel")}
            className={field}
            value={prop.config.targetPropertyId ?? ""}
            onChange={(e) => onChange({ ...prop.config, targetPropertyId: e.target.value, rollupFunction: prop.config.rollupFunction ?? "show_original" })}
          >
            <option value="">{t("common.choose")}</option>
            {targets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {targetProp && (
        <label className="block">
          <span className="mb-0.5 block text-xs text-neutral-500">{t("rollup.calc")}</span>
          <select
            aria-label={t("rollup.calcLabel")}
            className={field}
            value={prop.config.rollupFunction ?? "show_original"}
            onChange={(e) => onChange({ ...prop.config, rollupFunction: e.target.value })}
          >
            {functions.map((f) => (
              <option key={f} value={f}>
                {f === "show_original" ? t("rollup.showOriginal") : calcLabel(f as CalcFunction)}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

const FORMATS = ["number", "currency", "percent"] as const;
const builtIn = new Set(Object.keys(FUNCTIONS).map((name) => name.toLowerCase()));

/** Problem in a formula as typed, checked in the browser before saving. */
function formulaProblem(expression: string, properties: DatabaseProperty[], functions: FormulaFunctionRegistry): string | null {
  if (!expression.trim()) return null;
  try {
    const names = new Set(properties.map((p) => p.name));
    const unknown = formulaReferences(parseFormula(expression, functions)).find((n) => !names.has(n));
    return unknown ? t("formula.error.unknownColumn", { name: unknown }) : null;
  } catch (e) {
    if (e instanceof FormulaError) return e.position !== undefined ? t("formula.error.atChar", { message: e.message, position: e.position + 1 }) : e.message;
    throw e;
  }
}

function FormulaEditor({
  prop,
  databaseId,
  properties,
  onChange,
  field,
}: {
  prop: DatabaseProperty;
  databaseId: string;
  properties: DatabaseProperty[];
  onChange: (config: PropertyConfig) => void;
  field: string;
}) {
  const [expression, setExpression] = useState(prop.config.expression ?? "");
  const [help, setHelp] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const workspaceId = useContext(DatabasePluginWorkspace);
  useAppPluginsVersion();
  // Those of the app itself come first: the server refuses a plugin's of the same name.
  const added = pluginFormulas().filter((f) => !builtIn.has(f.name.toLowerCase()));
  const functions: FormulaFunctionRegistry = (name) => {
    const spec = added.find((f) => f.name.toLowerCase() === name.toLowerCase());
    if (!spec) return undefined;
    if (!pluginAvailableInWorkspace(spec.pluginId, workspaceId, databaseId)) throw new FormulaError(t("policy.pluginsOff"));
    const run = () => {
      throw new FormulaError(t("formula.error.serverOnly", { name: spec.name }));
    };
    return { name: spec.name, spec: { ...spec, run } };
  };
  const problem = formulaProblem(expression, properties, functions);
  const save = () => {
    if (!formulaProblem(expression, properties, functions)) onChange({ ...prop.config, expression });
  };
  const dirty = expression !== (prop.config.expression ?? "");
  const columns = properties.filter((p) => p.id !== prop.id);

  const insert = (text: string) => {
    const el = area.current;
    const start = el?.selectionStart ?? expression.length;
    const end = el?.selectionEnd ?? expression.length;
    setExpression(expression.slice(0, start) + text + expression.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + text.length, start + text.length);
    });
  };

  return (
    <div className="space-y-2">
      <label className="block">
        <span className="mb-0.5 block text-xs text-neutral-500">{t("type.formula")}</span>
        <textarea
          ref={area}
          aria-label={t("formula.expression")}
          value={expression}
          onChange={(e) => setExpression(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save();
          }}
          rows={3}
          spellCheck={false}
          placeholder={'prop("Montant") * 1.2'}
          className={`${field} font-mono text-xs`}
        />
      </label>
      {problem ? <p className="px-1 text-xs text-red-600 dark:text-red-400">{problem}</p> : null}
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={() => setHelp(!help)} className="text-xs text-blue-600 hover:underline dark:text-blue-400">
          {help ? t("formula.hideHelp") : t("formula.showHelp")}
        </button>
        <button
          type="button"
          disabled={!dirty || !!problem}
          onClick={save}
          className="rounded bg-neutral-900 px-3 py-1 text-xs text-white enabled:hover:bg-neutral-700 disabled:opacity-40 dark:bg-white dark:text-neutral-900"
        >
          {t("formula.save")}
        </button>
      </div>
      <div>
        <span className="mb-0.5 block text-xs text-neutral-500">{t("formula.columns")}</span>
        <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
          {columns.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => insert(`prop("${p.name}")`)}
              className="rounded bg-neutral-100 px-1.5 py-0.5 text-xs hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
            >
              {p.name}
            </button>
          ))}
        </div>
      </div>
      {help && (
        <ul className="max-h-48 space-y-1 overflow-y-auto rounded border border-neutral-200 p-2 text-xs dark:border-neutral-700">
          <li className="text-neutral-500">{t("formula.operators")}</li>
          {[...Object.entries(FUNCTIONS).map(([name, { help }]) => ({ name, help, pluginId: undefined })), ...added].map(({ name, help, pluginId }) => {
            const allowed = pluginId ? capturePluginAccess(pluginId, workspaceId, databaseId) : () => true;
            if (!allowed()) return null;
            return (
              <li key={name}>
                <button
                  type="button"
                  onClick={() => {
                    if (allowed()) insert(`${name}(`);
                  }}
                  className="text-left font-mono hover:underline"
                >
                  {help}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <label className="block">
        <span className="mb-0.5 block text-xs text-neutral-500">{t("formula.numberFormat")}</span>
        <select
          aria-label={t("formula.numberFormat")}
          className={field}
          value={prop.config.formulaFormat ?? "number"}
          onChange={(e) => {
            const formulaFormat = e.target.value as "number" | "currency" | "percent";
            onChange({ ...prop.config, formulaFormat, ...(formulaFormat === "currency" && !prop.config.currency ? { currency: "EUR", decimals: 2 } : {}) });
          }}
        >
          {FORMATS.map((f) => (
            <option key={f} value={f}>
              {typeLabel(f)}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
