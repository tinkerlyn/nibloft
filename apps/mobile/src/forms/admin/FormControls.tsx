import { useEffect, useRef, useState } from "react";
import { Modal, ScrollView, Switch, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { FORM_FIELD_TYPES, type FormField } from "../../reuse/database";
import { NativeSheetContent } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import type { DatabaseModel, DatabaseSelection } from "../../database/model";
import { Action, ChoiceField, Field, Heading, styles, type Choice } from "../../database/view-config/controls";
import { colors, hitTarget } from "../../design/tokens";
import type { DatabaseProperty } from "../../reuse/database";
import { FormError, formFieldLimit, moveFormField, readButton, splitOptions, type FormEdit } from "./draft";

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  newId: () => string;
  send: () => void;
};

/** Forms. With `onClose`, the parent opens the sheet (from the database's "⋯" menu) and no button shows. */
export function FormControls({ model, selection, newId, send, open: shown, onClose }: Props & { open?: boolean; onClose?: () => void }) {
  const { t } = useAccountPresentation();
  const [own, setOwn] = useState(false);
  const open = onClose ? !!shown : own;
  return (
    <>
      {!onClose && <Action label={t("mobileForm.title")} press={() => setOwn(true)} />}
      {open && <FormSheet model={model} selection={selection} newId={newId} send={send} close={onClose ?? (() => setOwn(false))} />}
    </>
  );
}

type DraftField = FormField & { editorKey: string };
type Editor = { id: string; property?: DatabaseProperty };
type Picker = { label: string; selected: string; choices: readonly Choice[]; choose: (id: string) => void };

