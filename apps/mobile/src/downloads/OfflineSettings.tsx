import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Alert, FlatList, StyleSheet, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { SearchField } from "../../modules/controls";
import { isCurrentAccountProfile, useAccountProfile } from "../account/profile/current";
import { connection } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsHeader } from "../account/preferences/SettingsHeader";
import { Choices, SettingsButton, SettingsGroup, SettingsSwitch, SettingsText, styles as controlStyles } from "../account/preferences/SettingsUI";
import { SettingsCell, SettingsRow, SettingsSection } from "../design/SettingsList";
import { colors, hitTarget, layout, space, typeScale } from "../design/tokens";
import { useDownloadQueue, useDownloadView } from "./context";
import { foreground, observeForeground } from "./foreground";
import { reasons, pauses } from "./messages";
import { intlLocale } from "../reuse/i18n";
import { DownloadItem } from "./DownloadItem";
import { downloadHierarchy, pinState, selectionKey, spaceSummaries, visibleDownloads } from "./hierarchy";
import { bodyKind, type Selection } from "./model";
import { DownloadFailure } from "./wire";
import type { DownloadQueue } from "./queue";

const mib = 1024 * 1024;
/** The storage limits offered: automatic, then common sizes, plus the current one if it is a custom size. */
export function budgetOptions(current: number | null): (number | null)[] {
  const sizes = [256, 512, 1024, 2048, 5120, 10240, 20480].map((size) => size * mib);
  if (current !== null && !sizes.includes(current)) sizes.push(current);
  return [null, ...sizes.sort((a, b) => a - b)];
}
export type OfflineSettingsController = Pick<DownloadQueue, "subscribe" | "getSnapshot" | "pin" | "removeDownloads" | "settings" | "retry"> &
  Partial<Pick<DownloadQueue, "settingsSource">>;
type Props = { goBack: () => void; controller?: OfflineSettingsController };

export function OfflineSettings(props: Props) {
  const accountQueue = useDownloadQueue();
  if (props.controller) return <Settings {...props} />;
  return <AccountSettings {...props} controller={accountQueue} />;
}

function AccountSettings(props: Props) {
  const { account } = useAccountPreferences();
  return account ? <SignedIn key={accountKey(account.identity)} {...props} identity={account.identity} /> : <Settings goBack={props.goBack} />;
}

function SignedIn({ identity, ...props }: Props & { identity: AccountIdentity }) {
  // Observe the existing signed profile only. Opening Settings must not fetch one.
  const snapshot = useAccountProfile(identity, connection);
  const { profile, requiresProfile } = snapshot;
  const guest = profile ? profile.role === "guest" : requiresProfile;
  return <Settings {...props} guest={guest} profileCurrent={() => isCurrentAccountProfile(identity, snapshot)} />;
}

const noSource = { subscribe: () => () => {}, getSnapshot: () => "locked" as const };
const emptyHierarchy: ReturnType<typeof downloadHierarchy> = { roots: [], nodes: new Map() };

