import { useCallback, useRef, useState } from "react";
import { View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import {
  FormulaError,
  formulaReferences,
  FUNCTIONS,
  parseFormula,
  type DatabaseProperty,
  type FormulaFunctionRegistry,
  type MessageKey,
} from "../../reuse/database";
import type { Translate } from "../../sidebar/model";
import { DraftRefusal, useCellDraftEditor } from "../cells/core/useCellDraftEditor";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { Action, Field, Heading, Note, styles } from "../view-config/controls";
import { PropertyEditError } from "./definition";
import type { ChangeColumn } from "./useColumns";

/** What is wrong with a formula as typed. An empty one is fine: the column shows nothing. */
export function formulaProblem(expression: string, properties: readonly DatabaseProperty[], functions: FormulaFunctionRegistry, t: Translate) {
  if (!expression.trim()) return;
  try {
    const names = new Set(properties.map(({ name }) => name));
    const unknown = formulaReferences(parseFormula(expression, functions, t)).find((name) => !names.has(name));
    return unknown === undefined ? undefined : t("formula.error.unknownColumn", { name: unknown });
  } catch (error) {
    if (!(error instanceof FormulaError)) throw error;
    return error.position === undefined ? error.message : t("formula.error.atChar", { message: error.message, position: error.position + 1 });
  }
}

/** iPadOS turns a typed " into “ or ”, which a formula doesn't take for a quote. Text that is pasted stays as it is. */
export function straightQuote(before: string, after: string) {
  if (after.length !== before.length + 1) return after;
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  return /[“”„]/.test(after[at]!) && after.slice(at + 1) === before.slice(at) ? after.slice(0, at) + '"' + after.slice(at + 1) : after;
}

export function FormulaEditor({
  model,
  selection,
  property,
  properties,
  change,
  close,
}: {
  model: DatabaseModel;
  selection: DatabaseSelection;
  property: DatabaseProperty;
  properties: readonly DatabaseProperty[];
  change: ChangeColumn;
  close: () => void;
}) {
  const { t } = useAccountPresentation();
  const plugins = usePluginCatalog()?.filter(({ enabled }) => enabled) ?? [];
  const [help, setHelp] = useState(false);
  const cursor = useRef<{ start: number; end: number } | undefined>(undefined);
  const added = plugins.flatMap(({ formulaFunctions = [] }) => formulaFunctions);
  // The server works these out. Here only their names are known.
  const functions: FormulaFunctionRegistry = (name) => {
    const known = added.find((fn) => fn.name.toLowerCase() === name.toLowerCase());
    return known && { name: known.name, spec: { min: 0, max: Infinity, run: () => null } };
  };
  const problemOf = (expression: string) => formulaProblem(expression, properties, functions, t);
  const live = property.config.expression ?? "";
  const editor = useCellDraftEditor({
    value: live,
    initialInput: (value) => (typeof value === "string" ? value : ""),
    parse: (input) => (typeof input === "string" && !problemOf(input) ? input : undefined),
    async commit(expression, replace) {
      const saved = await change((current) => {
        if (!replace && (current.config.expression ?? "") !== live) throw new PropertyEditError("changed", "The formula changed.");
        return { kind: "update", expected: current, config: { ...current.config, expression: expression as string } };
      });
      if (!saved) throw new DraftRefusal("mobileSidebar.editFailed");
    },
    close,
    draftSlot: model.cellDraft(selection, "schema", property.id),
    retainDraft: useCallback(() => model.protectViewing(selection), [model, selection]),
    invalid: "error.invalidInput",
    spokenLabel: t("formula.expression"),
    // Half a formula is not one: leaving keeps the draft on this iPad, only Save changes the column.
    requiresExplicitSave: () => true,
  });
  const expression = typeof editor.input === "string" ? editor.input : "";
  const problem = problemOf(expression);
  const insert = (text: string) => {
    const { start, end } = cursor.current ?? { start: expression.length, end: expression.length };
    editor.change(expression.slice(0, start) + text + expression.slice(end));
    cursor.current = { start: start + text.length, end: start + text.length };
  };
  const helps = [
    ...Object.keys(FUNCTIONS).map((name) => ({ name, help: t(`formula.help.${name}` as MessageKey) })),
    ...added.map(({ name, help }) => ({ name, help: help || name })),
  ];
  return (
    <>
      <Field
        label={t("formula.expression")}
        value={expression}
        multiline
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        placeholder={'prop("…") * 1.2'}
        onChangeText={(text) => editor.change(straightQuote(expression, text))}
        onSelectionChange={({ nativeEvent: { selection } }) => {
          cursor.current = selection;
        }}
      />
      {problem && <Note alert>{problem}</Note>}
      {editor.recovered && <Note>{t("mobileDatabase.recoveredDraft")}</Note>}
      {editor.error && <Note alert>{t(editor.error)}</Note>}
      <View style={styles.row}>
        <Action
          label={t("formula.save")}
          disabled={!!problem || (expression === live && !editor.recovered)}
          press={() => void editor.submit().then((saved) => saved && close())}
        />
        <Action label={t("common.cancel")} press={editor.cancel} />
        <Action label={t(help ? "formula.hideHelp" : "formula.showHelp")} press={() => setHelp(!help)} />
      </View>
      <Heading>{t("formula.columns")}</Heading>
      <View style={styles.row}>
        {properties
          .filter(({ id }) => id !== property.id)
          .map(({ id, name }) => (
            <Action key={id} label={name} press={() => insert(`prop("${name}")`)} />
          ))}
      </View>
      {help && (
        <>
          <Note>{t("formula.operators")}</Note>
          {helps.map(({ name, help }) => (
            <Action key={name} label={help} press={() => insert(name + "(")} />
          ))}
        </>
      )}
    </>
  );
}