function FormSheet({ model, selection, newId, send, close }: Props & { close: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [source, setSource] = useState<Awaited<ReturnType<DatabaseModel["readForms"]>> | null>(null);
  const [editor, setEditor] = useState<Editor>();
  const [picker, setPicker] = useState<Picker>();
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string>();
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [fields, setFields] = useState<DraftField[]>([]);
  useEffect(() => {
    let active = true;
    let version = 0;
    const load = () => {
      const reading = ++version;
      const show = (next: typeof source) => {
        if (active && reading === version) setSource(next);
      };
      void model.readForms(selection).then(show, () => show(undefined));
    };
    const stop = model.subscribeForms(load);
    load();
    return () => {
      active = false;
      stop();
    };
  }, [model, selection]);

  const start = (property?: DatabaseProperty) => {
    const form = property ? readButton(property)?.form : null;
    setEditor({ id: property?.id ?? newId(), property });
    setName(property?.name ?? t("type.button"));
    setTitle(form?.title ?? "");
    setFields(form?.fields.map((field) => ({ ...field, editorKey: newId() })) ?? []);
    setError(undefined);
  };

  const dismiss = () => {
    if (saving.current) return;
    if (picker) setPicker(undefined);
    else if (editor) setEditor(undefined);
    else close();
  };

  const save = async () => {
    if (!editor || !source || saving.current) return;
    const form = { title, fields: fields.map(({ editorKey: _editorKey, ...field }) => field) };
    const edit: FormEdit = editor.property ? { kind: "update", id: editor.id, form, expected: editor.property } : { kind: "create", id: editor.id, name, form };
    saving.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await model.changeForm(selection, edit);
      send();
      setEditor(undefined);
    } catch (failure) {
      setError(failure instanceof FormError ? failure.messageFor(t) : t(failure instanceof RangeError ? "mobileForm.tooLarge" : "mobileSidebar.editFailed"));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const update = (index: number, patch: Partial<FormField>) =>
    setFields((current) => current.map((field, at) => (at === index ? { ...field, ...patch } : field)));
  const heading = picker?.label ?? (editor ? (editor.property?.name ?? t("mobileForm.new")) : t("mobileForm.title"));
  const textColor = { color: colors.labelPrimary[scheme] };
  const chooser = !!source && !!editor && !picker;
  return (
    <Modal visible animationType="slide" presentationStyle="formSheet" onRequestClose={dismiss}>
      <SafeAreaView style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
        <NativeSheetContent
          style={styles.sheet}
          prefersLargeDetent={fontScale >= 1.6}
          acceptsSubmit={chooser && !busy}
          onSheetCommand={({ nativeEvent }) => (nativeEvent.command === "submit" ? void save() : dismiss())}
          onAccessibilityEscape={dismiss}
        >
          <View style={styles.header}>
            <Action label={t(editor ? "common.back" : "common.close")} press={dismiss} disabled={busy} />
            <Heading>{heading}</Heading>
            {chooser && <Action label={t("common.save")} press={() => void save()} disabled={busy} />}
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" contentContainerStyle={styles.content}>
            {!source ? (
              <Text accessibilityRole={source === null ? undefined : "alert"} style={textColor}>
                {t(source === null ? "common.loading" : "mobileForm.unavailable")}
              </Text>
            ) : picker ? (
              picker.choices.map(({ id, label }) => (
                <Action
                  key={id}
                  label={label}
                  selected={id === picker.selected}
                  press={() => {
                    picker.choose(id);
                    setPicker(undefined);
                  }}
                />
              ))
            ) : editor ? (
              <>
                {error && (
                  <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={textColor}>
                    {error}
                  </Text>
                )}
                {!editor.property && <Field label={t("property.name")} value={name} onChangeText={setName} maxLength={100} />}
                <Field label={t("button.formTitle")} value={title} onChangeText={setTitle} />
                {fields.map((field, index) => (
                  <FieldCard
                    key={field.editorKey}
                    field={field}
                    update={(patch) => update(index, patch)}
                    openType={(label, selected, choices, choose) => setPicker({ label, selected, choices, choose })}
                    remove={() => setFields((current) => current.filter((_, at) => at !== index))}
                    up={index > 0 ? () => setFields((current) => moveFormField(current, index, -1)) : undefined}
                    down={index < fields.length - 1 ? () => setFields((current) => moveFormField(current, index, 1)) : undefined}
                  />
                ))}
                <Action
                  label={t("button.addField")}
                  disabled={fields.length >= formFieldLimit}
                  press={() => {
                    const id = newId();
                    setFields((current) =>
                      current.length >= formFieldLimit
                        ? current
                        : [...current, { id, editorKey: id, label: t("button.newField", { number: current.length + 1 }), required: false, type: "text" }],
                    );
                  }}
                />
              </>
            ) : (
              <>
                {source.canCreate ? <Action label={t("mobileForm.new")} press={() => start()} /> : <Text style={textColor}>{t("mobileForm.limit")}</Text>}
                {source.properties.map((property) => {
                  const button = readButton(property);
                  if (!button)
                    return (
                      <View key={property.id} style={styles.field}>
                        <Action label={property.name} press={() => undefined} disabled />
                        <Text style={textColor}>{t("mobileForm.newerButton")}</Text>
                      </View>
                    );
                  const title = button.form?.title;
                  return (
                    <Action
                      key={property.id}
                      label={title && title !== property.name ? `${property.name} · ${title}` : property.name}
                      press={() => start(property)}
                    />
                  );
                })}
              </>
            )}
          </ScrollView>
        </NativeSheetContent>
      </SafeAreaView>
    </Modal>
  );
}

function FieldCard({
  field,
  update,
  openType,
  remove,
  up,
  down,
}: {
  field: FormField;
  update: (patch: Partial<FormField>) => void;
  openType: (label: string, value: string, choices: readonly Choice[], choose: (id: string) => void) => void;
  remove: () => void;
  up?: () => void;
  down?: () => void;
}) {
  const { t, scheme } = useAccountPresentation();
  const [options, setOptions] = useState(() => (field.options ?? []).join(", "));
  return (
    <View style={[styles.block, { borderColor: colors.separator[scheme] }]}>
      <Field label={t("button.fieldLabel")} value={field.label} maxLength={100} onChangeText={(label) => update({ label })} />
      <ChoiceField
        label={t("button.fieldType")}
        value={field.type}
        options={FORM_FIELD_TYPES.map((id) => ({ id, label: t(`button.fieldType.${id}`) }))}
        open={openType}
        change={(id) => update({ type: FORM_FIELD_TYPES.find((type) => type === id) ?? field.type })}
      />
      <RequiredField checked={field.required} onChange={(required) => update({ required })} />
      {field.type === "select" && (
        <Field
          label={t("button.options")}
          placeholder={t("button.optionsPlaceholder")}
          value={options}
          multiline
          onChangeText={(value) => {
            setOptions(value);
            update({ options: splitOptions(value) });
          }}
        />
      )}
      <View style={styles.row}>
        {up && <Action label={t("button.moveUp")} press={up} />}
        {down && <Action label={t("button.moveDown")} press={down} />}
        <Action label={t("button.removeField")} press={remove} />
      </View>
    </View>
  );
}

function RequiredField({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }) {
  const { t, scheme } = useAccountPresentation();
  return (
    <View style={[styles.row, { minHeight: hitTarget.min, alignItems: "center" }]}>
      <Text accessible={false} style={{ color: colors.labelPrimary[scheme], flexShrink: 1 }}>
        {t("button.required")}
      </Text>
      <Switch accessibilityLabel={t("button.required")} accessibilityRole="switch" value={checked} onValueChange={onChange} />
    </View>
  );
}
