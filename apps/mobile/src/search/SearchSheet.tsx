import { type ComponentRef, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSearchField, NativeSearchGlyph, NativeSheetContent } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, pageTypeGlyph, radius, space, typography } from "../design/tokens";
import type { SyncEngine } from "../sync";
import { searchTerms, type SearchHit, type SearchResponse } from "./query";
import { Banner, EmptyState, Skeleton } from "./states";
import type { MatchRange } from "./text";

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

type Props = { engine?: SyncEngine; offline: boolean; open(hit: SearchHit): void; close(): void };

export function SearchSheet({ engine, offline, open, close }: Props) {
  const { scheme, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(false);
  const [state, setState] = useState<SearchResponse & { engine?: SyncEngine; error?: boolean }>();
  const [activeId, setActiveId] = useState<string>();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsets = useRef(new Map<string, number>());
  const spokenCount = useRef<number>(undefined);
  const searchable = searchTerms(query).length > 0;
  const visible = state?.engine === engine ? state : undefined;
  const hits = searchable ? (visible?.hits ?? noHits) : noHits;
  const active = hits.findIndex(({ id }) => id === activeId);
  const selected = hits[Math.max(0, active)];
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
      else if (change === "reset") setState({ engine, status: "updating", hits: [], shortScanLimited: false });
      else if (change) {
        setState((last) => last && { ...last, hits: last.hits.filter(({ id, match }) => match === "title" || !change.has(id)) });
      }
      if (!engine) return;
      const controller = new AbortController();
      task = controller;
      void engine.querySearch(query, controller.signal).then(
        (result) => {
          if (!controller.signal.aborted) setState({ ...result, engine });
        },
        () => {
          if (!controller.signal.aborted) setState({ engine, status: "unavailable", hits: [], shortScanLimited: false, error: true });
        },
      );
    }
    const unsubscribe = engine?.subscribeSearch(refresh);
    refresh();
    return () => {
      unsubscribe?.();
      task?.abort();
    };
  }, [engine, query, searchable]);

  useEffect(() => {
    if (selected && active < 0) setActiveId(selected.id);
  }, [active, selected]);

  useEffect(() => {
    if (!searchable) spokenCount.current = undefined;
    if (visible?.status !== "ready" || !searchable || spokenCount.current === hits.length) return;
    spokenCount.current = hits.length;
    AccessibilityInfo.announceForAccessibility(t("mobileSearch.resultCount", { count: hits.length }));
  }, [hits.length, searchable, t, visible?.status]);

  function command(action: "previous" | "next" | "open" | "close") {
    if (action === "close") return close();
    if (action === "open") {
      if (selected) open(selected);
      return;
    }
    const next = Math.max(0, Math.min(hits.length - 1, Math.max(active, 0) + (action === "next" ? 1 : -1)));
    if (hits[next]) {
      setActiveId(hits[next].id);
      scroll.current?.scrollTo({ y: offsets.current.get(hits[next].id) ?? 0 });
    }
  }

  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };

  return (
    <Modal onShow={() => setShown(true)} onRequestClose={close} allowSwipeDismissal presentationStyle="formSheet" animationType="slide">
      <SafeAreaView style={[styles.container, { backgroundColor: colors.background[scheme] }]}>
        <NativeSheetContent style={styles.sheet} prefersLargeDetent={fontScale >= 1.8} onAccessibilityEscape={close} onSheetCommand={close}>
          <View style={styles.controls}>
            <NativeSearchField
              style={[styles.field, { minHeight: Math.max(hitTarget.min, 28 * fontScale) }]}
              autoFocus={shown}
              prompt={t("search.placeholder")}
              onInput={({ nativeEvent }) => setQuery(nativeEvent.text)}
              onCommand={({ nativeEvent }) => command(nativeEvent.command)}
            />
            <Pressable onPress={close} accessibilityRole="button" style={styles.close}>
              <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{t("common.close")}</Text>
            </Pressable>
          </View>
          {offline && visible?.status !== "updating" && <Banner glyph="icloud.slash" message={t("mobileSearch.offline")} />}
          {!searchable && <EmptyState glyph="magnifyingglass" title={t("search.label")} />}
          {searchable && visible?.shortScanLimited && <Text style={[styles.hint, secondary]}>{t("mobileSearch.shortScanLimited")}</Text>}
          {loading && <Skeleton />}
          {searchable && visible?.status === "updating" && <EmptyState glyph="arrow.trianglehead.clockwise" title={t("mobileSearch.updating")} />}
          {!loading && searchable && !hits.length && visible?.status !== "updating" && (
            <EmptyState glyph="magnifyingglass" title={t(visible?.error ? "mobileSearch.failed" : "search.noResults")} />
          )}
          {!!hits.length && (
            <ScrollView ref={scroll} keyboardShouldPersistTaps="handled">
              <Text accessibilityRole="header" style={[styles.group, secondary]}>
                {t("palette.pages")}
              </Text>
              {hits.map((hit) => {
                const title = hit.title || t("common.untitled");
                const path = hit.path.map((part) => part || t("common.untitled")).join(" / ");
                const symbol =
                  hit.kind === "row" ? "rectangle.split.3x1" : (pageTypeGlyph[hit.pageType as keyof typeof pageTypeGlyph] ?? pageTypeGlyph.unknown).sfSymbol;
                return (
                  <Pressable
                    key={hit.id}
                    accessibilityRole="button"
                    accessibilityLabel={[title, path, hit.excerpt].filter(Boolean).join(", ")}
                    accessibilityState={{ selected: selected?.id === hit.id }}
                    onLayout={({ nativeEvent }) => offsets.current.set(hit.id, nativeEvent.layout.y)}
                    style={[styles.row, selected?.id === hit.id && { backgroundColor: colors.fillSelected[scheme] }]}
                    onPress={() => open(hit)}
                  >
                    <NativeSearchGlyph symbol={symbol} style={[styles.glyph, { width: 21 * fontScale, height: 21 * fontScale }]} />
                    <View style={styles.details}>
                      <Text style={[styles.title, foreground]}>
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
  field: { flex: 1 },
  group: { margin: space[2], fontSize: typography.sidebarSection.size, fontWeight: "600" },
  row: { minHeight: hitTarget.min, flexDirection: "row", gap: space[2], padding: space[2], borderRadius: radius.row },
  details: { flex: 1, gap: space[1] },
  glyph: { marginTop: 2 },
  title: { fontSize: typography.sidebarRow.size },
  detail: { fontSize: typography.stateMessage.size },
  match: { fontWeight: "700" },
});
