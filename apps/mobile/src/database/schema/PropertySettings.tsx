import { useCallback, useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, space } from "../../design/tokens";
import { type DatabaseProperty, type MessageKey, type PropertyConfig } from "../../reuse/database";
import { nativePageId } from "../../sync/native";
import type { RevisionObservation } from "../../sync/types";
import { ChoiceRow, EditorButton, EditorInput, EditorText } from "../cells/advanced/controls";
import { DraftRefusal, useCellDraftEditor } from "../cells/core/useCellDraftEditor";
import type { DatabaseModel, DatabaseSelection, ViewInfo } from "../model";
import { DatabaseKeys, type GridKeysHandle } from "../table/DatabaseKeys";
import { SettingsGroup, SettingsRow } from "../view-config/controls";
import { parsePropertyInput, rollupFunctions, schemaTypes, type SchemaChoices, type SchemaType } from "./definition";

const formatLabel = { number: "type.number", currency: "type.currency", percent: "type.percent" } as const;
const typeLabel = { formula: "type.formula", relation: "type.relation", rollup: "type.rollup" } as const;

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  info: ViewInfo;
  online: boolean;
  send: () => void;
};

type Edit = { id: string; type: SchemaType; name: string; existing?: DatabaseProperty; base?: RevisionObservation };

/** Whether this placement can edit the database's properties from the device. */
export function canEditProperties(model: DatabaseModel, selection: DatabaseSelection, info: ViewInfo) {
  return model.supportsPropertyCommands() && !selection.rowId && !selection.owner && info.canEditCells && !info.schema.database?.locked;
}

