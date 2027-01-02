import { useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Keyboard, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { NativeTaskKeys } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices } from "../../account/preferences/SettingsUI";
import { Sheet } from "../../design/Sheet";
import { breakpoints, colors, space } from "../../design/tokens";
import { featureOf } from "../../features/places";
import type { DatabaseProperty, RelatedRow } from "../../reuse/database";
import {
  addLayout,
  addSection,
  addSingle,
  addTab,
  addView,
  arrangedLayout,
  arrangedSections,
  arrangedTabs,
  canControl,
  conditionOf,
  conditionsOf,
  controllingColumns,
  controlsSomething,
  deleteLayout,
  deleteSection,
  deleteTab,
  foldSection,
  heirOf,
  inLayout,
  isLinkColumn,
  isPropertiesSection,
  layoutAlone,
  layoutSections,
  limitLayout,
  limitProperty,
  limitSection,
  missingKinds,
  moveProperty,
  pinnedColumns,
  pinProperty,
  placeOf,
  PRESENTATION_MAX_LAYOUTS,
  PRESENTATION_MAX_PINNED,
  PRESENTATION_MAX_SECTIONS,
  PRESENTATION_MAX_TABS,
  PROPERTY_SHOW,
  renameLayout,
  renameSection,
  renameTab,
  ruledLayouts,
  setWithin,
  showProperty,
  type ListedSection,
  type Place,
  type PresentationDocument,
  type ShowWhen,
  type SingleKind,
  type Step,
  type PluginSection,
  type ViewSection,
} from "../../reuse/presentation";
import type { MessageKey } from "../../reuse/i18n";
import { equalValue, type FieldValue } from "../../sync/editValues";
import { nativePageId } from "../../sync/native";
import type { Translate } from "../../sidebar/model";
import type { DatabaseModel } from "../model";
import { failureKey } from "../refusals";
import { Action, Field, Heading, Note, SettingsGroup, SettingsRow, SwitchRow, ValueButton } from "../view-config/controls";
import type { Arrangement } from "./arrangement";
import { ArrangeHeader } from "./ArrangeHeader";
import { ArrangeLayouts, unusedLayout } from "./ArrangeLayouts";
import { ArrangeList } from "./ArrangeList";
import { ArrangementReview } from "./ArrangementReview";
import { ShownRowsChoice, ViewChoice, ViewDetails } from "./ArrangeView";
import { ConditionValues } from "./ConditionValues";
import { PresentationChanged } from "./document";
import {
  anyOf,
  arranged,
  conditionText,
  draftOf,
  draftProblem,
  dropped,
  elsewhereIn,
  isDrawn,
  kindName,
  layoutName,
  needsRepair,
  onTopOf,
  placeKey,
  placesOf,
  placeText,
  placeTitle,
  sectionDetails,
  sectionsOn,
  sectionTitle,
  stepped,
  tabTitle,
  toPlace,
  valueName,
  type Moved,
  type Names,
} from "./editor";
import { arrangementReason, isArrangementConflict } from "./notSent";
import { Options } from "./Options";
import { useArrangement, useViewEffects } from "./useArrangement";

type Props = {
  model: DatabaseModel;
  databaseId: string;
  online: boolean;
  send: () => void;
  close: () => void;
  /** The layout of the page it was opened from: that one is arranged first. */
  layoutId?: string;
  /** A change in "Not sent" to compare with the present arrangement, and to use, change or give up. */
  heldId?: string;
};

/**
 * "Customise page": the header, the tabs with their two columns, and the order, sections and conditions on the pages of all rows
 * of a database. It has one or more layouts, of which one is arranged at a time. Everything stays here until it is applied, as
 * one document. Its steps are the web editor's (`arrange-page` in packages/shared).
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

/** What has a screen of its own. */
type Entry = Moved | { kind: "layout"; id: string };
type Screen =
  | { kind: "review" | "list" | "header" | "pin" | "layouts" | "newLayout" }
  /** What else can be put into a column. */
  | { kind: "addKind" | "database"; place: Place }
  /** Which of the database's views. */
  | { kind: "view"; place: Place; databaseId: string }
  /** `added`: a section or tab made just now, whose name is asked for. */
  | (Entry & { added?: boolean })
  | { kind: "move"; entry: Moved; from: Screen }
  /** The column a condition asks about, and the values with which it holds. */
  | { kind: "column" | "values"; entry: Entry }
  /** Which rows a section with a view shows. */
  | { kind: "within"; entry: Moved };
