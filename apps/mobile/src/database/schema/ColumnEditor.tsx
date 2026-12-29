import { useEffect, useState, type ReactNode } from "react";
import { Alert, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import { canHoldOne, CURRENCIES, hasOptions, type DatabaseProperty, type PropertyConfig, type SeveralEntries } from "../../reuse/database";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { Action, ChoiceField, Note, SavedField, SettingsGroup, SettingsRow, styles, SwitchRow, type OpenPicker } from "../view-config/controls";
import { canRetype, completeRollup, convertibleTypes, PropertyEditError, rollupFunctions, type SchemaChoices } from "./definition";
import { severalEntriesTitle, typeLabel, withUse } from "./labels";
import { OptionList } from "./OptionEditors";
import { OfferBy, type Offers } from "./OptionOffers";
import type { ChangeColumn, Columns } from "./useColumns";

/** The type as listed: a plugin's column goes by the name the plugin gives it. */
export function useTypeName() {
  const { t } = useAccountPresentation();
  const plugins = usePluginCatalog();
  return ({ type, config }: Pick<DatabaseProperty, "type" | "config">) => {
    const plugin = type === "plugin" ? plugins?.find(({ id }) => id === config.plugin?.id) : undefined;
    return plugin?.propertyTypes?.find(({ id }) => id === config.plugin?.type)?.name ?? plugin?.name ?? typeLabel(type, t);
  };
}

/** The settings with some changed. One set to undefined is taken away. */
export const withSettings = (config: PropertyConfig, patch: Partial<PropertyConfig>) =>
  Object.fromEntries(Object.entries({ ...config, ...patch }).filter(([, value]) => value !== undefined)) as PropertyConfig;

/** A column's place in the view that is on screen. */
export type ViewVisibility = { hidden: (propertyId: string) => boolean; setHidden: (propertyId: string, hidden: boolean) => Promise<void> };

export function ColumnEditor({
  model,
  selection,
  property,
  columns: { properties, retyped, choices },
  change,
  move,
  visibility,
  openRow,
  open,
  openFormula,
  openNumberPer,
  openOption,
  offers,
}: {
  model: DatabaseModel;
  selection: DatabaseSelection;
  property: DatabaseProperty;
  columns: Columns;
  change: ChangeColumn;
  move: (step: 1 | -1) => void;
  visibility?: ViewVisibility;
  openRow?: (id: string) => void;
  open: OpenPicker;
  openFormula: () => void;
  openNumberPer: () => void;
  openOption: (id: string) => void;
  offers: Offers;
}) {
  const { t } = useAccountPresentation();
  const typeName = useTypeName();
  const { id, name, type, config } = property;
  const at = properties.indexOf(property);
  // Said before the relation goes that an ID column counts by.
  const pauses = properties.some((other) => other.config.numberBy?.relationPropertyId === id) ? t("numberPer.ends", { name }) : "";
  // Said before the column goes that options of others depend on.
  const limited = properties.flatMap((other) => (other.id === id ? [] : (other.config.options ?? []))).filter(({ when }) => when?.propertyId === id).length;
  const limitsEnd = limited ? t("option.limitsEnd", { count: limited, name }) : "";
  const set = (patch: Partial<PropertyConfig>) =>
    void change((current) => {
      if (current.type !== type) throw new PropertyEditError("changed", "The type of the property changed.");
      return { kind: "update", expected: current, config: withSettings(current.config, patch) };
    });

  function chooseType(next: string) {
    const chosen = convertibleTypes.find((entry) => entry === next);
    if (!chosen || chosen === type) return;
    const question = t("property.confirmType", { name, type: typeLabel(chosen, t) });
    Alert.alert(
      t("property.type"),
      withUse(property, question, t, config.single ? t("property.oneEntryEnds") : "", hasOptions(type) && hasOptions(chosen) ? "" : limitsEnd),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: typeLabel(chosen, t),
          onPress: () =>
            void change((current) => {
              if (current.type !== type) throw new PropertyEditError("changed", "The type of the property changed.");
              return { kind: "update", expected: current, type: chosen };
            }),
        },
      ],
    );
  }
  // The two columns of a kind of link go together.
  const otherSide = config.role && properties.find((p) => p.id !== id && p.id === config.twinPropertyId);
  const remove = () =>
    Alert.alert(
      t("property.delete"),
      withUse(property, t("property.confirmDelete", { name }), t, otherSide ? t("linkKinds.deletedWith", { name: otherSide.name }) : pauses, limitsEnd),
      [
        { text: t("common.cancel"), style: "cancel" },
        { text: t("common.delete"), style: "destructive", onPress: () => void change((current) => ({ kind: "delete", expected: current })) },
      ],
    );

  return (
    <>
      <SavedField
        label={t("property.name")}
        value={name}
        maxLength={100}
        clean={(text) => text.trim() || name}
        save={(text, before) =>
          change((current) => {
            if (current.name !== before) throw new PropertyEditError("changed", "The name of the property changed.");
            return { kind: "update", expected: current, name: text };
          })
        }
      />
      {canRetype(property) ? (
        <ChoiceField
          label={t("property.type")}
          value={type}
          open={open}
          options={convertibleTypes.map((entry) => ({ id: entry, label: typeLabel(entry, t) }))}
          change={chooseType}
        />
      ) : (
        <SettingsGroup>
          <SettingsRow label={t("property.type")} value={typeName(property)} last />
        </SettingsGroup>
      )}
      {retyped.has(id) ? (
        <Note>{t("mobileProperty.typeWaits")}</Note>
      ) : (
        <>
          {type === "button" && <Note>{t("mobileProperty.buttonHelp")}</Note>}
          {type === "formula" && (
            <SettingsGroup>
              <SettingsRow label={t("type.formula")} value={config.expression} press={openFormula} last />
            </SettingsGroup>
          )}
          <NumberSettings property={property} set={set} open={open} />
          {type === "unique_id" && model.numbering.supported() && (
            <SettingsGroup>
              <SettingsRow
                label={t("numberPer.title")}
                value={
                  config.numberBy
                    ? (properties.find(({ id }) => id === config.numberBy!.relationPropertyId)?.name ?? t("relation.unavailable"))
                    : t("numberPer.all")
                }
                press={openNumberPer}
                last
              />
            </SettingsGroup>
          )}
          {type === "unique_id" && !config.numberBy && (
            <View style={styles.field}>
              <SavedField
                label={t("property.prefix")}
                value={config.prefix ?? ""}
                maxLength={20}
                placeholder="TASK"
                autoCorrect={false}
                autoCapitalize="characters"
                clean={(text) => text.replace(/[^\p{L}\p{N}_]/gu, "").slice(0, 20)}
                save={(prefix, before) =>
                  change((current) => {
                    if ((current.config.prefix ?? "") !== before) throw new PropertyEditError("changed", "The prefix changed.");
                    return { kind: "update", expected: current, config: withSettings(current.config, { prefix: prefix || undefined }) };
                  })
                }
              />
              <Note>{t("property.prefixHelp")}</Note>
            </View>
          )}
          {type === "relation" && <RelationInfo config={config} choices={choices} />}
          {canHoldOne(property) && <OneEntryOnly {...{ model, selection, property, pauses, change, openRow }} />}
          {type === "rollup" && <RollupFields config={config} choices={choices} open={open} save={(next) => set(next)} />}
          {type === "date" && (
            <SettingsGroup>
              <SwitchRow label={t("property.includeTime")} value={!!config.includeTime} change={(includeTime) => set({ includeTime })} last />
            </SettingsGroup>
          )}
          {hasOptions(type) && (
            <>
              <OptionList property={property} change={change} openOption={openOption} offeredFor={offers.offeredFor} />
              <OfferBy {...{ property, properties, offers, open, change }} />
            </>
          )}
        </>
      )}
      <SettingsGroup title={t("mobileProperty.position")}>
        <SettingsRow label={t("button.moveUp")} chevron={false} disabled={at <= 0} press={() => move(-1)} />
        <SettingsRow label={t("button.moveDown")} chevron={false} disabled={at >= properties.length - 1} press={() => move(1)} last />
      </SettingsGroup>
      {visibility && type !== "title" && (
        <SettingsGroup>
          <SwitchRow label={t("property.hideInView")} value={visibility.hidden(id)} change={(hidden) => void visibility.setHidden(id, hidden)} last />
        </SettingsGroup>
      )}
      {type !== "title" && (
        <SettingsGroup>
          <SettingsRow label={t("property.delete")} chevron={false} destructive press={remove} last />
        </SettingsGroup>
      )}
    </>
  );
}

