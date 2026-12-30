import { useContext, useEffect, useState, type ReactNode, type Ref } from "react";
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { copyShellText } from "../../../modules/shell";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import type { DownloadQueue } from "../../downloads/queue";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import type { MessageKey } from "../../reuse/i18n";
import type { PageRole } from "../../reuse/sharing";
import type { PageKind } from "../../reuse/sidebar";
import { flushDocumentDrafts, openDocumentDrafts, openDocumentEditing } from "../../sync/native";
import { PaneHeightContext } from "../../tabs/PaneScroll";
import { ScrollerContext, useScroller } from "../../tabs/scroller";
import type { DocumentDrafts } from "../drafts";
import { useLinkedPages } from "../linkedPages";
import type { Place } from "../places";
import { typeStyle } from "../read/Prose";
import { DocumentEditor, type DocumentControl } from "./DocumentEditor";
import type { DocumentEditing } from "./editing";

type Props = {
  pageId: string;
  pages: ReadonlyMap<string, { title: string; kind?: PageKind; parentId?: string | null; pageType?: string | null; role?: PageRole; locked?: boolean }> | undefined;
  /** The page as its database shows it, where the catalog does not list it (`rowFrame`). */
  row?: { role: PageRole; locked?: boolean };
  /** The editor fills its parent instead of the rest of the pane below the page's cover and title. */
  fill?: boolean;
  queue: DownloadQueue | undefined;
  /** Where in the page to open it. */
  place?: Place;
  control?: Ref<DocumentControl>;
  onTyping?: (typing: boolean) => void;
  /**
   * The read view: with `LocalDocument` as before (`true`), or alone, under the editor. `editable`: this page shows the
   * editor once a draft in `LocalDocument` retires, so the draft may do that while it is open (`DocumentDrafts.retain`).
   */
  read: (local: boolean, editable?: boolean) => ReactNode;
};

type Choice =
  | { pageId: string; kind: "draft" }
  | { pageId: string; kind: "editor"; drafts: DocumentDrafts; editing: DocumentEditing; recovered?: { text: string; issue?: string } };

function sameChoice(a: Choice | undefined, b: Choice) {
  if (!a || a.pageId !== b.pageId || a.kind !== b.kind) return false;
  if (a.kind === "draft" || b.kind === "draft") return true;
  return a.editing === b.editing && a.recovered?.text === b.recovered?.text && a.recovered?.issue === b.recovered?.issue;
}

/**
 * The editable page: the native editor, or `LocalDocument` as before for a page created on this iPad whose draft has
 * not retired. Text typing could not keep (recovery text) is offered above the editor.
 */
