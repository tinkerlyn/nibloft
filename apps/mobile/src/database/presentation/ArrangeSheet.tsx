import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { AccessibilityInfo, Alert, FlatList, Keyboard, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { NativeTaskKeys } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices } from "../../account/preferences/SettingsUI";
import { Sheet } from "../../design/Sheet";
import { breakpoints, colors, space } from "../../design/tokens";
import type { DatabaseProperty, RelatedRow } from "../../reuse/database";
import {
  addSection,
  arrangedSections,
  canControl,
  conditionOf,
  conditionsOf,
  controllingColumns,
  controlsSomething,
  deleteSection,
  foldSection,
  isLinkColumn,
  limitProperty,
  limitSection,
  moveProperty,
  moveSection,
  PRESENTATION_MAX_SECTIONS,
  PROPERTY_SHOW,
  renameSection,
  showProperty,
  stepProperty,
  stepSection,
  type PresentationDocument,
  type ShowWhen,
} from "../../reuse/presentation";
import type { MessageKey } from "../../reuse/i18n";
import { equalValue, type FieldValue } from "../../sync/editValues";
import { nativePageId } from "../../sync/native";
import type { Translate } from "../../sidebar/model";
import type { DatabaseModel } from "../model";
import { failureKey } from "../refusals";
import { Action, Field, Note, SettingsGroup, SettingsRow, SwitchRow, ValueButton, type Choice } from "../view-config/controls";
import type { Arrangement } from "./arrangement";
import { ArrangeList } from "./ArrangeList";
import { ArrangementReview } from "./ArrangementReview";
import { ConditionValues } from "./ConditionValues";
import { PresentationChanged } from "./document";
import {
  anyOf,
  arranged,
  conditionText,
  draftOf,
  draftProblem,
  dropped,
  needsRepair,
  onTopOf,
  placeText,
  sectionTitle,
  valueName,
  type Moved,
  type Names,
} from "./editor";
import { arrangementReason, isArrangementConflict } from "./notSent";
import { useArrangement, useViewEffects } from "./useArrangement";

type Props = {
  model: DatabaseModel;
  databaseId: string;
  online: boolean;
  send: () => void;
  close: () => void;
  /** A change in "Not sent" to compare with the present arrangement, and to use, change or give up. */
  heldId?: string;
};

/**
 * "Customise page": the order, sections and conditions on the pages of all rows of a database. Everything stays here until
 * it is applied, as one document. Its steps are the web editor's (`arrange-page` in packages/shared).
 */
export function ArrangeSheet(props: Props) {
  const { model, databaseId, heldId, online, close } = props;
  const { t, scheme } = useAccountPresentation();
  const arrangement = useArrangement(model, databaseId, heldId);
  // What somebody changes is best made from the newest version.
  useEffect(() => {
    if (online) void model.refreshForViewing({ databaseId }).catch(() => undefined);
  }, [model, databaseId, online]);
  // Another sheet can't come up while the first goes away: what it opened with, it stays.
  const opened = useRef<"editor" | "nothing">(undefined);
  if (arrangement !== undefined) opened.current ??= arrangement ? "editor" : "nothing";
  if (opened.current === "editor") return <Editor {...props} arrangement={arrangement!} />;
  if (opened.current !== "nothing") return null;
  return (
    <Sheet scheme={scheme} title={t("arrange.title")} cancelLabel={t("common.close")} leading="close" onCancel={close}>
      <Note>{t("mobileArrange.unavailable")}</Note>
    </Sheet>
  );
}

type Screen =
  | { kind: "review" | "list" }
  /** `added`: a section made just now, whose name is asked for. */
  | (Moved & { added?: boolean })
  | { kind: "move"; entry: Moved; from: Screen }
  /** The column a condition asks about, and the values with which it holds. */
  | { kind: "column" | "values"; entry: Moved };
const list: Screen = { kind: "list" };

const same = (a: PresentationDocument | null, b: PresentationDocument | null) => equalValue(a as FieldValue, b as FieldValue);