function Settings({ goBack, controller: queue, guest, profileCurrent }: Props & { guest?: boolean; profileCurrent?: () => boolean }) {
  const view = useDownloadView(queue);
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const pane = Math.min(width, layout.sheet.formWidth) - space[5] * 2;
  const compact = fontScale >= typeScale.accessibility || pane < layout.panes.minWidth;
  const reserved = hitTarget.min * 2 + space[5] + layout.sidebarRow.minTitleWidth * Math.max(1, fontScale);
  const indentLimit = Math.max(0, pane - reserved);
  const [query, setQuery] = useState("");
  const [onlySaved, setOnlySaved] = useState(false);
  const [toggled, setToggled] = useState(new Set<string>());
  const [filtered, setFiltered] = useState(new Set<string>());
  const [error, setError] = useState<"unsent" | "save">();
  const [attempt, setAttempt] = useState(0);
  const allowed = !!queue && view.paused !== "account";
  const inForeground = useSyncExternalStore(observeForeground, foreground);
  const source = useMemo(() => (inForeground && allowed && queue.settingsSource?.()) || noSource, [inForeground, allowed, queue, attempt]);
  const local = useSyncExternalStore(source.subscribe, source.getSnapshot);
  const { catalog, catalogSpaces } = view;
  const hierarchy = useMemo(() => {
    if (!allowed || typeof local === "string") return emptyHierarchy;
    return downloadHierarchy(local, { catalog, catalogSpaces }, guest, t);
  }, [local, allowed, catalog, catalogSpaces, guest, t]);
  const pins = useMemo(() => pinState(view, hierarchy.nodes), [view, hierarchy]);
  const summaries = useMemo(() => spaceSummaries(view, hierarchy.nodes), [view, hierarchy]);
  const filtering = !!query.trim() || onlySaved;
  // Byte progress must not rebuild a large search result on every publication.
  const savedPages = onlySaved ? view.pages : undefined;
  const savedPins = onlySaved ? view.pins : undefined;
  const rows = useMemo(() => {
    const direct = savedPins && new Set(savedPins.map(selectionKey));
    const saved = (target: Selection) => !!direct?.has(selectionKey(target)) || (target.kind === "page" && !!savedPages?.has(target.id));
    return visibleDownloads(hierarchy.roots, filtering ? filtered : toggled, query, locale, savedPages ? saved : undefined);
  }, [hierarchy, filtering, filtered, toggled, query, locale, savedPins, savedPages]);
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(locale, dateOrder), { dateStyle: "medium", timeStyle: "short" }), [locale, dateOrder]);
  const number = useMemo(() => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }), [locale]);
  const formatMiB = (bytes: number) => t("mobileDownloads.mib", { count: number.format(bytes / mib) });
  const format = (bytes: number) => (bytes > 0 && bytes < mib / 100 ? t("mobileDownloads.bytes", { count: number.format(bytes) }) : formatMiB(bytes));
  const save = (work: Promise<void> | undefined) => {
    setError(undefined);
    void work?.catch((error: unknown) => setError(error instanceof DownloadFailure && error.reason === "unsent" ? "unsent" : "save"));
  };

  // Alerts can outlive a row, an authorization change or the entire account.
  // A queue replan alone needn't dismiss an otherwise valid confirmation.
  const managing = useRef<{ page: Selection; id: string; direct: boolean } | undefined>(undefined);
  useLayoutEffect(() => {
    // Removing and later restoring a pin must not revive the old alert.
    const prompt = managing.current;
    if (!prompt) return;
    const state = pins(prompt.page);
    if (state.space?.id !== prompt.id || state.direct !== prompt.direct) managing.current = undefined;
  }, [pins]);
  const latest = useRef<{ queue: typeof queue; hierarchy: typeof hierarchy; catalog: typeof catalog; catalogSpaces: typeof catalogSpaces } | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    latest.current = { queue, hierarchy, catalog, catalogSpaces };
    return () => {
      latest.current = undefined;
    };
  }, [queue, hierarchy, catalog, catalogSpaces]);
  function current(selection?: Selection) {
    const active = latest.current;
    if (!allowed || !queue || active?.queue !== queue || source.getSnapshot() !== local || profileCurrent?.() === false) return;
    const now = queue.getSnapshot();
    if (now.paused === "account" || now.catalog !== active.catalog || now.catalogSpaces !== active.catalogSpaces) return;
    const { nodes } = active.hierarchy;
    if (!selection) return { view: now };
    if (!foreground() || !nodes.get(selectionKey(selection))?.target) return;
    const before = pins(selection);
    const state = pinState(now, nodes)(selection);
    if (state.direct !== before.direct || state.space?.id !== before.space?.id) return;
    return { view: now, state };
  }
  function updateSettings(change: Partial<typeof view.settings>) {
    const now = current();
    if (now) save(queue?.settings({ ...now.view.settings, ...change }));
  }
  function pin(selection: Selection, on: boolean) {
    const state = current(selection)?.state;
    if (state && state.direct !== on) save(queue?.pin(selection, on));
  }
  function manage(page: Selection, id: string) {
    const target = { kind: "space", id } as const;
    const node = hierarchy.nodes.get(selectionKey(target));
    const state = current(page)?.state;
    if (!node || state?.space?.id !== id) return;
    const prompt = { page, id, direct: state.direct };
    managing.current = prompt;
    const finish = (unpin: boolean) => {
      if (managing.current !== prompt) return;
      managing.current = undefined;
      if (unpin && current(page)?.state?.space?.id === id) save(queue?.pin(target, false, page.id));
    };
    Alert.alert(node.title, t("mobileDownloads.selectionHelp"), [
      { text: t("common.cancel"), style: "cancel", onPress: () => finish(false) },
      { text: t("mobileDownloads.unpin"), onPress: () => finish(true) },
    ]);
  }
  function remove(selection: Selection, title: string) {
    if (!current(selection)?.view.pages.get(selection.id)?.canRemove) return;
    Alert.alert(t("mobileDownloads.remove"), t("mobileDownloads.confirmRemove", { title }), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("mobileDownloads.remove"),
        style: "destructive",
        onPress: () => {
          const now = current(selection);
          if (now?.view.pages.get(selection.id)?.canRemove) save(queue?.removeDownloads(selection));
        },
      },
    ]);
  }

  const emptyLabel = () => {
    if (!allowed || local === "locked") return t("mobileDownloads.accountPaused");
    if (local === "loading") return t("common.loading");
    if (local === "error") return t("mobileSidebar.loadFailed");
    return t(filtering ? "search.noResults" : "tree.empty");
  };

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.sidebarBackground[scheme] }]}>
      <SettingsHeader title={t("mobileDownloads.title")} goBack={goBack} />
      <FlatList
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
        ListHeaderComponent={
          <View style={styles.header}>
            <SettingsSection
              scheme={scheme}
              header={t("mobileDownloads.storage")}
              footer={
                [
                  view.pinnedBytes > 0 && t("mobileDownloads.pinnedNeeds", { size: format(view.pinnedBytes) }),
                  view.paused && t(pauses[view.paused]),
                  view.error && t(reasons[view.error]),
                  error && t(error === "unsent" ? "mobileDownloads.unsent" : "mobileDownloads.saveError"),
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            >
              <SettingsRow scheme={scheme} label={t("mobileDownloads.usage", { used: format(view.account.used), budget: format(view.budget) })} />
              <SettingsCell style={controlStyles.controlCell}>
                <Choices
                  label={t("mobileDownloads.budget")}
                  disabled={!allowed}
                  value={view.settings.budget}
                  choices={budgetOptions(view.settings.budget).map((bytes) => ({
                    value: bytes,
                    label: bytes === null ? t("mobileDownloads.automaticBudget") : formatMiB(bytes),
                  }))}
                  onChange={(budget) => updateSettings({ budget })}
                />
              </SettingsCell>
            </SettingsSection>
            <SettingsGroup title={t("mobileDownloads.preferences")}>
              <SettingsSwitch
                label={t("mobileDownloads.wifiOnly")}
                value={view.settings.wifiOnly}
                disabled={!allowed}
                onChange={(wifiOnly) => updateSettings({ wifiOnly })}
              />
            </SettingsGroup>

            <SettingsGroup title={t("mobileDownloads.add")} footer={[t("mobileDownloads.unpinHelp"), t("mobileDownloads.removeHelp")].join(" ")}>
              <SettingsText kind="detail">{t("mobileDownloads.selectionHelp")}</SettingsText>
              <SettingsSwitch
                label={t("mobileDownloads.downloadsOnly")}
                value={onlySaved}
                onChange={(on) => {
                  setOnlySaved(on);
                  setFiltered(new Set());
                }}
              />
            </SettingsGroup>
            <SearchField
              placeholder={t("search.button")}
              value={query}
              style={styles.search}
              onChangeText={(text) => {
                setQuery(text);
                setFiltered(new Set());
              }}
            />
          </View>
        }
        data={rows}
        keyExtractor={({ node }) => node.key}
        renderItem={({ item, index }) => (
          <DownloadItem
            row={item}
            view={view}
            pins={pins}
            summary={item.node.target?.kind === "space" ? summaries.get(item.node.target.id) : undefined}
            date={date}
            format={format}
            unavailable={!!item.node.page && !view.supportedBodies.has(bodyKind(item.node.page))}
            indentLimit={indentLimit}
            compact={compact}
            endOfGroup={!rows[index + 1]?.depth}
            toggle={() => {
              const set = filtering ? setFiltered : setToggled;
              set((previous) => {
                const next = new Set(previous);
                if (!next.delete(item.node.key)) next.add(item.node.key);
                return next;
              });
            }}
            pin={pin}
            manage={manage}
            remove={remove}
            retry={(id) => {
              const target = { kind: "page", id } as const;
              if (current(target)?.state?.canRetry) save(queue?.retry(id));
            }}
          />
        )}
        ListEmptyComponent={
          <View style={styles.empty}>
            <SettingsText kind="detail">{emptyLabel()}</SettingsText>
            {local === "error" && <SettingsButton label={t("mobileAuth.tryAgain")} onPress={() => setAttempt((n) => n + 1)} />}
          </View>
        }
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, padding: space[5], paddingBottom: space[16] },
  header: { gap: space[6], marginBottom: space[2] },
  search: { minHeight: hitTarget.min },
  empty: { alignItems: "center", gap: space[2], padding: space[4] },
});