export function EditablePage({ pageId, pages, row, fill, queue, place, control, onTyping, read }: Props) {
  const { account } = useAccountPreferences();
  const identity = account?.identity;
  const presentation = useAccountPresentation();
  const plugins = usePluginCatalog();
  const [choice, setChoice] = useState<Choice>();
  const [failed, setFailed] = useState(false);
  // Counts the account's editing sessions destroyed under this page: each time, it asks for them again.
  const [opening, setOpening] = useState(0);

  useEffect(() => {
    if (!identity || !queue) return;
    let live = true;
    let stop: (() => void) | undefined;
    let stopDestroyed: (() => void) | undefined;
    setFailed(false);
    let reading: Promise<void> | undefined;
    let again = false;
    // Counts the locks and releases of the page's edits: a read that began before one says nothing about it.
    let access = 0;
    void Promise.all([openDocumentDrafts(identity), openDocumentEditing(identity, queue)])
      .then(([drafts, editing]) => {
        if (!live) return;
        // Recovery, sign-out or another download queue closes the account's sessions: open them again, or show the
        // read view if the account cannot edit now, rather than a closed session with no banner.
        stopDestroyed = editing.onDestroyed(() => live && setOpening((count) => count + 1));
        const choose = async () => {
          do {
            again = false;
            const began = access;
            const value = await drafts.read(pageId);
            if (!live) return;
            if (began !== access) {
              again = true;
              continue;
            }
            // A draft that has not retired keeps the drafts' path, LocalDocument, as before.
            const next: Choice =
              value && !value.recovered
                ? { pageId, kind: "draft" }
                : { pageId, kind: "editor", drafts, editing, recovered: value && { text: value.text, issue: value.issue } };
            setChoice((previous) => (sameChoice(previous, next) ? previous : next));
          } while (again && live);
        };
        // The drafts' tables change with every journaled keystroke: one read at a time, and one more after it.
        const read = () => {
          if (reading) {
            again = true;
            return reading;
          }
          reading = choose().finally(() => (reading = undefined));
          return reading;
        };
        stop = drafts.subscribe(pageId, (accessChanged) => {
          if (accessChanged) {
            // The recovered text goes at once, before the read says whether it may still be shown.
            access++;
            setChoice((previous) => (previous?.kind === "editor" && previous.recovered ? { ...previous, recovered: undefined } : previous));
          }
          void read().catch(() => undefined);
        });
        return read();
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
      stop?.();
      stopDestroyed?.();
    };
  }, [identity, queue, pageId, opening]);

  const links = useLinkedPages(pageId, pages);
  const editing = choice?.kind === "editor" ? choice.editing : undefined;
  // The editor's labels follow the account's language, date order, catalog titles and plugins.
  useEffect(() => {
    editing?.setLabels({
      t: presentation.t,
      locale: presentation.locale,
      dateOrder: presentation.dateOrder,
      pageTitle: links.title,
      pageItem: links.item,
      pluginName: (name) => plugins?.find((plugin) => plugin.blocks.includes(name))?.name,
    });
  }, [editing, presentation, links, plugins]);

  const pane = useContext(PaneHeightContext);
  const [top, setTop] = useState(0);
  // Below the cover and title, the editor takes the rest of the pane: the text view is the only scroller of the text.
  const size = fill ? styles.fill : { height: Math.max(MIN_EDITOR_HEIGHT, (pane ?? DEFAULT_EDITOR_HEIGHT) - top) };
  const frame = (child: ReactNode) => (
    <View style={size} onLayout={fill ? undefined : ({ nativeEvent }) => setTop(nativeEvent.layout.y)}>
      {child}
    </View>
  );
  // What stands here instead of the editor has no scroll view of its own.
  const instead = (child: ReactNode) => (fill ? <Scrolled>{child}</Scrolled> : child);
  if (failed || !identity || !queue) return instead(read(true));
  if (choice?.pageId !== pageId) return frame(<Pending />);
  if (choice.kind === "draft") return instead(read(true, true));
  const flush = () => void flushDocumentDrafts(identity)?.catch(() => undefined);
  const catalog = pages?.get(pageId) ?? row;
  const locked = catalog?.locked === true && (catalog.role === "full" || catalog.role === "editor");
  return frame(
    <>
      {choice.recovered && <RecoveredText pageId={pageId} drafts={choice.drafts} recovered={choice.recovered} />}
      <DocumentEditor pageId={pageId} editing={choice.editing} pages={pages} links={links} flush={flush} locked={locked} place={place} control={control} onTyping={onTyping} readView={read(false)} />
    </>,
  );
}

function Scrolled({ children }: { children: ReactNode }) {
  const scroller = useScroller();
  return (
    <ScrollerContext.Provider value={scroller}>
      <ScrollView
        ref={scroller.view}
        style={styles.fill}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        onLayout={({ nativeEvent }) => {
          scroller.height = nativeEvent.layout.height;
        }}
        onScrollBeginDrag={scroller.dragged}
      >
        {children}
      </ScrollView>
    </ScrollerContext.Provider>
  );
}

function Pending() {
  const { t, scheme } = useAccountPresentation();
  return (
    <View style={styles.status} accessible accessibilityRole="progressbar" accessibilityLabel={t("common.loading")}>
      <ActivityIndicator color={colors.labelSecondary[scheme]} />
    </View>
  );
}

/**
 * Typing the editor could not keep, offered once with Copy and Discard: only its characters, as the message says. The
 * page itself shows below, in the editor.
 */
function RecoveredText({ pageId, drafts, recovered }: { pageId: string; drafts: DocumentDrafts; recovered: { text: string; issue?: string } }) {
  const { t, scheme } = useAccountPresentation();
  const failed = () => Alert.alert(t("mobileSidebar.editFailed"));
  const issue: MessageKey =
    recovered.issue === "dependencies" || recovered.issue === "ended"
      ? `mobileDocumentEditor.recovered.${recovered.issue}`
      : recovered.issue === "gone" || recovered.issue === "generation"
        ? `documentReader.draft.${recovered.issue}`
        : "mobileDocumentEditor.recovered.other";
  const action = (label: string, press: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} style={styles.action} onPress={press}>
      <Text style={{ color: colors.tint[scheme] }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={[styles.recovered, { backgroundColor: colors.fillSecondary[scheme] }]}>
      <Text dynamicTypeRamp="subheadline" style={[typeStyle(typography.stateMessage), { color: colors.labelPrimary[scheme] }]}>
        {`${t(issue)} ${t("mobileDocumentEditor.recoveredNote")}`}
      </Text>
      {!!recovered.text && (
        <ScrollView style={styles.recoveredText}>
          <Text selectable style={{ color: colors.labelPrimary[scheme] }}>
            {recovered.text}
          </Text>
        </ScrollView>
      )}
      <View style={styles.actions}>
        {/* Read again as it is pressed: access can have ended since the text was shown. */}
        {!!recovered.text && action(t("documentReader.copyDraft"), () =>
          void drafts.read(pageId).then((value) => (value?.recovered && value.text ? copyShellText(value.text) : undefined)).catch(failed))}
        {action(t("documentReader.discardDraft"), () =>
          Alert.alert(t("documentReader.discardDraft"), t("documentReader.confirmDiscard"), [
            { text: t("common.cancel"), style: "cancel" },
            { text: t("documentReader.discardDraft"), style: "destructive", onPress: () => void drafts.discard(pageId).catch(failed) },
          ]),
        )}
      </View>
    </View>
  );
}

/** The editor's height when the pane is short or not measured yet. */
const MIN_EDITOR_HEIGHT = 320;
const DEFAULT_EDITOR_HEIGHT = 640;

const styles = StyleSheet.create({
  status: { flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min },
  fill: { flex: 1, minHeight: 0 },
  recovered: { borderRadius: radius.card, padding: space[3], gap: space[2], marginBottom: space[2] },
  recoveredText: { maxHeight: 160 },
  actions: { flexDirection: "row", flexWrap: "wrap", columnGap: space[4] },
  action: { minHeight: hitTarget.min, justifyContent: "center" },
});