function Editor({ model, databaseId, online, send, close, heldId, arrangement }: Props & { arrangement: Arrangement }) {
  const { t, scheme } = useAccountPresentation();
  const { width } = useWindowDimensions();
  const { properties, document: present, held, editable } = arrangement;
  /** The person's version as it was not sent, or what is there. */
  const start = (from: PresentationDocument | null) =>
    held?.document ? onTopOf(draftOf(held.document, properties, nativePageId), from, properties) : draftOf(from, properties, nativePageId);
  // The version this was made from, and what it said then.
  const [base, setBase] = useState(present);
  const [first, setFirst] = useState(() => start(present));
  const [draft, setDraft] = useState(first);
  const [screen, setScreen] = useState<Screen>(heldId ? { kind: "review" } : list);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [failed, setFailed] = useState<MessageKey>();
  // Rows chosen here, by their titles: the copy names them only once the server has this.
  const [chosen, setChosen] = useState<Record<string, RelatedRow>>({});
  const names: Names = useMemo(
    () => ({ properties, people: arrangement.people, related: { ...chosen, ...arrangement.related } }),
    [properties, arrangement.people, arrangement.related, chosen],
  );

  const dirty = JSON.stringify(draft) !== JSON.stringify(first);
  const changed = !busy && !same(present, base);
  const take = (from: PresentationDocument | null, document = start(from)) => {
    setBase(from);
    setFirst(document);
    setDraft(document);
  };
  // Saved by somebody else before anything was changed here: this is simply the newer one.
  if (changed && !dirty) take(present);
  // Decided in another window.
  const settled = !!heldId && !held;
  useEffect(() => {
    if (settled && !busy) close();
  }, [settled, busy, close]);

  const listed = arranged(properties);
  const sections = arrangedSections(draft);
  const effects = useViewEffects(model, databaseId, draft, first, online);
  const repair = needsRepair(draft, base, properties);
  const problem = draftProblem(draft);
  const ready = editable && !busy && !changed && !problem && !repair && (dirty || !!held);

  const save = async (document: PresentationDocument | null, from = base) => {
    setBusy(true);
    setFailed(undefined);
    const write = () => model.changePresentation(databaseId, from, document && onTopOf(document, from, properties), heldId, chosen);
    try {
      try {
        await write();
      } catch (error) {
        // The copy lacks what the server needs to check a change: it comes with the next one.
        if (error instanceof PresentationChanged || !online) throw error;
        await model.refreshForViewing({ databaseId });
        await write();
      }
      send();
      close();
    } catch (error) {
      // Somebody was faster: theirs is read by now, and the choice stands below.
      if (!(error instanceof PresentationChanged)) setFailed(online ? failureKey(error) : "mobileProperty.refresh");
      setBusy(false);
    }
  };
  const giveUp = async () => {
    setBusy(true);
    await model.discardArrangement(heldId!).catch(() => false);
    close();
  };

  const dismiss = () => {
    if (busy) return;
    if (!dirty) {
      if (heldId && screen.kind === "list") setScreen({ kind: "review" });
      else close();
      return;
    }
    Alert.alert(t("mobileCapture.discardTitle"), t("mobileArrange.unsaved"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("mobileCapture.discard"),
        style: "destructive",
        onPress: () => {
          setDraft(first);
          if (heldId) setScreen({ kind: "review" });
          else close();
        },
      },
    ]);
  };
  const back = () => {
    Keyboard.dismiss();
    if (screen.kind === "review") close();
    else if (screen.kind === "list") dismiss();
    else if (screen.kind === "move") setScreen(screen.from);
    else setScreen(screen.kind === "column" || screen.kind === "values" ? screen.entry : list);
  };

  const moveTo = (next: PresentationDocument, entry: Moved) => {
    if (JSON.stringify(next) === JSON.stringify(draft)) return;
    setDraft(next);
    AccessibilityInfo.announceForAccessibility(placeText(next, properties, entry, t));
  };
  const stepped = (entry: Moved, by: -1 | 1) => (entry.kind === "section" ? stepSection(draft, entry.id, by) : stepProperty(draft, listed, entry.id, by));

  const whenOf = ({ kind, id }: Moved): ShowWhen | undefined =>
    kind === "property" ? conditionOf(draft, id) : sections.find((section) => section.id === id)?.when;
  const setWhen = ({ kind, id }: Moved, when: ShowWhen | null) =>
    setDraft((now) => (kind === "property" ? limitProperty(now, id, when) : limitSection(now, id, when)));

  const nameOf = ({ kind, id }: Moved) =>
    kind === "section"
      ? sectionTitle(sections.find((section) => section.id === id) ?? null, t)
      : (properties.find((property) => property.id === id)?.name ?? "");
  // What is open can be deleted elsewhere.
  const entry = screen.kind === "property" || screen.kind === "section" ? screen : "entry" in screen ? screen.entry : undefined;
  const gone = !!entry && !(entry.kind === "section" ? sections : listed).some(({ id }) => id === entry.id);
  const asked = screen.kind === "values" && entry ? whenOf(entry) : undefined;
  const askedColumn = asked && properties.find(({ id }) => id === asked.propertyId);
  const shown: Screen = gone || (screen.kind === "values" && !(askedColumn && canControl(askedColumn.type))) ? list : screen;
  const inList = shown.kind === "list";
  const title =
    "id" in shown
      ? nameOf(shown)
      : shown.kind === "review"
        ? t("mobileArrange.review")
        : shown.kind === "move"
          ? t("arrange.move", { name: nameOf(shown.entry) })
          : shown.kind === "column"
            ? t("arrange.condition")
            : shown.kind === "values"
              ? `${askedColumn!.name}: ${t("arrange.isAnyOf")}`
              : t("arrange.title");

  const condition = (entry: Moved) => (
    <Condition
      names={names}
      when={whenOf(entry)}
      columns={controllingColumns(draft, properties, entry.kind === "property" ? entry.id : undefined)}
      // Only what is moved: a new section's name isn't asked for again on the way back.
      openColumn={() => setScreen({ kind: "column", entry: { kind: entry.kind, id: entry.id } })}
      openValues={() => setScreen({ kind: "values", entry: { kind: entry.kind, id: entry.id } })}
    />
  );
  const steps = (entry: Moved) => (
    <View style={own.steps}>
      {([-1, 1] as const).map((by) => {
        const next = stepped(entry, by);
        return <Action key={by} label={t(by < 0 ? "arrange.moveUp" : "arrange.moveDown")} disabled={next === draft} press={() => moveTo(next, entry)} />;
      })}
    </View>
  );
  const standard = () =>
    Alert.alert(t("arrange.standard"), t("arrange.standardHelp"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("arrange.standard"), style: "destructive", onPress: () => void save(null) },
    ]);
  const links = properties.filter(isLinkColumn).map(({ name }) => name);
  const count = arrangement.count;
  const apply = t("arrange.apply", { count });

  const effectLines = inList ? effectsText(effects, draft, names, t) : [];
  const notes = shown.kind !== "review" && (!editable || (changed && dirty) || problem || repair || !!failed || effectLines.length > 0) && (
    <View style={[own.notes, { borderColor: colors.separator[scheme] }]}>
      {!editable && <Note alert>{t("mobileArrange.unavailable")}</Note>}
      {changed && dirty && (
        <View accessibilityRole="alert" style={own.group}>
          <Note alert>{t("arrange.changed")}</Note>
          <View style={own.steps}>
            <Action label={t("arrange.loadNewer")} press={() => take(present, draftOf(present, properties, nativePageId))} />
            <Action label={t("arrange.keepMine")} press={() => setBase(present)} />
          </View>
        </View>
      )}
      {problem && <Note alert={problem === "arrange.tooLarge"}>{t(problem)}</Note>}
      {!problem && repair && <Note>{t("mobileArrange.repair")}</Note>}
      {failed && <Note alert>{t(failed)}</Note>}
      {effectLines.length > 0 && (
        <ScrollView style={own.effects} accessibilityLiveRegion="polite">
          {effectLines.map((line) => (
            <Note key={line}>{line}</Note>
          ))}
        </ScrollView>
      )}
    </View>
  );

  return (
    <Sheet
      scheme={scheme}
      title={title}
      cancelLabel={t(inList && !heldId ? "common.cancel" : shown.kind === "review" ? "common.close" : "common.back")}
      leading={inList && !heldId ? "cancel" : shown.kind === "review" ? "close" : "back"}
      onCancel={back}
      detents="large"
      dirty={dirty || !(inList || shown.kind === "review")}
      holdsStill={dragging}
      scroll={false}
      primary={inList ? { label: width >= breakpoints.medium ? apply : t("common.save"), enabled: ready, onPress: () => void save(draft) } : undefined}
    >
      {inList ? (
        <ArrangeList
          onDragging={setDragging}
          document={draft}
          names={names}
          actions={{
            open: ({ kind, id }) => setScreen({ kind, id }),
            // The only section has no other place.
            choose: (entry) => setScreen(entry.kind === "section" && sections.length < 2 ? entry : { kind: "move", entry, from: list }),
            step: (entry, by) => moveTo(stepped(entry, by), entry),
            drop: (entry, spot) => moveTo(dropped(draft, entry, spot), entry),
            show: (id, show) => setDraft((now) => showProperty(now, id, show)),
          }}
          header={
            <View style={own.group}>
              <Note>{t("arrange.intro", { name: arrangement.title || t("common.untitled") })}</Note>
              <Note>{t("arrange.notSecret")}</Note>
              <Note>{t("mobileArrange.moveHint")}</Note>
            </View>
          }
          add={
            <View style={own.group}>
              <Action
                label={t("arrange.addSection")}
                disabled={sections.length >= PRESENTATION_MAX_SECTIONS}
                press={() => {
                  const next = addSection(draft, nativePageId);
                  setDraft(next);
                  setScreen({ kind: "section", id: arrangedSections(next).at(-1)!.id, added: true });
                }}
              />
              {sections.length >= PRESENTATION_MAX_SECTIONS && <Note>{t("arrange.tooManySections", { count: PRESENTATION_MAX_SECTIONS })}</Note>}
            </View>
          }
          footer={
            <View style={own.end}>
              {links.length > 0 && (
                <SettingsGroup title={t("links.title")}>
                  <View style={own.links}>
                    <Note>{t("links.arranged", { names: links.join(", ") })}</Note>
                  </View>
                </SettingsGroup>
              )}
              {base && !heldId && (
                <SettingsGroup>
                  <SettingsRow label={t("arrange.standard")} press={standard} disabled={busy || changed || !editable} destructive chevron={false} last />
                </SettingsGroup>
              )}
            </View>
          }
        />
      ) : shown.kind === "values" ? (
        <ConditionValues
          key={asked!.propertyId}
          model={model}
          databaseId={databaseId}
          online={online}
          property={askedColumn!}
          when={asked!}
          names={names}
          fixed={(id) => !names.related[id] && conditionsOf(base).some(({ isAnyOf }) => isAnyOf.includes(id))}
          change={(isAnyOf) => setWhen(entry!, { ...asked!, isAnyOf })}
          chose={({ id, ...row }) => setChosen((now) => ({ ...now, [id]: row }))}
        />
      ) : shown.kind === "move" ? (
        <Options
          options={
            shown.entry.kind === "property"
              ? [...sections.map((section) => ({ id: section.id, label: sectionTitle(section, t) })), { id: "", label: t("arrange.more") }]
              : sections.flatMap((section, index) =>
                  section.id === shown.entry.id ? [] : [{ id: section.id, label: `${index + 1}. ${sectionTitle(section, t)}` }],
                )
          }
          value={
            shown.entry.kind === "property"
              ? (sections.find(({ items }) => items.some(({ propertyId }) => propertyId === shown.entry.id))?.id ?? "")
              : undefined
          }
          choose={(id) => {
            const { entry } = shown;
            setScreen(shown.from);
            if (entry.kind === "property") moveTo(moveProperty(draft, entry.id, id || null), entry);
            else {
              // To where the chosen one stands: before it on the way up, after it on the way down.
              const ids = sections.map((section) => section.id);
              const down = ids.indexOf(id) > ids.indexOf(entry.id);
              moveTo(moveSection(draft, entry.id, down ? (ids[ids.indexOf(id) + 1] ?? null) : id), entry);
            }
          }}
        />
      ) : shown.kind === "column" ? (
        <ColumnChoice
          names={names}
          when={whenOf(shown.entry)}
          columns={controllingColumns(draft, properties, shown.entry.kind === "property" ? shown.entry.id : undefined)}
          choose={(propertyId) => {
            const { entry } = shown;
            if (propertyId && propertyId === whenOf(entry)?.propertyId) return setScreen(entry);
            setWhen(entry, propertyId ? { propertyId, isAnyOf: [] } : null);
            setScreen(propertyId ? { kind: "values", entry } : entry);
          }}
        />
      ) : (
        <ScrollView
          key={shown.kind}
          style={own.fill}
          contentContainerStyle={own.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          automaticallyAdjustKeyboardInsets
        >
          {shown.kind === "review" && held && (
            <ArrangementReview
              mine={held.document}
              present={present}
              names={names}
              reason={arrangementReason(held, arrangement.locked, t)}
              conflict={isArrangementConflict(held.reason)}
              repair={!!held.document && needsRepair(first, present, properties)}
              busy={busy}
              use={editable ? () => void save(held.document, present) : undefined}
              change={held.document ? () => setScreen(list) : undefined}
              keep={() => void giveUp()}
            />
          )}
          {shown.kind === "review" && failed && <Note alert>{t(failed)}</Note>}
          {shown.kind === "property" && (
            <>
              <MoveKeys move={(by) => moveTo(stepped(shown, by), shown)} />
              <PropertyDetails
                id={shown.id}
                draft={draft}
                name={nameOf(shown)}
                show={(show) => setDraft((now) => showProperty(now, shown.id, show))}
                openMove={() => setScreen({ kind: "move", entry: shown, from: shown })}
              />
              {steps(shown)}
              {controlsSomething(draft, shown.id) ? (
                <Note>{t("arrange.controls", { name: nameOf(shown) })}</Note>
              ) : (
                <>
                  {condition(shown)}
                  {whenOf(shown) && <Note>{t("arrange.tablesHelp")}</Note>}
                </>
              )}
            </>
          )}
          {shown.kind === "section" && (
            <>
              {!shown.added && <MoveKeys move={(by) => moveTo(stepped(shown, by), shown)} />}
              <Field
                label={t("arrange.sectionName")}
                value={sections.find(({ id }) => id === shown.id)!.title}
                placeholder={t("row.properties")}
                maxLength={100}
                returnKeyType="done"
                autoFocus={shown.added}
                onChangeText={(text) => setDraft((now) => renameSection(now, shown.id, text))}
              />
              <SettingsGroup>
                <SwitchRow
                  label={t("arrange.startsFolded")}
                  value={sections.find(({ id }) => id === shown.id)!.folded}
                  change={(folded) => setDraft((now) => foldSection(now, shown.id, folded))}
                  last
                />
              </SettingsGroup>
              {steps(shown)}
              {condition(shown)}
              <SettingsGroup>
                <SettingsRow
                  label={t("arrange.deleteSection")}
                  destructive
                  chevron={false}
                  last
                  press={() => {
                    setDraft(deleteSection(draft, shown.id));
                    setScreen(list);
                  }}
                />
              </SettingsGroup>
              <Note>{t("arrange.deleteSectionHelp", { more: t("arrange.more") })}</Note>
            </>
          )}
        </ScrollView>
      )}
      {notes}
    </Sheet>
  );
}