function NumberSettings({
  property: { type, config },
  set,
  open,
}: {
  property: DatabaseProperty;
  set: (patch: Partial<PropertyConfig>) => void;
  open: OpenPicker;
}) {
  const { t } = useAccountPresentation();
  const formula = type === "formula";
  if (!formula && type !== "number" && type !== "currency" && type !== "percent") return null;
  const format = config.formulaFormat ?? "number";
  const currency = config.currency ?? "EUR";
  return (
    <>
      {formula && (
        <ChoiceField
          label={t("formula.numberFormat")}
          value={format}
          open={open}
          options={(["number", "currency", "percent"] as const).map((id) => ({ id, label: typeLabel(id, t) }))}
          change={(next) =>
            set({
              formulaFormat: next as PropertyConfig["formulaFormat"],
              ...(next === "currency" && !config.currency && { currency: "EUR", decimals: 2 }),
            })
          }
        />
      )}
      {(type === "currency" || (formula && format === "currency")) && (
        <ChoiceField
          label={t("property.currency")}
          value={currency}
          open={open}
          options={[...new Set([...CURRENCIES, currency])].map((id) => ({ id, label: id }))}
          change={(next) => set({ currency: next })}
        />
      )}
      <ChoiceField
        label={t(formula ? "property.decimalsFormula" : "property.decimals")}
        value={config.decimals === undefined ? "" : String(config.decimals)}
        open={open}
        options={[{ id: "", label: t("property.decimalsAuto") }, ...["0", "1", "2", "3", "4"].map((id) => ({ id, label: id }))]}
        change={(next) => set({ decimals: next === "" ? undefined : Number(next) })}
      />
      {type === "percent" && (
        <ChoiceField
          label={t("property.showAs")}
          value={config.showAs ?? "number"}
          open={open}
          options={[
            { id: "number", label: t("property.showAsNumber") },
            { id: "bar", label: t("property.showAsBar") },
          ]}
          change={(next) => set({ showAs: next === "bar" ? "bar" : undefined })}
        />
      )}
    </>
  );
}

