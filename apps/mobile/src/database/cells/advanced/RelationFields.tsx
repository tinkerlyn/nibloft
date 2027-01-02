import { useContext, useEffect, useMemo, useState } from "react";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import type { DatabaseProperty } from "../../../reuse/database";
import { nativePageId } from "../../../sync/native";
import { ShellContext } from "../../../shell/context";
import { choiceNames, normalizeChoice, relationWindowSize, type RelationChoices, type RelationQuery } from "../../model/relationChoices";
import { AdvancedCellContext } from "./context";
import { ChoiceRow, EditorButton, EditorInput, EditorText } from "./controls";
import { linkChoice, linkLimit } from "./registry";
import type { RelatedRowDraft } from "../../model";

const noRows: string[] = [];

/** Reads relation choices for a property. Without a property, reads nothing. */
export function useRelationChoices(propertyId: string | undefined, query: RelationQuery) {
  const context = useContext(AdvancedCellContext);
  const model = context?.model;
  const selection = context?.selection;
  const key = useMemo(() => ({ model, selection, propertyId, query }), [model, selection, propertyId, query]);
  const [snapshot, setSnapshot] = useState<{ key: typeof key; choices?: RelationChoices }>();
  useEffect(() => {
    if (!model || !selection || !propertyId) return;
    let active = true;
    let epoch = 0;
    const load = () => {
      const reading = ++epoch;
      void model.readRelationChoices(selection, propertyId, query).then(
        (choices) => {
          if (active && reading === epoch) setSnapshot({ key, choices });
        },
        () => {
          if (active && reading === epoch) setSnapshot({ key });
        },
      );
    };
    const stop = model.subscribeRelationChoices(() => {
      setSnapshot(undefined);
      load();
    });
    load();
    return () => {
      active = false;
      stop();
    };
  }, [key, model, propertyId, query, selection]);
  return snapshot?.key === key ? (snapshot.choices ?? null) : undefined;
}

export function RelationFields({
  prop,
  value,
  relatedRows,
  setValue,
  onBlur,
  submit,
}: {
  prop: DatabaseProperty;
  value: string[] | null;
  relatedRows: readonly RelatedRowDraft[];
  setValue: (value: string[] | null, relatedRows: readonly RelatedRowDraft[]) => void;
  onBlur: () => void;
  submit: () => void;
}) {
  const { t } = useAccountPresentation();
  const shell = useContext(ShellContext);
  const context = useContext(AdvancedCellContext);
  const [text, setText] = useState("");
  const [offset, setOffset] = useState(0);
  const ids = value ?? noRows;
  const untitled = t("common.untitled");
  const query = useMemo(() => ({ text, offset, untitled }), [text, offset, untitled]);
  const selected = useMemo(() => ({ ids }), [ids]);
  const choices = useRelationChoices(prop.id, query);
  const existing = useRelationChoices(prop.id, selected);
  const limit = linkLimit(prop);
  const full = limit > 1 && ids.length >= limit;
  const canOpen = Boolean(shell);
  const title = text.trim();
  const canCreate =
    choices?.canCreate &&
    !!title &&
    title.length <= 500 &&
    !full &&
    ![...choices.rows, ...relatedRows].some((row) => normalizeChoice(row.title.trim()) === normalizeChoice(title));

  function choose(id: string, staged = relatedRows) {
    const next = linkChoice(value, id, limit);
    if (next !== undefined)
      setValue(
        next,
        staged.filter((row) => next?.includes(row.id)),
      );
  }

  return (
    <>
      <EditorInput
        label={choices?.title ? t("cell.searchIn", { title: choices.title || untitled }) : t("mobileDatabase.searchRelated")}
        value={text}
        onChange={(next) => {
          setText(next);
          setOffset(0);
        }}
        onBlur={onBlur}
        submit={submit}
      />
      {relatedRows.map(({ id, title }) => (
        <ChoiceRow key={id}>
          <EditorText>{title}</EditorText>
          <EditorButton label={t("common.remove")} action={t("mobileDatabase.removeItem", { name: title })} onPress={() => choose(id)} />
        </ChoiceRow>
      ))}
      {existing?.rows.map((row) => {
        const { id } = row;
        const { title: name, spoken = name } = choiceNames(row, untitled);
        return (
          <ChoiceRow key={id}>
            <EditorButton
              label={name}
              action={t("table.openRow", { title: spoken })}
              disabled={!canOpen}
              onPress={() => {
                if (!context?.model || !shell) return;
                void context.model
                  .readRelationChoices(context.selection, prop.id, { ids: [id] })
                  .then((checked) => {
                    if (checked?.rows.some((row) => row.id === id)) {
                      shell.open({ type: "page", id, databaseId: checked.databaseId });
                    }
                  })
                  .catch(() => undefined);
              }}
            />
            <EditorButton label={t("common.remove")} action={t("mobileDatabase.removeItem", { name: spoken })} disabled={existing.kept} onPress={() => choose(id)} />
          </ChoiceRow>
        );
      })}
      {choices === null && <EditorText tone="secondary">{t("cell.relatedUnavailable")}</EditorText>}
      {choices === undefined && <EditorText tone="secondary">{t("common.loading")}</EditorText>}
      {choices?.rows.length === 0 && <EditorText tone="secondary">{t("cell.noRows")}</EditorText>}
      {choices?.rows
        .filter(({ id }) => !ids.includes(id))
        .map((row) => {
          const { id } = row;
          const { title: name, spoken = name } = choiceNames(row, untitled);
          return (
            <EditorButton
              key={id}
              label={name}
              action={t("mobileDatabase.addItem", { name: spoken })}
              disabled={full || !!row.barred}
              hint={full ? t("mobileDatabase.choiceLimit") : row.barred && t(row.barred, { name: prop.name })}
              onPress={() => choose(id)}
            />
          );
        })}
      {canCreate && (
        <EditorButton
          label={t("table.newRow")}
          detail={title}
          onPress={() => {
            const id = nativePageId();
            choose(id, [...relatedRows, { id, title }]);
            setText("");
          }}
        />
      )}
      {offset > 0 && <EditorButton label={t("mobileDatabase.previousChoices")} onPress={() => setOffset(offset - relationWindowSize)} />}
      {choices?.more && <EditorButton label={t("mobileDatabase.moreChoices")} onPress={() => setOffset(offset + relationWindowSize)} />}
    </>
  );
}