/** Up and down on a hardware keyboard move what is open. A text field that is being written in keeps its arrow keys. */
function MoveKeys({ move }: { move: (by: -1 | 1) => void }) {
  const keys = useRef<ComponentRef<typeof NativeTaskKeys> & { focus(): Promise<void> }>(null);
  return (
    <NativeTaskKeys
      ref={keys}
      arrowsOnly
      accessible={false}
      pointerEvents="none"
      style={own.keys}
      onLayout={() => void keys.current?.focus()}
      onTaskKey={({ nativeEvent: { key } }) => (key === "previous" || key === "next") && move(key === "previous" ? -1 : 1)}
    />
  );
}

function PropertyDetails({
  id,
  draft,
  name,
  show,
  openMove,
}: {
  id: string;
  draft: PresentationDocument;
  name: string;
  show: (value: (typeof PROPERTY_SHOW)[number]) => void;
  openMove: () => void;
}) {
  const { t } = useAccountPresentation();
  const section = arrangedSections(draft).find(({ items }) => items.some(({ propertyId }) => propertyId === id)) ?? null;
  const now = section?.items.find(({ propertyId }) => propertyId === id)?.show;
  return (
    <>
      <ValueButton label={t("arrange.section")} value={sectionTitle(section, t)} press={openMove} />
      {now && (
        <View style={own.group}>
          <Note>{t("arrange.showProperty", { name })}</Note>
          <Choices
            label={t("arrange.showProperty", { name })}
            hideLabel
            segmented
            choices={PROPERTY_SHOW.map((value) => ({ value, label: t(`arrange.${value}`) }))}
            value={now}
            onChange={show}
          />
        </View>
      )}
    </>
  );
}

