import { selectLibraryPages } from "../reuse/discovery";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { intlLocale } from "../reuse/i18n";
import { useCallback, useDeferredValue, useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, radius, space } from "../design/tokens";
import { DiscoveryButton, DiscoveryField, DiscoveryRow, DiscoveryText, LinkNotice, discoveryStyles } from "../library/DiscoveryViews";
import { graphPageSize, type DiscoveryPage, type DiscoveryReplica, type GraphLink } from "../library/replica";
import { discoveryEmptyMessage, readLibrary, useDiscovery } from "../library/useDiscovery";

const empty: DiscoveryPage[] = [];

export function otherEnd(link: GraphLink, focus: string) {
  return link.source === focus ? link.target : link.source;
}

function GraphDrawing({ focus, links, select }: { focus: string; links: readonly GraphLink[]; select(id: string): void }) {
  const { scheme } = useAccountPresentation();
  const [width, setWidth] = useState(0);
  const height = 172;
  const radius = Math.max(0, Math.min(64, width / 2 - 22));
  const neighbors = [...new Set(links.map((link) => otherEnd(link, focus)))];
  const center = { x: width / 2, y: height / 2 };
  const points = neighbors.map((id, index) => {
    const angle = (2 * Math.PI * index) / neighbors.length - Math.PI / 2;
    return { id, x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle), angle };
  });

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      style={[styles.canvas, { height, backgroundColor: colors.fillSecondary[scheme] }]}
    >
      {width > 0 &&
        points.map(({ id, x, y, angle }) => (
          <View
            key={id}
            pointerEvents="none"
            style={[
              styles.line,
              {
                left: (x + center.x - radius) / 2,
                top: (y + center.y) / 2,
                width: radius,
                backgroundColor: colors.labelTertiary[scheme],
                transform: [{ rotate: angle + "rad" }],
              },
            ]}
          />
        ))}
      {width > 0 &&
        points.map(({ id, x, y }) => (
          <Pressable key={id} accessible={false} focusable={false} onPress={() => select(id)} style={[styles.pointTarget, { left: x - 22, top: y - 22 }]}>
            <View style={[styles.dot, { backgroundColor: colors.labelSecondary[scheme] }]} />
          </Pressable>
        ))}
      <View pointerEvents="none" style={[styles.dot, { position: "absolute", left: center.x - 7, top: center.y - 7, backgroundColor: colors.tint[scheme] }]} />
    </View>
  );
}

