import type { DeviceSavedSearch } from "../library/savedSearches";
import { hasSearchFilters, type SearchFilters } from "../reuse/search";
import { SavedSearchMenu, useSavedSearchList } from "../library/SavedSearchMenu";
import { spokenKey } from "../reuse/database";
import { matchActions, type PaletteAction } from "../reuse/palette";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Image, Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSearchField, NativeSearchGlyph, NativeSheetContent } from "../../modules/shell";
import { paletteShortcut } from "../commands/actions";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, pageGutter, pageTypeGlyph, radius, space, typography } from "../design/tokens";
import type { SyncEngine } from "../sync";
import { hasSearchWords, type SearchHit, type SearchResponse } from "./query";
import { Banner, EmptyState, Skeleton } from "./states";
import type { MatchRange } from "./text";
import { emojiIcon } from "../icons/display";
import { useCustomIconImages, useWantCustomIcons } from "../icons/images";

function Highlight({ text, ranges }: { text: string; ranges: MatchRange[] }) {
  let offset = 0;
  return (
    <>
      {ranges.map(({ from, to }) => {
        const prefix = text.slice(offset, from);
        offset = to;
        return (
          <Text key={from}>
            {prefix}
            <Text style={styles.match}>{text.slice(from, to)}</Text>
          </Text>
        );
      })}
      {text.slice(offset)}
    </>
  );
}

const noHits: SearchHit[] = [];

type Props = {
  engine?: SyncEngine;
  offline: boolean;
  actions: readonly PaletteAction[];
  run(id: string): void;
  open(hit: SearchHit): void;
  close(): void;
};