function RelationInfo({ config, choices }: { config: PropertyConfig; choices: SchemaChoices }) {
  const { t } = useAccountPresentation();
  const target = choices.databases.find(({ id }) => id === config.databaseId);
  const title = target ? target.title || t("common.untitled") : t("relation.unavailable");
  return <Note>{t("relation.linkedTo") + " " + title + t(config.twinPropertyId ? "relation.twoWay" : "relation.oneWay")}</Note>;
}

/** Which relation a rollup follows, what it reads there and what it makes of it. Saved once all three are chosen. */
export function RollupFields({
  config,
  choices,
  open,
  save,
}: {
  config: PropertyConfig;
  choices: SchemaChoices;
  open: OpenPicker;
  save: (config: PropertyConfig) => void;
}) {
  const { t } = useAccountPresentation();
  const stored = { relationPropertyId: config.relationPropertyId, targetPropertyId: config.targetPropertyId, rollupFunction: config.rollupFunction };
  const [draft, setDraft] = useState<typeof stored>();
  const { relationPropertyId, targetPropertyId, rollupFunction } = draft ?? stored;
  const kept = JSON.stringify(stored);
  useEffect(() => setDraft(undefined), [kept]);
  if (!choices.relations.length) return <Note>{t("rollup.needsRelation")}</Note>;
  const relation = choices.relations.find(({ property }) => property.id === relationPropertyId);
  const target = relation?.targets.find(({ id }) => id === targetPropertyId);
  const choose = (next: typeof stored) => {
    setDraft(next);
    if (completeRollup(next)) save(next);
  };
  return (
    <>
      <ChoiceField
        label={t("rollup.relationLabel")}
        value={relation ? relation.property.id : ""}
        open={open}
        options={choices.relations.map(({ property }) => ({ id: property.id, label: property.name }))}
        change={(id) => {
          if (id !== relationPropertyId) choose({ relationPropertyId: id, targetPropertyId: undefined, rollupFunction: undefined });
        }}
      />
      {relation && !relation.targets.length && <Note>{t("mobileSidebar.notDownloaded")}</Note>}
      {!!relation?.targets.length && (
        <ChoiceField
          label={t("rollup.propertyLabel")}
          value={target?.id ?? ""}
          open={open}
          options={relation.targets.map(({ id, name }) => ({ id, label: name }))}
          change={(id) => {
            const next = relation.targets.find((property) => property.id === id)!;
            // Another column keeps the calculation if it can be made there too.
            const keeps = rollupFunctions(next).some((fn) => fn === rollupFunction);
            choose({ relationPropertyId, targetPropertyId: id, rollupFunction: keeps ? rollupFunction : "show_original" });
          }}
        />
      )}
      {target && (
        <ChoiceField
          label={t("rollup.calcLabel")}
          value={rollupFunction ?? "show_original"}
          open={open}
          options={rollupFunctions(target).map((id) => ({ id, label: t(id === "show_original" ? "rollup.showOriginal" : `calc.${id}`) }))}
          change={(id) => choose({ relationPropertyId, targetPropertyId, rollupFunction: id })}
        />
      )}
    </>
  );
}

