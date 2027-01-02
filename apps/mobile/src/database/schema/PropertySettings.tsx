import { useEffect, useState } from "react";
import { FlatList, KeyboardAvoidingView, Modal, ScrollView, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSheetContent } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors } from "../../design/tokens";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import { CREATABLE_TYPES, emptyButtonConfig, type PropertyConfig, type PropertyType } from "../../reuse/database";
import { nativePageId } from "../../sync/native";
import type { DatabaseModel, DatabaseSelection, ViewInfo } from "../model";
import { normalizeChoice } from "../model/relationChoices";
import {
  Action,
  ChoiceField,
  Field,
  Heading,
  Note,
  SettingsGroup,
  SettingsRow,
  styles,
  SwitchRow,
  type Choice,
  type OpenPicker,
} from "../view-config/controls";
import { ColumnEditor, RollupFields, useTypeName, type ViewVisibility } from "./ColumnEditor";
import { completeRollup, uniqueName, type SchemaChoices } from "./definition";
import { FormulaEditor } from "./FormulaEditor";
import { typeLabel } from "./labels";
import { NumberPer } from "./NumberPer";
import { OptionEditor } from "./OptionEditors";
import { OptionOffers, useOffers } from "./OptionOffers";
import { optionName } from "./options";
import type { ProjectedProperty } from "./projection";
import { canConfigureProperties } from "./choices";
import { useColumns } from "./useColumns";

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  info: ViewInfo;
  online: boolean;
  send: () => void;
  visibility?: ViewVisibility;
  /** Opens one of the database's rows, after the sheet has closed. */
  openRow?: (id: string, databaseId?: string) => void;
  /** Opens on this column, as from its header, and closes from there. Without it the sheet starts with all columns. */
  column?: string;
};

/** Whether this placement can edit the database's properties from the device. */
export function canEditProperties(model: DatabaseModel, selection: DatabaseSelection, info: ViewInfo) {
  return model.supportsPropertyCommands() && canConfigureProperties(selection, info.schema);
}

/** The Properties sheet, which the database's "⋯" menu and the headers of a table open. */
export function PropertySettings({ open, onClose, ...props }: Props & { open: boolean; onClose: () => void }) {
  if (!open || !canEditProperties(props.model, props.selection, props.info)) return null;
  return <PropertySheet {...props} close={onClose} />;
}

type Screen =
  | { kind: "list" }
  /** Those that need a choice before they can be made. */
  | { kind: "relation" | "rollup" }
  | { kind: "column"; id: string; option?: string; offers?: boolean; formula?: boolean; numberPer?: boolean };
type Picker = { label: string; value: string; options: readonly Choice[]; change: (value: string) => void };
const list: Screen = { kind: "list" };
/** Show a search field once a list is longer than this, as in components.md. */
const searchThreshold = 7;