/** The Properties sheet. With `onClose`, the parent opens it (from the database's "⋯" menu) and no button shows. */
export function PropertySettings({ model, selection, info, online, send, open, onClose }: Props & { open?: boolean; onClose?: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const [own, setOwn] = useState(false);
  const shown = onClose ? !!open : own;
  const show = (next: boolean) => {
    if (!onClose) setOwn(next);
    else if (!next) onClose();
  };
  const [choices, setChoices] = useState<SchemaChoices>();
  const [edit, setEdit] = useState<Edit>();
  const active = useRef(false);

  useEffect(() => {
    if (!shown) return;
    let current = true;
    active.current = true;
    let newest = 0;
    function load() {
      const request = ++newest;
      void model
        .schemaChoices(selection)
        .then((next) => {
          if (current && request === newest) setChoices(next);
        })
        .catch(() => {
          if (current && request === newest) setChoices(undefined);
        });
    }
    load();
    const unsubscribe = model.subscribeRelationChoices(() => {
      setChoices(undefined);
      load();
    });
    return () => {
      current = false;
      active.current = false;
      unsubscribe();
    };
  }, [model, selection, info.schema, shown]);

  function begin(type: SchemaType, existing?: DatabaseProperty) {
    const next = { id: existing?.id ?? nativePageId(), type, name: existing?.name ?? t(typeLabel[type]), existing };
    setEdit(next);
    if (existing && online) {
      void model
        .schemaRevision(selection, existing)
        .then((base) => {
          if (active.current) setEdit((current) => (current === next ? { ...current, base } : current));
        })
        .catch(() => undefined);
    }
  }

  const live = info.schema.properties.find((property) => property.id === edit?.id);
  if (!canEditProperties(model, selection, info)) return null;
  return (
    <>
      {!onClose && <EditorButton label={t("row.properties")} onPress={() => show(true)} />}
      {shown && (
        <Modal visible presentationStyle="formSheet" onRequestClose={() => show(false)}>
          <SafeAreaView
            style={[styles.page, { backgroundColor: colors.background[scheme] }]}
            accessibilityViewIsModal
            onAccessibilityEscape={() => show(false)}
          >
            {edit ? (
              <PropertyEditor key={edit.id} {...{ model, selection, info, edit, live, choices, online, send }} close={() => setEdit(undefined)} />
            ) : (
              <>
                <ScrollView contentContainerStyle={styles.content}>
                  <EditorText>{t("row.properties")}</EditorText>
                  {/* Every property, as on the web. Formula, relation and rollup settings can be edited here. */}
                  <SettingsGroup>
                    {info.schema.properties.map((property, index, all) => {
                      const type = schemaTypes.find((entry) => entry === property.type);
                      return (
                        <SettingsRow
                          key={property.id}
                          label={property.name || t("common.untitled")}
                          value={t(`type.${property.type}` as MessageKey)}
                          press={type && choices ? () => begin(type, property) : undefined}
                          last={index === all.length - 1}
                        />
                      );
                    })}
                  </SettingsGroup>
                  {choices && (
                    <SettingsGroup title={t("table.addProperty")}>
                      {schemaTypes.map((type, index) => (
                        <SettingsRow key={type} label={t(typeLabel[type])} press={() => begin(type)} last={index === schemaTypes.length - 1} />
                      ))}
                    </SettingsGroup>
                  )}
                </ScrollView>
                <EditorButton label={t("common.close")} onPress={() => show(false)} />
              </>
            )}
          </SafeAreaView>
        </Modal>
      )}
    </>
  );
}

type Draft = { name: string; type: SchemaType; config: PropertyConfig; twoWay?: boolean };

function PropertyEditor({
  model,
  selection,
  info,
  edit,
  live,
  choices,
  close,
  online,
  send,
}: Props & {
  edit: Edit;
  live?: DatabaseProperty;
  choices?: SchemaChoices;
  close: () => void;
}) {
  const { t } = useAccountPresentation();
  const { type, existing, id } = edit;
  const keys = useRef<GridKeysHandle>(null);
  useEffect(() => {
    void keys.current?.activateGrid().catch(() => undefined);
  }, []);
  const focusVersion = useRef(0);
  const initial: Draft = { name: edit.name, type, config: existing?.config ?? {} };
  const retainDraft = useCallback(() => model.protectViewing(selection), [model, selection]);
  const editor = useCellDraftEditor({
    value: live ? JSON.stringify({ name: live.name, type, config: live.config }) : existing ? null : JSON.stringify(initial),
    initialInput: (value) => (typeof value === "string" ? value : JSON.stringify(initial)),
    parse(input) {
      if (typeof input !== "string") return;
      try {
        const value = parsePropertyInput(JSON.parse(input), type, existing);
        if (value) return JSON.stringify(value);
      } catch {
        return;
      }
    },
    async commit(input, replace) {
      const base = replace ? live : existing;
      if (existing && !base) throw new DraftRefusal("mobileSidebar.syncConflicted");
      const proof = base ? (!replace && edit.base ? edit.base : await model.schemaRevision(selection, base)) : undefined;
      if (base && !proof) throw new DraftRefusal("mobileSidebar.syncConflicted");
      await model.saveProperty(selection, id, type, JSON.parse(input as string), base, proof);
      send();
    },
    close,
    draftSlot: model.cellDraft(selection, "schema", existing?.id ?? type),
    retainDraft,
    canReplace: !!existing && !!live,
    invalid: "error.invalidInput",
    spokenLabel: t(typeLabel[type]),
  });
  let draft = initial;
  try {
    if (typeof editor.input === "string") {
      const restored = JSON.parse(editor.input) as Partial<Draft> | null;
      if (restored && typeof restored.name === "string" && restored.config && typeof restored.config === "object") draft = { ...draft, ...restored };
    }
  } catch {
    /* An unreadable draft is retained for Copy. */
  }
  const setDraft = (value: Partial<Draft>) => editor.change(JSON.stringify({ ...draft, ...value }));
  const setConfig = (value: Partial<PropertyConfig>) => setDraft({ config: { ...draft.config, ...value } });
  const selected = choices?.relations.find(({ property }) => property.id === draft.config.relationPropertyId);
  const relatedDatabase = info.schema.properties.find((property) => property.type === "relation" && property.id === draft.config.relationPropertyId)?.config
    .databaseId;
  useEffect(() => {
    if (!relatedDatabase || !online) return;
    let active = true;
    let release: (() => void) | undefined;
    const target = { databaseId: relatedDatabase };
    void model
      .retainForViewing(target)
      .then(async (retained) => {
        if (!active) return retained();
        release = retained;
        await model.refreshForViewing(target);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      release?.();
    };
  }, [relatedDatabase, model, online]);
  const target = selected?.targets.find(({ id }) => id === draft.config.targetPropertyId);
  const save = () => {
    void editor.submit().then((saved) => {
      if (saved) close();
    });
  };
  const focus = {
    onFocus: () => {
      focusVersion.current++;
    },
    onBlur: () => {
      const expected = focusVersion.current;
      requestAnimationFrame(() => {
        if (expected === focusVersion.current) editor.blur();
      });
    },
  };
  const heading = (label: MessageKey) => <EditorText tone="secondary">{t(label)}</EditorText>;
  return (
    <KeyboardAvoidingView style={styles.page} behavior="padding">
      <DatabaseKeys
        ref={keys}
        style={styles.page}
        editing={false}
        onGridKey={({ nativeEvent: { key } }) => {
          if (key === "escape") editor.cancel();
          if (key === "return") save();
        }}
      >
        <ScrollView keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
          <EditorText>{t(typeLabel[type])}</EditorText>
          <EditorInput label={t("property.name")} value={draft.name} onChange={(name) => setDraft({ name })} {...focus} submit={save} />
          {type === "formula" && (
            <>
              <EditorInput
                label={t("formula.expression")}
                value={draft.config.expression ?? ""}
                onChange={(expression) => setConfig({ expression })}
                {...focus}
                submit={save}
              />
              {heading("property.showAs")}
              <ChoiceRow>
                {(["number", "currency", "percent"] as const).map((format) => (
                  <EditorButton
                    key={format}
                    label={t(formatLabel[format])}
                    selected={format === (draft.config.formulaFormat ?? "number")}
                    onPress={() =>
                      setConfig({
                        formulaFormat: format,
                        ...(format === "currency" && !draft.config.currency && { currency: "EUR", decimals: 2 }),
                      })
                    }
                  />
                ))}
              </ChoiceRow>
              {draft.config.formulaFormat === "currency" && (
                <EditorInput
                  label={t("property.currency")}
                  value={draft.config.currency ?? ""}
                  onChange={(currency) => setConfig({ currency: currency.toUpperCase() })}
                  {...focus}
                  submit={save}
                />
              )}
              {heading("property.decimalsFormula")}
              <ChoiceRow>
                <EditorButton
                  label={t("property.decimalsAuto")}
                  selected={draft.config.decimals === undefined}
                  onPress={() => setConfig({ decimals: undefined })}
                />
                {Array.from({ length: 9 }, (_, decimals) => (
                  <EditorButton key={decimals} label={String(decimals)} selected={draft.config.decimals === decimals} onPress={() => setConfig({ decimals })} />
                ))}
              </ChoiceRow>
            </>
          )}
          {type === "relation" && (
            <>
              {heading("relation.which")}
              {existing ? (
                <EditorText>{choices?.databases.find(({ id }) => id === draft.config.databaseId)?.title || t("relation.unavailable")}</EditorText>
              ) : (
                choices?.databases.map((database) => (
                  <EditorButton
                    key={database.id}
                    label={database.title || t("common.untitled")}
                    selected={database.id === draft.config.databaseId}
                    onPress={() => setDraft({ config: { databaseId: database.id }, twoWay: database.twoWay && draft.twoWay })}
                  />
                ))
              )}
              {!existing && draft.config.databaseId && (
                <EditorButton
                  label={t("relation.twoWay").replace(/^, /, "")}
                  selected={draft.twoWay === true}
                  disabled={!choices?.databases.some(({ id, twoWay }) => id === draft.config.databaseId && twoWay)}
                  onPress={() => setDraft({ twoWay: !draft.twoWay })}
                />
              )}
            </>
          )}
          {type === "rollup" && (
            <>
              {heading("rollup.relationLabel")}
              {!choices?.relations.length && heading("rollup.needsRelation")}
              {choices?.relations.map(({ property }) => (
                <EditorButton
                  key={property.id}
                  label={property.name}
                  selected={property.id === draft.config.relationPropertyId}
                  onPress={() => setConfig({ relationPropertyId: property.id, targetPropertyId: undefined, rollupFunction: undefined })}
                />
              ))}
              {selected && heading(selected.targets.length ? "rollup.propertyLabel" : "mobileSidebar.notDownloaded")}
              {selected?.targets.map((property) => (
                <EditorButton
                  key={property.id}
                  label={property.name}
                  selected={property.id === draft.config.targetPropertyId}
                  onPress={() => setConfig({ targetPropertyId: property.id, rollupFunction: "show_original" })}
                />
              ))}
              {target && heading("rollup.calcLabel")}
              {target &&
                rollupFunctions(target).map((fn) => (
                  <EditorButton
                    key={fn}
                    label={t(fn === "show_original" ? "rollup.showOriginal" : `calc.${fn}`)}
                    selected={draft.config.rollupFunction === fn}
                    onPress={() => setConfig({ rollupFunction: fn })}
                  />
                ))}
            </>
          )}
          {editor.recovered && heading("mobileDatabase.recoveredDraft")}
          {editor.error && (
            <EditorButton
              label={t(editor.error)}
              onPress={() => (editor.error === "mobileSidebar.syncConflicted" ? save() : editor.showError(editor.error!, editor.input))}
            />
          )}
        </ScrollView>
        <View style={styles.footer}>
          <EditorButton label={t("common.cancel")} onPress={editor.cancel} />
          <EditorButton label={t("common.save")} onPress={save} />
        </View>
      </DatabaseKeys>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  content: { padding: space[4], gap: space[2] },
  footer: { flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", padding: space[2] },
});