/** The rows with more than one entry, each a link to the row, with what is to be done about them. */
export function SeveralEntriesList({
  name,
  several,
  openRow,
  children,
}: {
  name: string;
  several: SeveralEntries;
  openRow?: (id: string) => void;
  children?: ReactNode;
}) {
  const { t } = useAccountPresentation();
  const { total, rows } = several;
  return (
    <View style={styles.field}>
      <Note alert>{t("error.severalEntries", { name, count: total })}</Note>
      <SettingsGroup>
        {rows.map((row, index) => (
          <SettingsRow
            key={row.id}
            label={severalEntriesTitle(row, t)}
            value={String(row.entries)}
            press={openRow && !row.trashed ? () => openRow(row.id) : undefined}
            last={index === rows.length - 1}
          />
        ))}
      </SettingsGroup>
      {total > rows.length && <Note>{t("property.oneEntryMore", { count: total - rows.length })}</Note>}
      {children}
    </View>
  );
}

/**
 * "One entry only", for people and relations. Turning it on names the rows that have more, as this iPad has them, and
 * asks what to do. The server looks again, at templates and the trash too, and names those it finds in "Changes not sent".
 */
function OneEntryOnly({
  model,
  selection,
  property,
  pauses,
  change,
  openRow,
}: {
  model: DatabaseModel;
  selection: DatabaseSelection;
  property: DatabaseProperty;
  /** What ends without the limit, asked about first. */
  pauses: string;
  change: ChangeColumn;
  openRow?: (id: string) => void;
}) {
  const { t } = useAccountPresentation();
  const [several, setSeveral] = useState<SeveralEntries>();
  const [busy, setBusy] = useState(false);
  const { id, name, config } = property;
  const apply = async (single: boolean, keep?: "first") => {
    setBusy(true);
    setSeveral(undefined);
    const found = single && !keep ? await model.readSeveralEntries(selection, id).catch(() => undefined) : undefined;
    if (found) setSeveral(found);
    else await change((current) => ({ kind: "meaning", expected: current, change: { single, ...(keep && { keep }) } }));
    setBusy(false);
  };
  const choose = (single: boolean) => {
    if (single || !pauses) return void apply(single);
    Alert.alert(t("property.oneEntry"), pauses, [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("twoFactor.disable"), onPress: () => void apply(false) },
    ]);
  };
  return (
    <View style={styles.field}>
      <SettingsGroup>
        <SwitchRow label={t("property.oneEntry")} value={!!config.single} disabled={busy} change={choose} last />
      </SettingsGroup>
      {config.single && <Note>{t("property.oneEntryHelp")}</Note>}
      {several && (
        <SeveralEntriesList name={name} several={several} openRow={openRow}>
          <View style={styles.row}>
            <Action label={t("property.oneEntryKeepFirst")} press={() => void apply(true, "first")} />
            <Action label={t("common.cancel")} press={() => setSeveral(undefined)} />
          </View>
        </SeveralEntriesList>
      )}
    </View>
  );
}