function PropertySheet({ model, selection, info, online, send, visibility, openRow, column, close }: Props & { close: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const plugins = usePluginCatalog();
  const typeName = useTypeName();
  const { columns, problem, clearProblem, create, change, move } = useColumns(model, selection, send);
  const [screen, setScreen] = useState<Screen>(column ? { kind: "column", id: column } : list);
  const [picker, setPicker] = useState<Picker>();
  const [query, setQuery] = useState("");
  const property = screen.kind === "column" ? columns?.properties.find(({ id }) => id === screen.id) : undefined;
  const option = screen.kind === "column" && screen.option ? property?.config.options?.find(({ id }) => id === screen.option) : undefined;
  const offers = useOffers(property, columns);
  const offersOf = screen.kind === "column" && screen.offers && offers.by && option?.name ? option : undefined;
  // A column that is gone leaves the list, or nothing if the sheet was opened for it.
  const gone = screen.kind === "column" && !!columns && !property;
  const first = screen.kind === "list" || gone || (screen.kind === "column" && screen.id === column && !option && !screen.formula && !screen.numberPer);
  const goneEntry = gone && screen.id === column;
  useEffect(() => {
    if (goneEntry) close();
  }, [goneEntry]);
  useRelatedColumns(model, columns?.choices, online);

  /** A view's settings can name a column only once the server has it. */
  const onServer = (id: string) => info.schema.properties.some((entry: ProjectedProperty) => entry.id === id && !entry.pending);

  const show = (next: Screen) => {
    clearProblem();
    setScreen(next);
  };
  const openPicker: OpenPicker = (label, value, options, change) => {
    setQuery("");
    setPicker({ label, value, options, change });
  };
  const back = () => {
    if (picker) setPicker(undefined);
    else if (screen.kind === "column" && offersOf) show({ kind: "column", id: screen.id, option: offersOf.id });
    else if (screen.kind === "column" && property && (option || screen.formula || screen.numberPer)) show({ kind: "column", id: screen.id });
    else if (first) close();
    else show(list);
  };
  const make = async (type: PropertyType, name: string, config: PropertyConfig = {}, twoWay?: boolean) => {
    const id = nativePageId();
    const made = await create(id, ({ properties }) => ({ type, name: uniqueName(properties, name), config, ...(twoWay && { twoWay }) }));
    // A formula is written first, as on the web.
    if (made) show({ kind: "column", id, formula: type === "formula" });
  };
  const addColumn = (type: PropertyType) => {
    if (type === "relation" || type === "rollup") show({ kind: type });
    else void make(type, typeLabel(type, t), type === "button" ? { button: emptyButtonConfig() } : {});
  };
  const pluginTypes = plugins?.flatMap(({ id, enabled, propertyTypes = [] }) => (enabled ? propertyTypes.map((type) => ({ ...type, plugin: id })) : [])) ?? [];
  const types = CREATABLE_TYPES.filter((type) => type !== "plugin");

  const heading =
    picker?.label ??
    (option
      ? offersOf
        ? t("option.offeredForLabel", { name: offersOf.name })
        : optionName(option, t)
      : property
        ? property.name
        : t(screen.kind === "relation" ? "type.relation" : screen.kind === "rollup" ? "type.rollup" : "row.properties"));
  const needle = normalizeChoice(query.trim());
  const found = picker?.options.filter(({ label }) => normalizeChoice(label).includes(needle));
  return (
    <Modal visible animationType="slide" presentationStyle="formSheet" onRequestClose={back}>
      <SafeAreaView style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
        <NativeSheetContent
          style={styles.sheet}
          prefersLargeDetent={fontScale >= 1.6}
          acceptsSubmit={false}
          onSheetCommand={({ nativeEvent }) => nativeEvent.command !== "submit" && back()}
          onAccessibilityEscape={back}
        >
          <View style={styles.header}>
            <Action label={t(picker || !first ? "common.back" : "common.close")} press={back} />
            <Heading>{heading}</Heading>
          </View>
          {picker && (
            <>
              {picker.options.length > searchThreshold && (
                <View style={styles.content}>
                  <Field label={t("search.button")} value={query} onChangeText={setQuery} autoCorrect={false} />
                </View>
              )}
              <FlatList
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={styles.content}
                data={found}
                keyExtractor={({ id }) => id}
                renderItem={({ item: { id, label } }) => (
                  <Action
                    label={label}
                    selected={id === picker.value}
                    press={() => {
                      setPicker(undefined);
                      picker.change(id);
                    }}
                  />
                )}
              />
            </>
          )}
          {offersOf && property && columns && (
            <View style={styles.sheet}>
              {problem && (
                <View style={styles.content}>
                  <Note alert>{t(problem)}</Note>
                </View>
              )}
              <OptionOffers
                key={offersOf.id}
                model={model}
                databaseId={selection.databaseId}
                online={online}
                option={offersOf}
                by={offers.by!}
                columns={columns}
                change={(make) => change(property.id, make)}
              />
            </View>
          )}
          <KeyboardAvoidingView behavior="padding" style={picker || offersOf ? { display: "none" } : styles.sheet}>
            <ScrollView
              accessibilityElementsHidden={!!picker || !!offersOf}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              contentContainerStyle={styles.content}
            >
              {problem && <Note alert>{t(problem)}</Note>}
              {columns === undefined ? (
                <Note>{t("common.loading")}</Note>
              ) : columns === null ? (
                <Note alert>{t("mobileProperty.unavailable")}</Note>
              ) : screen.kind === "relation" ? (
                <NewRelation
                  databaseId={selection.databaseId}
                  title={info.schema.database?.title}
                  choices={columns.choices}
                  open={openPicker}
                  create={(database, twoWay) => void make("relation", database.title || t("common.untitled"), { databaseId: database.id }, twoWay)}
                />
              ) : screen.kind === "rollup" ? (
                <NewRollup choices={columns.choices} open={openPicker} create={(config) => void make("rollup", t("type.rollup"), config)} />
              ) : property && screen.kind === "column" ? (
                option ? (
                  <OptionEditor
                    key={option.id}
                    property={property}
                    option={option}
                    change={(make) => change(property.id, make)}
                    open={openPicker}
                    close={() => show({ kind: "column", id: property.id })}
                    offeredFor={offers.offeredFor}
                    openOffers={() => show({ kind: "column", id: property.id, option: option.id, offers: true })}
                  />
                ) : screen.formula && property.type === "formula" ? (
                  <FormulaEditor
                    key={property.id}
                    model={model}
                    selection={selection}
                    property={property}
                    properties={columns.properties}
                    change={(make) => change(property.id, make)}
                    close={() => setScreen((now) => (now === screen ? { kind: "column", id: property.id } : now))}
                  />
                ) : screen.numberPer && property.type === "unique_id" ? (
                  <NumberPer
                    key={property.id}
                    model={model}
                    selection={selection}
                    property={property}
                    columns={columns}
                    online={online}
                    open={openPicker}
                    openRow={
                      openRow &&
                      ((id, databaseId) => {
                        close();
                        openRow(id, databaseId);
                      })
                    }
                    send={send}
                    close={() => setScreen((now) => (now === screen ? { kind: "column", id: property.id } : now))}
                  />
                ) : (
                  <ColumnEditor
                    key={property.id}
                    model={model}
                    selection={selection}
                    property={property}
                    columns={columns}
                    change={(make) => change(property.id, make)}
                    move={(step) => void move(property.id, step)}
                    visibility={onServer(property.id) ? visibility : undefined}
                    openRow={
                      openRow &&
                      ((id) => {
                        close();
                        openRow(id);
                      })
                    }
                    open={openPicker}
                    openFormula={() => show({ kind: "column", id: property.id, formula: true })}
                    openNumberPer={() => show({ kind: "column", id: property.id, numberPer: true })}
                    openOption={(option) => show({ kind: "column", id: property.id, option })}
                    offers={offers}
                  />
                )
              ) : (
                <>
                  <SettingsGroup>
                    {columns.properties.map((entry, index, all) => (
                      <SettingsRow
                        key={entry.id}
                        label={entry.name || t("common.untitled")}
                        value={typeName(entry)}
                        press={() => show({ kind: "column", id: entry.id })}
                        last={index === all.length - 1}
                      />
                    ))}
                  </SettingsGroup>
                  {columns.canCreate ? (
                    <SettingsGroup title={t("table.addProperty")}>
                      {types.map((type, index) => (
                        <SettingsRow
                          key={type}
                          label={typeLabel(type, t)}
                          chevron={type === "relation" || type === "rollup"}
                          press={() => addColumn(type)}
                          last={!pluginTypes.length && index === types.length - 1}
                        />
                      ))}
                      {pluginTypes.map(({ plugin, id, name, icon }, index) => (
                        <SettingsRow
                          key={plugin + "." + id}
                          label={[icon, name].filter(Boolean).join(" ")}
                          chevron={false}
                          press={() => void make("plugin", name, { plugin: { id: plugin, type: id } })}
                          last={index === pluginTypes.length - 1}
                        />
                      ))}
                    </SettingsGroup>
                  ) : (
                    <Note>{t("mobileForm.limit")}</Note>
                  )}
                </>
              )}
            </ScrollView>
          </KeyboardAvoidingView>
        </NativeSheetContent>
      </SafeAreaView>
    </Modal>
  );
}

function NewRelation({
  databaseId,
  title,
  choices,
  open,
  create,
}: {
  databaseId: string;
  title?: string;
  choices: SchemaChoices;
  open: OpenPicker;
  create: (database: SchemaChoices["databases"][number], twoWay: boolean) => void;
}) {
  const { t } = useAccountPresentation();
  const [picked, setPicked] = useState("");
  const [wanted, setTwoWay] = useState(true);
  if (!choices.databases.length) return <Note>{t("relation.none")}</Note>;
  const database = choices.databases.find(({ id }) => id === picked);
  // The other side is a new column there, which takes the right to change that database.
  const twoWay = wanted && !!database?.twoWay;
  const name = (entry: { id: string; title: string }) =>
    (entry.title || t("common.untitled")) + (entry.id === databaseId ? ` (${t("relation.thisDatabase")})` : "");
  return (
    <>
      <ChoiceField
        label={t("relation.which")}
        value={picked}
        open={open}
        options={choices.databases.map((entry) => ({ id: entry.id, label: name(entry) }))}
        change={setPicked}
      />
      {database && (
        <>
          <SettingsGroup>
            <SwitchRow
              label={`${t("relation.alsoShowIn")} ${database.id === databaseId ? t("relation.thisDatabase") : database.title || t("common.untitled")}`}
              value={twoWay}
              disabled={!database.twoWay}
              change={setTwoWay}
              last
            />
          </SettingsGroup>
          <Note>{t("relation.twoWayHelp", { name: title || t("common.untitled") })}</Note>
          <Action label={t("relation.create")} press={() => create(database, twoWay)} />
        </>
      )}
    </>
  );
}

function NewRollup({ choices, open, create }: { choices: SchemaChoices; open: OpenPicker; create: (config: PropertyConfig) => void }) {
  const { t } = useAccountPresentation();
  const [config, setConfig] = useState<PropertyConfig>({});
  return (
    <>
      <RollupFields config={config} choices={choices} open={open} save={setConfig} />
      {completeRollup(config) && <Action label={t("common.create")} press={() => create(config)} />}
    </>
  );
}

/** What a rollup can read stands in the related databases. Those this iPad doesn't have are fetched while the sheet is open. */
function useRelatedColumns(model: DatabaseModel, choices: SchemaChoices | undefined, online: boolean) {
  const missing = [...new Set(choices?.relations.flatMap(({ property, targets }) => (targets.length ? [] : [property.config.databaseId!])))].sort().join();
  useEffect(() => {
    if (!missing || !online) return;
    let open = true;
    const releases: (() => void)[] = [];
    void (async () => {
      for (const databaseId of missing.split(",")) {
        const release = await model.retainForViewing({ databaseId });
        if (!open) return release();
        releases.push(release);
        await model.refreshForViewing({ databaseId });
      }
    })().catch(() => undefined);
    return () => {
      open = false;
      for (const release of releases) release();
    };
  }, [missing, model, online]);
}