const list: Screen = { kind: "list" };
const layouts: Screen = { kind: "layouts" };

const unfinished = (document: PresentationDocument) => conditionsOf(document).some(({ isAnyOf }) => !isAnyOf.length);
const same = (a: PresentationDocument | null, b: PresentationDocument | null) => equalValue(a as FieldValue, b as FieldValue);

function Editor({ model, databaseId, online, send, close, layoutId, heldId, arrangement }: Props & { arrangement: Arrangement }) {
  const { t, scheme } = useAccountPresentation();
  const { width } = useWindowDimensions();
  const { properties, document: present, held, editable } = arrangement;
  /** The person's version as it was not sent, or what is there. */
  const start = (from: PresentationDocument | null) =>
    held?.document ? onTopOf(draftOf(held.document, properties, nativePageId), from, properties) : draftOf(from, properties, nativePageId);
  // The version this was made from, and what it said then.
  const [base, setBase] = useState(present);
  const [first, setFirst] = useState(() => start(present));
  const [whole, setWhole] = useState(first);
  const [chosenLayout, setChosenLayout] = useState(layoutId);
  const layout = whole.layouts.find(({ id }) => id === chosenLayout) ?? arrangedLayout(whole)!;
  // The list, the header and the tabs are of one layout. The steps are given that one alone.
  const draft = useMemo(() => layoutAlone(whole, layout.id), [whole, layout.id]);
  const setDraft = (step: (alone: PresentationDocument) => PresentationDocument) => setWhole((now) => inLayout(now, layout.id, step));
  const [screen, setScreen] = useState<Screen>(heldId ? { kind: "review" } : list);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [failed, setFailed] = useState<MessageKey>();
  // Rows chosen here, by their titles: the copy names them only once the server has this.
  const [chosen, setChosen] = useState<Record<string, RelatedRow>>({});
  // And what is called of a view that was chosen here.
  const [chosenView, setChosenView] = useState<Names["shown"]>({});
  const names: Names = useMemo(
    () => ({
      properties,
      people: arrangement.people,
      databases: arrangement.databases,
      related: { ...chosen, ...arrangement.related },
      shown: { ...chosenView, ...arrangement.shown },
    }),
    [properties, arrangement.people, arrangement.databases, arrangement.related, arrangement.shown, chosen, chosenView],
  );

  const dirty = JSON.stringify(whole) !== JSON.stringify(first);
  const changed = !busy && !same(present, base);
  const take = (from: PresentationDocument | null, document = start(from)) => {
    setBase(from);
    setFirst(document);
    setWhole(document);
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
  const tabs = arrangedTabs(draft);
  const places = placesOf(draft);
  const cards = places.flatMap((place) => sectionsOn(draft, place, properties));
  const links = properties.some(isLinkColumn);
  const effects = useViewEffects(model, databaseId, whole, first, online);
  const broken = (document: PresentationDocument) => needsRepair(document, base, properties);
  const repair = broken(whole);
  const problem = draftProblem(whole);
  const elsewhere = problem === "arrange.chooseValue" ? elsewhereIn(whole, layout.id, unfinished) : repair ? elsewhereIn(whole, layout.id, broken) : undefined;
  // What this iPad can't draw stays as somebody else arranged it. Without a place in the present arrangement it can be taken off.
  const kept = new Set((base?.layouts ?? []).flatMap(layoutSections).map(({ id }) => id));
  const isFixed = (section: ListedSection) => !isDrawn(section) && kept.has(section.id);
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
          setWhole(first);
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
    else if (screen.kind === "column" || screen.kind === "values" || screen.kind === "within") setScreen(screen.entry);
    else if (screen.kind === "database") setScreen({ kind: "addKind", place: screen.place });
    else if (screen.kind === "view") setScreen({ kind: "database", place: screen.place });
    else if (screen.kind === "pin") setScreen({ kind: "header" });
    else setScreen(screen.kind === "layout" || screen.kind === "newLayout" ? layouts : list);
  };

  const moveTo = (next: PresentationDocument, entry: Moved) => {
    if (JSON.stringify(next) === JSON.stringify(draft)) return;
    setDraft(() => next);
    AccessibilityInfo.announceForAccessibility(placeText(next, names, entry, t));
  };
  /** Says where one of a short list stands now. */
  const said = (name: string, section: string, ids: readonly string[], id: string) =>
    AccessibilityInfo.announceForAccessibility(t("arrange.moved", { name, section, position: ids.indexOf(id) + 1, count: ids.length }));

  const whenOf = ({ kind, id }: Entry): ShowWhen | undefined =>
    kind === "property" ? conditionOf(whole, id) : (kind === "layout" ? whole.layouts : cards).find((one) => one.id === id)?.when;
  const setWhen = ({ kind, id }: Entry, when: ShowWhen | null) => {
    if (kind === "layout") setWhole((now) => (when ? limitLayout(now, id, when) : now));
    else setDraft((now) => (kind === "property" ? limitProperty(now, id, when) : limitSection(now, id, when)));
  };

  const nameOf = ({ kind, id }: Entry): string => {
    if (kind === "tab") return tabs.some((tab) => tab.id === id) ? tabTitle(draft, id, t) : "";
    if (kind === "layout") return layoutName(whole, whole.layouts.find((one) => one.id === id) ?? layout, names, t);
    return kind === "section"
      ? sectionTitle(cards.find((section) => section.id === id) ?? null, t, names.databases)
      : (properties.find((property) => property.id === id)?.name ?? "");
  };
  // What is open can be deleted elsewhere.
  const entry = "entry" in screen ? screen.entry : "id" in screen ? screen : undefined;
  const existing = entry && { property: listed, section: cards, tab: tabs, layout: whole.layouts }[entry.kind];
  const gone = (!!existing && !existing.some(({ id }) => id === entry!.id)) || ("place" in screen && !tabs.some(({ id }) => id === screen.place.tab));
  const asked = screen.kind === "values" && entry ? whenOf(entry) : undefined;
  const askedColumn = asked && properties.find(({ id }) => id === asked.propertyId);
  const shown: Screen = gone || (screen.kind === "values" && !(askedColumn && canControl(askedColumn.type))) ? list : screen;
  const inList = shown.kind === "list";
  const titles = {
    review: "mobileArrange.review",
    list: "arrange.title",
    header: "arrange.header",
    pin: "arrange.pin",
    layouts: "arrange.layouts",
    newLayout: "arrange.newLayout",
    addKind: "arrange.addKind",
    database: "arrange.viewDatabase",
    view: "arrange.view",
    within: "arrange.viewItems",
  } as const;
  const title =
    "id" in shown
      ? nameOf(shown)
      : shown.kind === "move"
        ? t("arrange.move", { name: nameOf(shown.entry) })
        : shown.kind === "column"
          ? t(shown.entry.kind === "layout" ? "arrange.layoutRule" : "arrange.condition")
          : shown.kind === "values"
            ? `${askedColumn!.name}: ${t("arrange.isAnyOf")}`
            : t(titles[shown.kind]);

  const columnsFor = (entry: Entry) => controllingColumns(whole, properties, entry.kind === "property" ? entry.id : undefined);
  const condition = (entry: Entry) => (
    <Condition
      names={names}
      when={whenOf(entry)}
      rule={entry.kind === "layout"}
      columns={columnsFor(entry)}
      // Only what is moved: a new section's name isn't asked for again on the way back.
      openColumn={() => setScreen({ kind: "column", entry: { kind: entry.kind, id: entry.id } })}
      openValues={() => setScreen({ kind: "values", entry: { kind: entry.kind, id: entry.id } })}
    />
  );
  const step = (entry: Moved, by: Step) => stepped(draft, properties, entry, by);
  const steps = (entry: Moved) => (
    <View style={own.steps}>
      {([-1, 1] as const).map((by) => {
        const next = step(entry, by);
        return <Action key={by} label={t(by < 0 ? "arrange.moveUp" : "arrange.moveDown")} disabled={next === draft} press={() => moveTo(next, entry)} />;
      })}
    </View>
  );
  const ruled = ruledLayouts(whole);
  const openLayout = (id: string) => {
    setChosenLayout(id);
    setScreen({ kind: "layout", id });
  };
  /** One more, which starts as a copy of the layout that is arranged. */
  const newLayout = (propertyId: string) => {
    const next = addLayout(whole, layout.id, { propertyId, isAnyOf: [] }, "", nativePageId);
    const added = next.layouts.find(({ id }) => !whole.layouts.some((one) => one.id === id));
    if (!added) return setScreen(layouts);
    setWhole(next);
    setChosenLayout(added.id);
    setScreen({ kind: "values", entry: { kind: "layout", id: added.id } });
    AccessibilityInfo.announceForAccessibility(t("arrange.layoutCopied", { name: nameOf({ kind: "layout", id: layout.id }) }));
  };
  const lastPlace = placeOf(draft, sections.at(-1)!.id)!;
  const moreNote = [
    t("arrange.moreHelp"),
    tabs.length > 1
      ? t("arrange.moreOnTab", { more: t("arrange.more"), tab: tabTitle(draft, lastPlace.tab, t) })
      : lastPlace.column === "side" && t("arrange.moreInSide", { more: t("arrange.more") }),
  ]
    .filter(Boolean)
    .join(" ");
  const missing = missingKinds(draft).filter((kind) => kind !== "links" || links);
  // Those linked with this one first, as on the web: their rows are what a page is usually to show.
  const related = new Set(properties.map(({ config }) => config.databaseId));
  const databases = Object.entries(names.databases).sort(([a, x], [b, y]) => Number(related.has(b)) - Number(related.has(a)) || x.localeCompare(y));
  const standard = () =>
    Alert.alert(t("arrange.standard"), t("arrange.standardHelp"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("arrange.standard"), style: "destructive", onPress: () => void save(null) },
    ]);
  const count = arrangement.count;
  const apply = t("arrange.apply", { count });

  const effectLines = inList ? effectsText(effects, whole, names, t) : [];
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
      {problem && (
        <Note alert={problem === "arrange.tooLarge"}>
          {elsewhere ? t("arrange.chooseValueIn", { name: layoutName(whole, elsewhere, names, t) }) : t(problem)}
        </Note>
      )}
      {!problem && repair && (
        <Note>{elsewhere ? t("mobileArrange.repairIn", { name: layoutName(whole, elsewhere, names, t) }) : t("mobileArrange.repair")}</Note>
      )}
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
      primary={inList ? { label: width >= breakpoints.medium ? apply : t("common.save"), enabled: ready, onPress: () => void save(whole) } : undefined}
    >
      {inList ? (
        <ArrangeList
          onDragging={setDragging}
          document={draft}
          names={names}
          actions={{
            open: ({ kind, id }) => setScreen({ kind, id }),
            choose: (entry) => setScreen(entry.kind === "tab" ? entry : { kind: "move", entry, from: list }),
            step: (entry, by) => moveTo(step(entry, by), entry),
            drop: (entry, spot) => moveTo(dropped(draft, entry, spot), entry),
            show: (id, show) => setDraft((now) => showProperty(now, id, show)),
          }}
          fixed={(id) => cards.some((section) => section.id === id && isFixed(section))}
          header={
            <View style={own.group}>
              <Note>{t("arrange.intro", { name: arrangement.title || t("common.untitled") })}</Note>
              <Note>{t("arrange.notSecret")}</Note>
              <SettingsGroup>
                <SettingsRow label={t("arrange.layouts")} value={nameOf({ kind: "layout", id: layout.id })} press={() => setScreen(layouts)} />
                <SettingsRow label={t("arrange.header")} press={() => setScreen({ kind: "header" })} last />
              </SettingsGroup>
              {ruled.length > 0 && <Heading>{t("arrange.pageOf", { name: nameOf({ kind: "layout", id: layout.id }) })}</Heading>}
              <Note>{t("mobileArrange.moveHint")}</Note>
            </View>
          }
          add={(place) => {
            const full = tabs.find(({ id }) => id === place.tab)![place.column].length >= PRESENTATION_MAX_SECTIONS;
            const spoken = (label: string) => `${label}: ${placeTitle(draft, place, t)}`;
            return (
              <View style={own.group}>
                <View style={own.steps}>
                  <Action
                    label={t("arrange.addSection")}
                    spoken={spoken(t("arrange.addSection"))}
                    disabled={full}
                    press={() => {
                      const id = nativePageId();
                      setDraft((now) => addSection(now, () => id, "", place));
                      setScreen({ kind: "section", id, added: true });
                    }}
                  />
                  <Action
                    label={t("arrange.addKind")}
                    spoken={spoken(t("arrange.addKind"))}
                    disabled={full}
                    press={() => setScreen({ kind: "addKind", place })}
                  />
                </View>
                {full && <Note>{t("arrange.tooManySections", { count: PRESENTATION_MAX_SECTIONS })}</Note>}
              </View>
            );
          }}
          addTab={
            <View style={own.group}>
              <Action
                label={t("arrange.addTab")}
                disabled={tabs.length >= PRESENTATION_MAX_TABS}
                press={() => {
                  const id = nativePageId();
                  setDraft((now) => addTab(now, () => id));
                  setScreen({ kind: "tab", id, added: true });
                }}
              />
              <Note>{tabs.length >= PRESENTATION_MAX_TABS ? t("arrange.tooManyTabs", { count: PRESENTATION_MAX_TABS }) : t("arrange.tabsHelp")}</Note>
              {(tabs.length > 1 || tabs[0]!.side.length > 0 || pinnedColumns(draft, listed).length > 0) && <Note>{t("arrange.typedHelp")}</Note>}
            </View>
          }
          more={moreNote}
          footer={
            <View style={own.end}>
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
              ? [
                  ...sections.map((section) => ({
                    id: section.id,
                    // Several can have the same name, on different tabs.
                    label: [sectionTitle(section, t), places.length > 2 && placeTitle(draft, placeOf(draft, section.id)!, t)].filter(Boolean).join(" · "),
                  })),
                  { id: "", label: t("arrange.more") },
                ]
              : places.flatMap((place) =>
                  place.column === "side" && cards.some(({ id, kind }) => id === shown.entry.id && kind === "text")
                    ? []
                    : [{ id: placeKey(place), label: placeTitle(draft, place, t) }],
                )
          }
          value={
            shown.entry.kind === "property"
              ? (sections.find(({ items }) => items.some(({ propertyId }) => propertyId === shown.entry.id))?.id ?? "")
              : placeKey(placeOf(draft, shown.entry.id)!)
          }
          choose={(id) => {
            const { entry } = shown;
            setScreen(shown.from);
            if (entry.kind === "property") return moveTo(moveProperty(draft, entry.id, id || null), entry);
            const place = places.find((one) => placeKey(one) === id)!;
            // Where it is already, it keeps its place.
            if (placeKey(placeOf(draft, entry.id)!) !== id) moveTo(toPlace(draft, entry.id, place), entry);
          }}
        />
      ) : shown.kind === "addKind" ? (
        <Options
          options={[
            ...missing.map((kind) => ({ id: kind as string, label: kindName(kind, t) })),
            { id: "view", label: t("arrange.addView") },
          ]}
          choose={(kind) => {
            if (kind === "view") return setScreen({ kind: "database", place: shown.place });
            const id = nativePageId();
            setScreen(list);
            moveTo(
              addSingle(draft, () => id, kind as SingleKind, shown.place),
              { kind: "section", id },
            );
          }}
        />
      ) : shown.kind === "database" ? (
        <Options
          options={databases.map(([id, name]) => ({ id, label: name || t("common.untitled") }))}
          choose={(id) => setScreen({ kind: "view", place: shown.place, databaseId: id })}
        />
      ) : shown.kind === "view" ? (
        <ViewChoice
          model={model}
          databaseId={shown.databaseId}
          hostId={databaseId}
          online={online}
          choose={(view, called) => {
            const id = nativePageId();
            setChosenView((now) => ({ ...now, ...called }));
            moveTo(addView(draft, shown.place, { id, databaseId: shown.databaseId, ...view }), { kind: "section", id });
            setScreen({ kind: "section", id, added: true });
          }}
        />
      ) : shown.kind === "within" ? (
        <ShownRowsChoice
          model={model}
          section={cards.find(({ id }) => id === shown.entry.id) as ViewSection}
          hostId={databaseId}
          online={online}
          choose={(within, called) => {
            setChosenView((now) => ({ ...now, ...called }));
            setDraft((now) => setWithin(now, shown.entry.id, within));
            setScreen(shown.entry);
          }}
        />
      ) : shown.kind === "pin" ? (
        <Options
          options={listed.flatMap(({ id, name, type }) =>
            type === "title" || pinnedColumns(draft, listed).includes(id) ? [] : [{ id, label: name || t("common.untitled") }],
          )}
          choose={(id) => {
            const next = pinProperty(draft, listed, id, null, { max: PRESENTATION_MAX_PINNED, newId: nativePageId });
            setScreen({ kind: "header" });
            setDraft(() => next);
            said(nameOf({ kind: "property", id }), t("arrange.pinned"), pinnedColumns(next, listed), id);
          }}
        />
      ) : shown.kind === "newLayout" ? (
        <Options options={controllingColumns(whole, properties).map(({ id, name }) => ({ id, label: name || t("common.untitled") }))} choose={newLayout} />
      ) : shown.kind === "column" ? (
        <ColumnChoice
          names={names}
          when={whenOf(shown.entry)}
          rule={shown.entry.kind === "layout"}
          columns={columnsFor(shown.entry)}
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
          {shown.kind === "header" && (
            <ArrangeHeader
              draft={draft}
              properties={listed}
              change={setDraft}
              moved={(next, id) => {
                setDraft(() => next);
                said(nameOf({ kind: "property", id }), t("arrange.pinned"), pinnedColumns(next, listed), id);
              }}
              openPin={() => setScreen({ kind: "pin" })}
            />
          )}
          {shown.kind === "layouts" && (
            <ArrangeLayouts
              document={whole}
              shown={layout.id}
              names={names}
              open={openLayout}
              moved={(next, id) => {
                setWhole(next);
                said(
                  nameOf({ kind: "layout", id }),
                  t("arrange.layouts"),
                  ruledLayouts(next).map((one) => one.id),
                  id,
                );
              }}
              add={() => setScreen({ kind: "newLayout" })}
            />
          )}
          {shown.kind === "layout" && (
            <LayoutDetails
              document={whole}
              id={shown.id}
              names={names}
              condition={condition(shown)}
              rename={(name) => setWhole((now) => renameLayout(now, shown.id, name))}
              arrange={() => setScreen(list)}
              duplicate={newLayout}
              remove={() => {
                setWhole((now) => deleteLayout(now, shown.id));
                setChosenLayout(undefined);
                setScreen(layouts);
              }}
            />
          )}
          {shown.kind === "tab" && (
            <>
              {!shown.added && <MoveKeys move={(by) => moveTo(step(shown, by), shown)} />}
              <Field
                label={t("arrange.tabName")}
                value={tabs.find(({ id }) => id === shown.id)!.name}
                placeholder={nameOf(shown)}
                maxLength={100}
                returnKeyType="done"
                autoFocus={shown.added}
                onChangeText={(text) => setDraft((now) => renameTab(now, shown.id, text))}
              />
              {steps(shown)}
              {tabs.length > 1 && (
                <>
                  <SettingsGroup>
                    <SettingsRow
                      label={t("arrange.deleteTab", { name: nameOf(shown) })}
                      destructive
                      disabled={deleteTab(draft, shown.id) === draft}
                      chevron={false}
                      last
                      press={() => {
                        setDraft((now) => deleteTab(now, shown.id));
                        setScreen(list);
                      }}
                    />
                  </SettingsGroup>
                  <Note>{t("arrange.deleteTabHelp", { tab: tabTitle(draft, heirOf(draft, shown.id)!.id, t) })}</Note>
                </>
              )}
            </>
          )}
          {shown.kind === "property" && (
            <>
              <MoveKeys move={(by) => moveTo(step(shown, by), shown)} />
              <PropertyDetails
                id={shown.id}
                draft={draft}
                name={nameOf(shown)}
                show={(show) => setDraft((now) => showProperty(now, shown.id, show))}
                openMove={() => setScreen({ kind: "move", entry: shown, from: shown })}
              />
              {steps(shown)}
              {controlsSomething(whole, shown.id) ? (
                <Note>{t("arrange.controls", { name: nameOf(shown) })}</Note>
              ) : (
                <>
                  {condition(shown)}
                  {whenOf(shown) && ruled.length > 0 && <Note>{t("arrange.everyLayout")}</Note>}
                  {whenOf(shown) && <Note>{t("arrange.tablesHelp")}</Note>}
                </>
              )}
            </>
          )}
          {shown.kind === "section" && (
            <SectionDetails
              section={cards.find(({ id }) => id === shown.id)!}
              added={shown.added}
              names={names}
              keys={!shown.added && <MoveKeys move={(by) => moveTo(step(shown, by), shown)} />}
              place={
                <ValueButton
                  label={t("mobileArrange.place")}
                  value={placeTitle(draft, placeOf(draft, shown.id)!, t)}
                  press={() => setScreen({ kind: "move", entry: { kind: "section", id: shown.id }, from: { kind: "section", id: shown.id } })}
                />
              }
              steps={steps(shown)}
              condition={condition(shown)}
              view={(section) => (
                <ViewDetails
                  model={model}
                  section={section}
                  hostId={databaseId}
                  title={names.databases[section.databaseId]}
                  online={online}
                  openRows={() => setScreen({ kind: "within", entry: { kind: "section", id: section.id } })}
                />
              )}
              only={sections.length < 2}
              rename={(title) => setDraft((now) => renameSection(now, shown.id, title))}
              fold={(folded) => setDraft((now) => foldSection(now, shown.id, folded))}
              remove={() => {
                setDraft((now) => deleteSection(now, shown.id));
                setScreen(list);
              }}
            />
          )}
        </ScrollView>
      )}
      {notes}
    </Sheet>
  );
}