export function SearchSheet({ engine, offline, actions, run, open, close }: Props) {
  const { scheme, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const images = useCustomIconImages();
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<SearchFilters>({});
  const savedEnabled = engine?.savedSearches?.supported() === true;
  const [savedShown, showSaved] = useState(true);
  const saved = useSavedSearchList(savedEnabled ? engine?.savedSearches : undefined);
  const searches = saved?.searches ?? [];
  const large = fontScale >= 1.8;
  const [shown, setShown] = useState(false);
  const [presenting, setPresenting] = useState(true);
  const pending = useRef<() => void>(undefined);
  const closed = useRef(false);
  function dismiss(after?: () => void) {
    pending.current = after;
    setPresenting(false);
  }
  function finishDismissal() {
    if (closed.current) return;
    closed.current = true;
    close();
    pending.current?.();
  }
  const [state, setState] = useState<SearchResponse & { engine?: SyncEngine; error?: boolean }>();
  const [activeId, setActiveId] = useState<string>();
  // The sheet takes the same gutter as a page, by its own width.
  const [sheetWidth, setSheetWidth] = useState(0);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsets = useRef(new Map<string, number>());
  const spokenCount = useRef<number>(undefined);
  const hasFilters = hasSearchFilters(filters);
  const searchable = hasSearchWords(query) || hasFilters;
  const visible = state?.engine === engine ? state : undefined;
  const hits = searchable ? (visible?.hits ?? noHits) : noHits;
  // The first results' custom icons are fetched if they are not on this device; the list shows a glyph until then.
  useWantCustomIcons(hits.slice(0, 30).map((hit) => hit.icon));
  const matches = matchActions(actions, query);
  const ids = [
    ...hits.map(({ id }) => "result:" + id),
    ...(savedShown ? searches.map(({ id }) => "saved:" + id) : []),
    ...matches.map(({ id }) => "action:" + id),
  ];
  const active = ids.indexOf(activeId ?? "");
  const selected = ids[Math.max(0, active)];
  function runSaved(search: DeviceSavedSearch) {
    showSaved(false);
    setActiveId(undefined);
    setState(undefined);
    setQuery(search.query);
    setFilters(search.filters);
  }

  function choose(id: string) {
    if (id.startsWith("saved:")) {
      const search = searches.find((item) => item.id === id.slice(6));
      if (search) runSaved(search);
      return;
    }
    const hit = hits.find((item) => "result:" + item.id === id);
    if (hit) dismiss(() => open(hit));
    else dismiss(() => run(id.slice(7)));
  }
  const loading = searchable && !visible;

  useEffect(() => {
    if (!searchable) {
      setState(undefined);
      setActiveId(undefined);
      return;
    }
    let task: AbortController | undefined;
    function refresh(change?: "reset" | "hide" | ReadonlySet<string>) {
      task?.abort();
      if (change === "hide") setState(undefined);
      else if (change === "reset") setState({ engine, status: "updating", hits: [], rebuilding: false });
      else if (change) {
        setState((last) => last && { ...last, hits: last.hits.filter(({ id, match }) => (!hasFilters && match === "title") || !change.has(id)) });
      }
      if (!engine) return;
      const controller = new AbortController();
      task = controller;
      const request = hasFilters ? engine.querySearch(query, controller.signal, filters) : engine.querySearch(query, controller.signal);
      void request.then(
        (result) => {
          if (!controller.signal.aborted) setState({ ...result, engine });
        },
        () => {
          if (!controller.signal.aborted) setState({ engine, status: "unavailable", hits: [], rebuilding: false, error: true });
        },
      );
    }
    const unsubscribe = engine?.subscribeSearch(refresh);
    refresh();
    return () => {
      unsubscribe?.();
      task?.abort();
    };
  }, [engine, query, searchable, filters, hasFilters]);

  useEffect(() => {
    if (selected && active < 0) setActiveId(selected);
  }, [active, selected]);

  useEffect(() => {
    if (!searchable) spokenCount.current = undefined;
    if (visible?.status !== "ready" || !searchable || spokenCount.current === hits.length) return;
    spokenCount.current = hits.length;
    AccessibilityInfo.announceForAccessibility(t("mobileSearch.resultCount", { count: hits.length }));
  }, [hits.length, searchable, t, visible?.status]);

  function command(action: "previous" | "next" | "open" | "close") {
    if (action === "close") return dismiss();
    if (action === "open") {
      if (selected) choose(selected);
      return;
    }
    const next = Math.max(0, Math.min(ids.length - 1, Math.max(active, 0) + (action === "next" ? 1 : -1)));
    if (ids[next]) {
      setActiveId(ids[next]);
      scroll.current?.scrollTo({ y: offsets.current.get(ids[next]) ?? 0 });
    }
  }

  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };

  return (
    <Modal
      visible={presenting}
      onShow={() => setShown(true)}
      onRequestClose={finishDismissal}
      onDismiss={finishDismissal}
      allowSwipeDismissal
      presentationStyle="pageSheet"
      animationType="slide"
    >
      <SafeAreaView
        style={[styles.container, { backgroundColor: colors.background[scheme] }]}
        onLayout={({ nativeEvent }) => setSheetWidth(nativeEvent.layout.width)}
      >
        <NativeSheetContent
          style={[styles.sheet, sheetWidth ? { paddingHorizontal: pageGutter(sheetWidth) } : undefined]}
          prefersLargeDetent={fontScale >= 1.8}
          detents="large"
          onAccessibilityEscape={() => dismiss()}
          onSheetCommand={() => dismiss()}
        >
          <View style={[styles.controls, large && styles.largeControls]}>
            <NativeSearchField
              style={[styles.field, large && styles.largeField, { minHeight: Math.max(hitTarget.min, 28 * fontScale) }]}
              autoFocus={shown}
              value={savedEnabled ? query : undefined}
              prompt={t("mobileCommands.placeholder")}
              onInput={({ nativeEvent }) => {
                setActiveId(undefined);
                setQuery(nativeEvent.text);
              }}
              onCommand={({ nativeEvent }) => command(nativeEvent.command)}
            />
            <Pressable onPress={() => dismiss()} accessibilityRole="button" style={styles.close}>
              <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{t("common.close")}</Text>
            </Pressable>
          </View>
          {offline && visible?.status !== "updating" && <Banner glyph="icloud.slash" message={t("mobileSearch.offline")} />}
          {searchable && visible?.status === "ready" && visible.rebuilding && <Text style={[styles.hint, secondary]}>{t("mobileSearch.updating")}</Text>}
          {visible?.status === "ready" && visible.filesNotOnDevice && <Banner glyph="doc.text.magnifyingglass" message={t("mobileSearch.filesNotOnDevice")} />}
          {!offline && !hits.length && visible?.status === "ready" && !visible.filesNotOnDevice && hasSearchWords(query) && (
            <Banner glyph="arrow.down.circle" message={t("mobileSearch.downloadedOnly")} />
          )}
          {loading && <Skeleton />}
          {searchable && visible?.status === "updating" && <EmptyState glyph="arrow.trianglehead.clockwise" title={t("mobileSearch.updating")} />}
          {!loading && searchable && !hits.length && !matches.length && visible?.status !== "updating" && (
            <EmptyState glyph="magnifyingglass" title={t(visible?.error ? "mobileSearch.failed" : "search.noResults")} />
          )}
          {(!!ids.length || savedEnabled) && (
            <ScrollView ref={scroll} keyboardShouldPersistTaps="handled">
              {engine && savedEnabled && (
                <SavedSearchMenu
                  engine={engine}
                  query={query}
                  filters={filters}
                  setFilters={setFilters}
                  offline={offline}
                  shown={savedShown}
                  show={showSaved}
                  searches={searches}
                  loadError={saved?.error}
                  selected={selected?.startsWith("saved:") ? selected.slice(6) : undefined}
                  onPosition={(id, y) => offsets.current.set("saved:" + id, y)}
                  run={runSaved}
                />
              )}
              {!!hits.length && (
                <Text accessibilityRole="header" style={[styles.group, secondary]}>
                  {t("palette.pages").toLocaleUpperCase()}
                </Text>
              )}
              {hits.map((hit) => {
                const row = "result:" + hit.id;
                const title = hit.title || t("common.untitled");
                const path = hit.path.map((part) => part || t("common.untitled")).join(" / ");
                const symbol =
                  hit.kind === "row" ? "rectangle.split.3x1" : (pageTypeGlyph[hit.pageType as keyof typeof pageTypeGlyph] ?? pageTypeGlyph.unknown).sfSymbol;
                return (
                  <Pressable
                    key={hit.id}
                    accessibilityRole="button"
                    accessibilityLabel={[hit.key && spokenKey(hit.key), title, path, hit.excerpt].filter(Boolean).join(", ")}
                    accessibilityState={{ selected: selected === row }}
                    onLayout={({ nativeEvent }) => offsets.current.set(row, nativeEvent.layout.y)}
                    style={[styles.row, selected === row && { backgroundColor: colors.fillSelected[scheme] }]}
                    onPress={() => choose(row)}
                  >
                    {images.get(hit.icon ?? "") ? (
                      <Image
                        accessible={false}
                        source={{ uri: images.get(hit.icon ?? "") }}
                        resizeMode="contain"
                        style={[styles.glyph, { width: 21 * fontScale, height: 21 * fontScale, borderRadius: 3 }]}
                      />
                    ) : emojiIcon(hit.icon) ? (
                      <Text
                        accessible={false}
                        style={[styles.glyph, styles.emoji, { width: 21 * fontScale, fontSize: 17 * fontScale, lineHeight: 21 * fontScale }]}
                      >
                        {hit.icon}
                      </Text>
                    ) : (
                      <NativeSearchGlyph symbol={symbol} style={[styles.glyph, { width: 21 * fontScale, height: 21 * fontScale }]} />
                    )}
                    <View style={styles.details}>
                      <Text style={[styles.title, foreground]}>
                        {!!hit.key && <Text style={[styles.key, secondary]}>{hit.key + "  "}</Text>}
                        <Highlight text={title} ranges={hit.titleMatches} />
                      </Text>
                      {!!path && <Text style={[styles.detail, secondary]}>{path}</Text>}
                      {!!hit.excerpt && (
                        <Text style={[styles.detail, secondary]}>
                          <Highlight text={hit.excerpt} ranges={hit.excerptMatches} />
                        </Text>
                      )}
                    </View>
                  </Pressable>
                );
              })}
              {!!matches.length && (
                <Text accessibilityRole="header" style={[styles.group, secondary]}>
                  {t("palette.actions").toLocaleUpperCase()}
                </Text>
              )}
              {matches.map((action) => {
                const row = "action:" + action.id;
                const shortcut = paletteShortcut(action);
                return (
                  <Pressable
                    key={row}
                    accessibilityRole="button"
                    accessibilityState={{ selected: selected === row }}
                    accessibilityLabel={action.title()}
                    onLayout={({ nativeEvent }) => offsets.current.set(row, nativeEvent.layout.y)}
                    style={[styles.row, selected === row && { backgroundColor: colors.fillSelected[scheme] }]}
                    onPress={() => choose(row)}
                  >
                    <Text style={[styles.title, foreground, styles.details]}>{action.title()}</Text>
                    {!!shortcut && (
                      <Text accessibilityElementsHidden style={[styles.detail, secondary]}>
                        {shortcut}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </ScrollView>
          )}
        </NativeSheetContent>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  hint: { marginHorizontal: space[2], fontSize: typography.stateMessage.size },
  sheet: { flex: 1, gap: space[2], paddingHorizontal: space[4], paddingBottom: space[3] },
  controls: { flexDirection: "row", alignItems: "center", gap: space[2], paddingTop: space[3] },
  close: { justifyContent: "center", paddingHorizontal: space[2], minHeight: hitTarget.min },
  largeControls: { flexDirection: "column", alignItems: "stretch" },
  field: { flex: 1, minWidth: 0 },
  largeField: { flex: 0, width: "100%" },
  group: { marginHorizontal: space[2], marginTop: space[4], marginBottom: space[1], fontSize: typography.sidebarSection.size, fontWeight: "600" },
  row: { minHeight: hitTarget.min, flexDirection: "row", gap: space[2], padding: space[2], borderRadius: radius.row },
  details: { flex: 1, gap: space[1] },
  glyph: { marginTop: 2 },
  emoji: { textAlign: "center" },
  title: { fontSize: typography.sidebarRow.size },
  key: { fontVariant: ["tabular-nums"] },
  detail: { fontSize: typography.stateMessage.size },
  match: { fontWeight: "700" },
});
