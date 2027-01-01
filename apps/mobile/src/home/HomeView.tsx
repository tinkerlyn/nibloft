import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AppState, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { colors, hitTarget, layout, radius, space, typography } from "../design/tokens";
import { DocumentBlock } from "../document/read/blocks";
import { pageAt } from "../document/places";
import { ReaderContext } from "../document/read/Prose";
import { useCardPreviews, usePageImages } from "../document/read/usePageImages";
import { ReaderActions } from "../downloads/ReaderActions";
import { useShell } from "../shell/context";
import { pageTitle } from "../sidebar/model";
import type { PageTree, SyncEngine } from "../sync";
import type { PageFrame } from "../sync/types";
import { greetingKey, type HomeBlock } from "./model";
import { useHomeDocument } from "./useHomeData";
import { DatabaseRowsWidget, EmptyNote, FavoritesWidget, PageGlyph, RecentPagesWidget, TasksWidget, UpcomingWidget, Widget } from "./widgets";

export type HomeViewProps = {
  identity: AccountIdentity;
  engine?: SyncEngine;
  tree: PageTree;
  guest: boolean;
  name: string;
  /** The account can't reach its server now. */
  offline: boolean;
  /** The account is signed in and online, so database widgets may refresh. */
  online: boolean;
  tasks: { supported: boolean; available: boolean };
  loadFailed: boolean;
  /** Somebody still has to decide what happens to the unsent work of this account, and nothing of it opens before. */
  undecided?: boolean;
  catalogReady: boolean;
  cover?: ReactNode;
  send(): void;
};

/** Widgets the web can show that the iPad doesn't draw yet, with the title the web gives them. */
const WEB_WIDGETS: Record<string, { key: Parameters<ReturnType<typeof useAccountPresentation>["t"]>[0]; symbol: string }> = {
  chart: { key: "widget.chart", symbol: "chart.bar" },
  progressBar: { key: "command.progressBar", symbol: "chart.bar.xaxis" },
  countdown: { key: "widget.countdown", symbol: "hourglass" },
  pomodoro: { key: "widget.pomodoro", symbol: "timer" },
  habitTracker: { key: "widget.habit", symbol: "flame" },
  clock: { key: "widget.clock", symbol: "clock" },
  weather: { key: "widget.weather", symbol: "cloud.sun" },
  quoteOfDay: { key: "widget.quote", symbol: "quote.opening" },
  imageCarousel: { key: "widget.carousel", symbol: "photo.on.rectangle" },
};

/** The time of day, updated as it passes, so the greeting follows it. */
function useHour() {
  const [hour, setHour] = useState(() => new Date().getHours());
  useEffect(() => {
    const tick = () => setHour(new Date().getHours());
    const clock = setInterval(tick, 60_000);
    const resume = AppState.addEventListener("change", (state) => state === "active" && tick());
    return () => {
      clearInterval(clock);
      resume.remove();
    };
  }, []);
  return hour;
}

/**
 * Home, as the web shows it (apps/web/src/pages/HomePage.tsx): the user's home page, a greeting over its widgets and
 * text, drawn natively from what the device has synced. A guest sees the pages shared with them instead.
 */
export function HomeView(props: HomeViewProps) {
  const { t, scheme } = useAccountPresentation();
  const hour = useHour();
  const homePageId = props.tree.sidebar?.homePageId ?? undefined;
  const ink = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };

  if (props.undecided) return <EmptyNote>{t("mobileSidebar.undecided")}</EmptyNote>;
  if (props.guest) return <GuestHome {...props} />;
  if (props.loadFailed && !props.tree.sidebar) return <EmptyNote>{t("mobileSidebar.loadFailed")}</EmptyNote>;

  return (
    <View style={styles.page}>
      {props.cover}
      <Text accessibilityRole="header" dynamicTypeRamp={typography.pageTitle.textStyle} style={[styles.greeting, ink]}>
        {t(greetingKey(hour), { name: props.name })}
      </Text>
      {!props.tree.sidebar ? <Text style={[styles.body, secondary]}>{t("common.loading")}</Text> : <HomeBlocks {...props} homePageId={homePageId} />}
    </View>
  );
}