/** A section: with properties, whatever can be set of one; of another kind, its place. */
function SectionDetails({
  section,
  added,
  names,
  keys,
  place,
  steps,
  condition,
  view,
  only,
  rename,
  fold,
  remove,
}: {
  section: ListedSection;
  added?: boolean;
  names: Names;
  keys: ReactNode;
  place: ReactNode;
  steps: ReactNode;
  condition: ReactNode;
  view: (section: ViewSection) => ReactNode;
  /** The last one with properties always stays. */
  only: boolean;
  rename: (title: string) => void;
  fold: (folded: boolean) => void;
  remove: () => void;
}) {
  const { t } = useAccountPresentation();
  const more = t("arrange.more");
  const name = sectionTitle(section, t, names.databases);
  const removal = (label: string) => (
    <SettingsGroup>
      <SettingsRow label={label} destructive chevron={false} last press={remove} />
    </SettingsGroup>
  );
  // One that this iPad can't draw and that isn't in the present arrangement.
  if (!isDrawn(section))
    return (
      <>
        <Note>{sectionDetails(section, names, t, false)}</Note>
        {removal(t("arrange.removeSection", { name }))}
      </>
    );
  if (!isPropertiesSection(section) && section.kind !== "view" && section.kind !== "plugin")
    return (
      <>
        {keys}
        <Note>{section.kind === "links" ? sectionDetails(section, names, t) : t(`arrange.${section.kind}Help`)}</Note>
        {place}
        {steps}
        {section.kind !== "text" && removal(t("arrange.removeSection", { name }))}
      </>
    );
  const properties = isPropertiesSection(section);
  return (
    <>
      {keys}
      <Field
        label={t("arrange.sectionName")}
        value={section.title}
        placeholder={sectionTitle({ ...section, title: "" }, t, names.databases)}
        maxLength={100}
        returnKeyType="done"
        autoFocus={added}
        onChangeText={rename}
      />
      {properties && (
        <SettingsGroup>
          <SwitchRow label={t("arrange.startsFolded")} value={section.folded} change={fold} last />
        </SettingsGroup>
      )}
      {section.kind === "view" && view(section as ViewSection)}
      {section.kind === "plugin" && !featureOf(section as PluginSection) && <Note>{t("arrange.pluginHelp", { name: (section as PluginSection).pluginId })}</Note>}
      {place}
      {steps}
      {condition}
      {!(properties && only) && removal(properties ? t("arrange.deleteSection") : t("arrange.removeSection", { name }))}
      {properties && <Note>{t(only ? "arrange.lastSection" : "arrange.deleteSectionHelp", { more })}</Note>}
    </>
  );
}