function Condition({
  names,
  when,
  columns,
  openColumn,
  openValues,
}: {
  names: Names;
  when: ShowWhen | undefined;
  columns: readonly DatabaseProperty[];
  openColumn: () => void;
  openValues: () => void;
}) {
  const { t } = useAccountPresentation();
  const property = when && names.properties.find(({ id }) => id === when.propertyId);
  if (!columns.length && !when) return <Note>{t("arrange.noColumn")}</Note>;
  return (
    <View style={own.group}>
      <ValueButton label={t("arrange.condition")} value={when ? (property?.name ?? t("arrange.goneColumn")) : t("arrange.noCondition")} press={openColumn} />
      {when && property && canControl(property.type) ? (
        <ValueButton
          label={t("arrange.isAnyOf")}
          value={anyOf(
            when.isAnyOf.map((value) => valueName(property, value, names, t)),
            t,
          )}
          press={openValues}
        />
      ) : (
        when && <Note>{conditionText(when, names, t) ?? t("arrange.whenGone")}</Note>
      )}
      <Note>{t("arrange.guidance")}</Note>
    </View>
  );
}

function ColumnChoice({
  names,
  when,
  columns,
  choose,
}: {
  names: Names;
  when: ShowWhen | undefined;
  columns: readonly DatabaseProperty[];
  choose: (propertyId: string) => void;
}) {
  const { t } = useAccountPresentation();
  // A column that no longer fits stays until another one is chosen.
  const former =
    when && !columns.some(({ id }) => id === when.propertyId)
      ? [{ id: when.propertyId, label: names.properties.find(({ id }) => id === when.propertyId)?.name ?? t("arrange.goneColumn") }]
      : [];
  return (
    <Options
      options={[{ id: "", label: t("arrange.noCondition") }, ...former, ...columns.map(({ id, name }) => ({ id, label: name || t("common.untitled") }))]}
      value={when?.propertyId ?? ""}
      choose={choose}
    />
  );
}