export function GraphScreen({ source, open }: { source?: DiscoveryReplica; open(id: string): void }) {
  const inset = usePageInsetStyle();
  const { locale, scheme, t } = useAccountPresentation();
  const catalog = useDiscovery(source, readLibrary, "catalog");
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const [selected, setSelected] = useState<string>();
  const [showChildren, setShowChildren] = useState(true);
  const [mode, setMode] = useState<"nodes" | "links">("nodes");
  const [offset, setOffset] = useState(0);
  const pages = catalog?.data?.pages ?? empty;
  const byId = useMemo(() => new Map(pages.map((page) => [page.id, page])), [pages]);
  const untitled = t("common.untitled");
  const nodes = useMemo(
    () => selectLibraryPages(pages, { query: deferred, sort: "title", kind: "all", space: "all" }, (title) => title.trim() || untitled, intlLocale(locale)),
    [deferred, locale, pages, untitled],
  );
  const focus = (selected && byId.get(selected)) || nodes[0];
  const focusId = focus?.id;
  const readLinks = useCallback(
    (source: DiscoveryReplica, signal: AbortSignal) => (focusId ? source.graphLinks(focusId, offset, showChildren, signal) : Promise.resolve(undefined)),
    [focusId, offset, showChildren],
  );
  const result = useDiscovery(source, readLinks);
  const links = focusId ? (result?.data?.rows ?? []) : [];
  const next = result?.data?.next;
  const notice = result?.data?.status === "ready" ? result.data.linkNotice : undefined;
  const title = focus ? focus.title.trim() || untitled : "";

  function select(id: string) {
    setSelected(id);
    setOffset(0);
  }

  function command(action: "previous" | "next" | "open" | "close") {
    if (action === "open" && focusId) {
      open(focusId);
      return;
    }
    if (action !== "next" && action !== "previous") return;
    const position = nodes.findIndex(({ id }) => id === focusId);
    const next = Math.max(0, Math.min(nodes.length - 1, position + (action === "next" ? 1 : -1)));
    const node = nodes[next];
    if (node) select(node.id);
  }

  function relationship({ source, kind }: GraphLink) {
    return t(
      kind === "child"
        ? source === focusId
          ? "mobileDiscovery.child"
          : "mobileDiscovery.parent"
        : source === focusId
          ? "mobileDiscovery.outgoing"
          : "mobileDiscovery.incoming",
    );
  }

  return (
    <FlatList
      style={{ flex: 1, backgroundColor: colors.background[scheme] }}
      contentContainerStyle={[discoveryStyles.page, inset]}
      data={mode === "nodes" ? nodes : empty}
      keyExtractor={({ id }) => id}
      initialNumToRender={12}
      maxToRenderPerBatch={12}
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        <View style={discoveryStyles.group}>
          <DiscoveryText heading>{t("graph.title")}</DiscoveryText>
          <DiscoveryField
            label={t("library.search")}
            onChange={(text) => {
              setQuery(text);
              setSelected(undefined);
              setOffset(0);
            }}
            onCommand={command}
          />
          {focus && (
            <>
              <DiscoveryText heading>{title}</DiscoveryText>
              <View style={discoveryStyles.actions}>
                <DiscoveryButton
                  title={t("graph.children")}
                  selected={showChildren}
                  onPress={() => {
                    setShowChildren(!showChildren);
                    setOffset(0);
                  }}
                />
                <DiscoveryButton title={t("mobileDiscovery.openPage")} onPress={() => open(focus.id)} />
              </View>
              <LinkNotice notice={notice} retry={source?.retryLinks} />
              <GraphDrawing focus={focus.id} links={links} select={select} />
              {source && !source.supportsServerLinks() && <DiscoveryText>{t("mobileDiscovery.linksUnavailable")}</DiscoveryText>}
              {mode === "nodes" && result?.data?.status !== "ready" && (
                <DiscoveryText>{t(discoveryEmptyMessage(!!source, result, "mobileDiscovery.noLinks"))}</DiscoveryText>
              )}
              <View style={discoveryStyles.actions}>
                <DiscoveryButton title={t("mobileDiscovery.nodes")} selected={mode === "nodes"} onPress={() => setMode("nodes")} />
                <DiscoveryButton title={t("mobileDiscovery.links")} selected={mode === "links"} onPress={() => setMode("links")} />
              </View>
              {mode === "links" && (
                <>
                  {links.map((link) => {
                    const id = otherEnd(link, focus.id);
                    const page = byId.get(id);
                    if (!page) return null;
                    return (
                      <DiscoveryRow key={JSON.stringify([link.source, link.target])} page={page} details={[relationship(link)]} onPress={() => select(id)} />
                    );
                  })}
                  {!links.length && !notice && <DiscoveryText>{t(discoveryEmptyMessage(!!source, result, "mobileDiscovery.noLinks"))}</DiscoveryText>}
                  {(offset > 0 || next != null) && (
                    <View style={discoveryStyles.actions}>
                      {offset > 0 && <DiscoveryButton title={t("mobileDiscovery.previous")} onPress={() => setOffset(Math.max(0, offset - graphPageSize))} />}
                      {next != null && <DiscoveryButton title={t("mobileDiscovery.next")} onPress={() => setOffset(next)} />}
                    </View>
                  )}
                </>
              )}
              {mode === "nodes" && <DiscoveryText heading>{t("mobileDiscovery.nodes")}</DiscoveryText>}
            </>
          )}
          {!focus && <DiscoveryText>{t(discoveryEmptyMessage(!!source, catalog, "library.none"))}</DiscoveryText>}
        </View>
      }
      renderItem={({ item }) => <DiscoveryRow page={item} onPress={() => select(item.id)} selected={item.id === focusId} />}
    />
  );
}

const styles = StyleSheet.create({
  canvas: { marginVertical: space[1], borderRadius: radius.row, overflow: "hidden" },
  line: { position: "absolute", height: StyleSheet.hairlineWidth },
  pointTarget: { position: "absolute", width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  dot: { width: 14, height: 14, borderRadius: 7 },
});