// The device catalog can reference an existing Home. Creation is a browser-only
// operation that may also seed a demo, so keep the local defaults without it.
function HomeBlocks(props: HomeViewProps & { homePageId: string | undefined }) {
  const { reader, blocks, version } = useHomeDocument(props.homePageId, props.identity.issuer);
  const cards = useMemo(() => blocks.filter((block) => block.kind === "linkCards"), [blocks]);
  const images = usePageImages(reader.queue, reader.pageId, reader.readiness, cards);
  const previews = useCardPreviews(reader.queue, reader.pageId, version);
  const presentation = useAccountPresentation();
  const { open, openItem } = useShell();
  return (
    <ReaderContext.Provider
      value={
        props.homePageId
          ? { ...presentation, pageId: props.homePageId, images, previews: props.online ? previews : undefined, openPage: (id, block) => open(pageAt(id, block)), openItem }
          : null
      }
    >
      <View>
        {props.homePageId && version === undefined && <ReaderActions reader={reader} />}
        {blocks.map((block) => (
          <HomeBlockView key={block.key} block={block} {...props} />
        ))}
      </View>
    </ReaderContext.Provider>
  );
}

function HomeBlockView({ block, ...props }: HomeViewProps & { block: HomeBlock }) {
  const { t, scheme } = useAccountPresentation();
  const ink = { color: colors.labelPrimary[scheme] };
  switch (block.kind) {
    case "linkCards":
      return (
        <View style={{ marginVertical: space[2] }}>
          <DocumentBlock block={block} />
        </View>
      );
    case "recentPages":
      return <RecentPagesWidget pages={props.tree.recents} visits={props.tree.recentVisits ?? {}} />;
    case "favoritesList":
      return <FavoritesWidget pages={props.tree.favorites} />;
    case "tasksList":
      return <TasksWidget engine={props.engine} offline={props.offline} limit={block.limit} {...props.tasks} />;
    case "upcomingEvents":
      return <UpcomingWidget identity={props.identity} online={props.online} offline={props.offline} sources={block.sources} days={block.days} />;
    case "databaseRows":
      return (
        <DatabaseRowsWidget
          identity={props.identity}
          online={props.online}
          offline={props.offline}
          databaseId={block.databaseId}
          viewId={block.viewId}
          limit={block.limit}
          send={props.send}
        />
      );
    case "divider":
      return <View style={[styles.divider, { backgroundColor: colors.separator[scheme] }]} />;
    case "text":
      return <TextBlock block={block} />;
    case "other": {
      const widget = WEB_WIDGETS[block.name];
      if (widget)
        return (
          <Widget symbol={widget.symbol} title={t(widget.key)}>
            <EmptyNote>{t("mobilePlugins.blockOnWeb")}</EmptyNote>
          </Widget>
        );
      if (block.text) return <Text style={[styles.body, ink]}>{block.text}</Text>;
      return (
        <View style={[styles.placeholder, { backgroundColor: colors.fillSecondary[scheme] }]}>
          <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.meta, { color: colors.labelSecondary[scheme] }]}>
            {t("mobilePlugins.blockOnWeb")}
          </Text>
        </View>
      );
    }
  }
}

function TextBlock({ block }: { block: Extract<HomeBlock, { kind: "text" }> }) {
  const { scheme } = useAccountPresentation();
  const ink = { color: colors.labelPrimary[scheme] };
  const indent = { marginLeft: block.depth * space[6] };
  switch (block.style) {
    case "heading1":
    case "heading2":
    case "heading3": {
      const token = typography[block.style];
      return (
        <Text
          accessibilityRole="header"
          dynamicTypeRamp={token.textStyle}
          style={[styles.heading, ink, { fontSize: token.size, lineHeight: token.lineHeight, fontWeight: token.weight }]}
        >
          {block.text}
        </Text>
      );
    }
    case "quote":
      return (
        <View style={[styles.quote, indent, { borderLeftColor: colors.quoteBar[scheme] }]}>
          <Text style={[styles.body, ink]}>{block.text}</Text>
        </View>
      );
    case "code":
      return (
        <View style={[styles.code, indent, { backgroundColor: colors.fillSecondary[scheme] }]}>
          <Text style={[styles.codeText, ink]}>{block.text}</Text>
        </View>
      );
    case "bullet":
    case "ordered":
    case "task":
      return (
        <View style={[styles.item, indent]}>
          {block.style === "task" ? (
            <NativeShellSymbol
              name={block.checked ? "checkmark.square.fill" : "square"}
              color={colors.labelTertiary[scheme]}
              style={styles.itemCheck}
              accessibilityLabel={block.checked ? "✓" : undefined}
            />
          ) : (
            <Text style={[styles.body, styles.marker, ink]}>{block.style === "bullet" ? "•" : `${block.number}.`}</Text>
          )}
          <Text style={[styles.body, styles.itemText, ink, block.checked && { color: colors.labelDone[scheme], textDecorationLine: "line-through" }]}>
            {block.text}
          </Text>
        </View>
      );
    default:
      return <Text style={[styles.body, ink, indent]}>{block.text}</Text>;
  }
}