function Options({ options, value, choose }: { options: readonly Choice[]; value?: string; choose: (id: string) => void }) {
  return (
    <FlatList
      style={own.fill}
      contentContainerStyle={own.content}
      data={options}
      keyExtractor={({ id }) => id}
      renderItem={({ item: { id, label } }) => <Action label={label} selected={value === undefined ? undefined : id === value} press={() => choose(id)} />}
    />
  );
}

/** What applying it does to the database's views, for each property whose condition is new or another one. */
function effectsText(effects: ReturnType<typeof useViewEffects>, draft: PresentationDocument, names: Names, t: Translate): string[] {
  if (!effects) return [];
  if (effects === "later") return [t("mobileArrange.viewsFollow")];
  return effects.columns.flatMap(({ propertyId, hidden, kept }) => {
    const when = draft.properties[propertyId];
    const property = names.properties.find(({ id }) => id === propertyId);
    const controlling = names.properties.find(({ id }) => id === when?.propertyId);
    if (!property || !when || !controlling) return [];
    const values = anyOf(
      when.isAnyOf.map((value) => valueName(controlling, value, names, t)),
      t,
    );
    const effect = [hidden && t("arrange.hiddenInViews", { count: hidden }), kept && t("arrange.keptInViews", { count: kept, values })].filter(Boolean);
    return effect.length ? [t("arrange.inViews", { name: property.name, effect: effect.join(" · ") })] : [];
  });
}

const own = StyleSheet.create({
  fill: { flex: 1, minHeight: 0 },
  content: { padding: space[4], gap: space[3] },
  group: { gap: space[2] },
  steps: { flexDirection: "row", flexWrap: "wrap", gap: space[2] },
  end: { gap: space[4], paddingTop: space[4] },
  links: { padding: space[3] },
  keys: { position: "absolute", width: 1, height: 1 },
  notes: { gap: space[2], paddingHorizontal: space[4], paddingVertical: space[2], borderTopWidth: StyleSheet.hairlineWidth },
  effects: { maxHeight: 96, flexGrow: 0 },
});
