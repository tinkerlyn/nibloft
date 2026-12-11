import { useState } from "react";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { ChoiceRow, EditorButton, EditorInput, EditorText } from "./controls";
import { linkChoice } from "./registry";
import { personChoice } from "./people";

export function PersonFields({
  value,
  people,
  setValue,
  onBlur,
  submit,
}: {
  value: string[] | null;
  people: Record<string, string>;
  setValue: (next: string[] | null) => void;
  onBlur: () => void;
  submit: () => void;
}) {
  const { t } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const [query, setQuery] = useState("");
  const id = account?.identity.userId;
  const self = account?.displayName || (id && people[id]);
  const selected = value ?? [];
  const choice = personChoice(account, people, selected, query);

  return (
    <>
      <EditorInput label={t("mobileDatabase.searchPeople")} value={query} onChange={setQuery} onBlur={onBlur} submit={submit} />
      {selected.map((person) => {
        const name = (person === id && self) || people[person] || t("cell.unknownUser");
        return (
          <ChoiceRow key={person}>
            <EditorText>{name}</EditorText>
            <EditorButton
              label={t("common.remove")}
              action={t("mobileDatabase.removeItem", { name })}
              onPress={() => setValue(linkChoice(value, person, 100) ?? null)}
            />
          </ChoiceRow>
        );
      })}
      {choice && (
        <EditorButton
          label={choice.name}
          action={t("mobileDatabase.addItem", { name: choice.name })}
          disabled={selected.length >= 100}
          hint={selected.length >= 100 ? t("mobileDatabase.choiceLimit") : undefined}
          onPress={() => {
            const next = linkChoice(value, choice.id, 100);
            if (next !== undefined) setValue(next);
          }}
        />
      )}
      <EditorText tone="secondary">{t("mobileDatabase.peopleLimited")}</EditorText>
    </>
  );
}