/** A layout: its name, the rule that says which items it is for, and its page. The one without a rule is for all others. */
function LayoutDetails({
  document,
  id,
  names,
  condition,
  rename,
  arrange,
  duplicate,
  remove,
}: {
  document: PresentationDocument;
  id: string;
  names: Names;
  condition: ReactNode;
  rename: (name: string) => void;
  arrange: () => void;
  /** With a rule on the same column. */
  duplicate: (propertyId: string) => void;
  remove: () => void;
}) {
  const { t } = useAccountPresentation();
  const layout = document.layouts.find((one) => one.id === id)!;
  const unused = unusedLayout(document, layout, names);
  return (
    <>
      <Field
        label={t("arrange.layoutName")}
        value={layout.name}
        placeholder={layoutName(document, { ...layout, name: "" }, names, t)}
        maxLength={100}
        returnKeyType="done"
        onChangeText={rename}
      />
      {layout.when ? condition : <Note>{t("arrange.otherItemsHelp")}</Note>}
      {unused && <Note alert>{t(unused)}</Note>}
      <Action label={t("mobileArrange.arrangeLayout")} press={arrange} />
      {layout.when && (
        <SettingsGroup>
          <SettingsRow
            label={t("arrange.duplicateLayout")}
            press={() => duplicate(layout.when!.propertyId)}
            disabled={document.layouts.length >= PRESENTATION_MAX_LAYOUTS}
            chevron={false}
          />
          <SettingsRow label={t("arrange.deleteLayout")} press={remove} destructive chevron={false} last />
        </SettingsGroup>
      )}
    </>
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
  rule,
  columns,
  openColumn,
  openValues,
}: {
  names: Names;
  when: ShowWhen | undefined;
  /** Of a layout, which can't be without one. */
  rule: boolean;
  columns: readonly DatabaseProperty[];
  openColumn: () => void;
  openValues: () => void;
}) {
  const { t } = useAccountPresentation();
  const property = when && names.properties.find(({ id }) => id === when.propertyId);
  if (!columns.length && !when) return <Note>{t("arrange.noColumn")}</Note>;
  return (
    <View style={own.group}>
      <ValueButton
        label={t(rule ? "arrange.layoutRule" : "arrange.condition")}
        value={when ? (property?.name ?? t("arrange.goneColumn")) : t("arrange.noCondition")}
        press={openColumn}
      />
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
      {!rule && <Note>{t("arrange.guidanceLayouts")}</Note>}
    </View>
  );
}

function ColumnChoice({
  names,
  when,
  rule,
  columns,
  choose,
}: {
  names: Names;
  when: ShowWhen | undefined;
  rule: boolean;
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
      options={[
        ...(rule ? [] : [{ id: "", label: t("arrange.noCondition") }]),
        ...former,
        ...columns.map(({ id, name }) => ({ id, label: name || t("common.untitled") })),
      ]}
      value={when?.propertyId ?? ""}
      choose={choose}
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
  keys: { position: "absolute", width: 1, height: 1 },
  notes: { gap: space[2], paddingHorizontal: space[4], paddingVertical: space[2], borderTopWidth: StyleSheet.hairlineWidth },
  effects: { maxHeight: 96, flexGrow: 0 },
});
