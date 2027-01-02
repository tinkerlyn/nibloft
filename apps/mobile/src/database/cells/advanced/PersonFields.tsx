import { useState } from "react";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { ChoiceRow, EditorButton, EditorInput, EditorText } from "./controls";
import { linkChoice } from "./registry";
import { personChoices, personName, usePersonDirectory } from "./people";

export function PersonFields({
  rowId,
  value,
  limit,
  people,
  setValue,
  onBlur,
  submit,
}: {
  rowId?: string;
  value: string[] | null;
  limit: number;
  people: Record<string, string>;
  setValue: (next: string[] | null) => void;
  onBlur: () => void;
  submit: () => void;
}) {
  const { t } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const { directory, loading } = usePersonDirectory(true, rowId);
  const [query, setQuery] = useState("");
  const selected = value ?? [];
  const full = limit > 1 && selected.length >= limit;
  const choices = personChoices(directory, account, people, selected, query);

  return (
    <>
      <EditorInput label={t("mobileDatabase.searchPeople")} value={query} onChange={setQuery} onBlur={onBlur} submit={submit} />
      {selected.map((person) => {
        const name = personName(person, account, people, directory) || t("cell.unknownUser");
        return (
          <ChoiceRow key={person}>
            <EditorText>{name}</EditorText>
            <EditorButton
              label={t("common.remove")}
              action={t("mobileDatabase.removeItem", { name })}
              onPress={() => setValue(linkChoice(value, person, limit) ?? null)}
            />
          </ChoiceRow>
        );
      })}
      {choices.map((choice) => (
        <EditorButton
          key={choice.id}
          label={choice.name}
          action={t("mobileDatabase.addItem", { name: choice.name })}
          disabled={full}
          hint={full ? t("mobileDatabase.choiceLimit") : undefined}
          onPress={() => {
            const next = linkChoice(value, choice.id, limit);
            if (next !== undefined) setValue(next);
          }}
        />
      ))}
      {loading ? (
        <EditorText tone="secondary">{t("common.loading")}</EditorText>
      ) : directory === undefined ? (
        <EditorText tone="secondary">{t("mobileDatabase.peopleLimited")}</EditorText>
      ) : directory === null ? (
        <EditorText tone="secondary">{t("mobileDatabase.peopleOffline")}</EditorText>
      ) : (
        !choices.length && !!query.trim() && <EditorText tone="secondary">{t("search.noResults")}</EditorText>
      )}
    </>
  );
}