/** A guest's home: the pages shared with them, since they have nothing else (web `GuestHomePage`). */
function GuestHome({ tree, name, catalogReady }: HomeViewProps) {
  const { t, scheme } = useAccountPresentation();
  const { open } = useShell();
  const roots: PageFrame[] = tree.shared.map(({ page }) => page);
  return (
    <View style={styles.page}>
      <Text accessibilityRole="header" dynamicTypeRamp={typography.pageTitle.textStyle} style={[styles.greeting, { color: colors.labelPrimary[scheme] }]}>
        {t("home.hello", { name })} 👋
      </Text>
      <Text style={[styles.body, { color: colors.labelSecondary[scheme] }]}>{t("guest.homeIntro")}</Text>
      {catalogReady && !roots.length && <Text style={[styles.meta, styles.guestEmpty, { color: colors.labelSecondary[scheme] }]}>{t("guest.homeEmpty")}</Text>}
      <View style={styles.guestGrid}>
        {roots.map((page) => (
          <Pressable
            key={page.id}
            accessibilityRole="link"
            onPress={() => open({ type: "page", id: page.id })}
            style={({ pressed }) => [
              styles.guestCard,
              { borderColor: colors.separator[scheme], backgroundColor: (pressed ? colors.fillPressed : colors.background)[scheme] },
            ]}
          >
            <View style={styles.guestGlyph}>
              <PageGlyph page={page} size={18} />
            </View>
            <Text numberOfLines={1} style={[styles.guestTitle, { color: colors.labelPrimary[scheme] }]}>
              {pageTitle(page, t)}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { ...layout.page, paddingTop: space[8], paddingBottom: space[24] },
  greeting: { fontSize: typography.heading1.size, lineHeight: typography.heading1.lineHeight, fontWeight: typography.heading1.weight, marginBottom: space[2] },
  body: { fontSize: typography.contentBody.size, lineHeight: typography.contentBody.lineHeight },
  heading: { marginTop: space[6], marginBottom: space[1] },
  meta: { fontSize: typography.cardMeta.size },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: space[4] },
  quote: { borderLeftWidth: 3, paddingLeft: space[4], marginVertical: space[1] },
  code: { borderRadius: radius.control, padding: space[3], marginVertical: space[1] },
  codeText: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: typography.contentCode.size,
    lineHeight: typography.contentCode.lineHeight,
  },
  item: { flexDirection: "row", alignItems: "flex-start", gap: space[2] },
  marker: { minWidth: space[5], textAlign: "right" },
  itemCheck: { width: 18, height: 18, marginTop: 5 },
  itemText: { flex: 1 },
  placeholder: { borderRadius: radius.card, padding: space[3], marginVertical: space[2] },
  guestEmpty: { marginTop: space[8] },
  guestGrid: { flexDirection: "row", flexWrap: "wrap", gap: space[3], marginTop: space[8] },
  guestCard: {
    flexBasis: "45%",
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space[3],
    minHeight: hitTarget.min + space[2],
    paddingHorizontal: space[4],
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.popover,
  },
  guestGlyph: { width: 24, alignItems: "center" },
  guestTitle: { flexShrink: 1, fontSize: typography.cardBody.size, fontWeight: "500" },
});
