import { AccessibilityInfo, Alert, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, optionChip, pageTypeGlyph, radius, space, typography } from "../design/tokens";
import { GalleryIcon } from "../database/gallery/GalleryPreview";
import { statusMark } from "../database/statusMark";
import type { DatabaseRow } from "../reuse/database";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import { displayHref, WEB_LINK_TITLE_MAX, type WebLink, type WebLinkState } from "../reuse/pageLinks";
import { resolvePageType } from "../reuse/sidebar";
import type { BacklinkRow, DiscoveryPage } from "../library/replica";
import { useLinks, type Links } from "./host";
import type { LinkChange, ShownPage } from "./replica";

/** Without a title, its address. */
export const webLinkName = ({ title, url }: Pick<WebLink, "title" | "url">) => title ?? displayHref(url);
export const pageLinkName = ({ title, item }: Pick<ShownPage, "title" | "item">, untitled: string) =>
  [item?.key, title.trim() || untitled].filter(Boolean).join(" ");

const hostOf = (url: string) => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return "";
  }
};

const TONES = { gray: "gray", green: "green", yellow: "yellow", red: "red", purple: "purple", blue: "blue" } as const;
const DAY = 24 * 60 * 60 * 1000;

/** What was read is said with its date where it can't be read again now. */
function useAsOf(links: Links | undefined) {
  const { t, locale, dateOrder } = useAccountPresentation();
  const readAt = links && (!links.online || links.failed) ? links.shown?.readAt : undefined;
  if (readAt === undefined) return;
  const time = dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale, dateOrder)).format(new Date(readAt));
  return t("mobileLinks.asOf", { time });
}

/**
 * "Linked from", as in the browser: who has the page under its "Links" and doesn't link it in its text too, as further
 * rows of the list of backlinks. `listed`: what that list has already.
 */
export function useLinkedFrom(pageId: string, listed: readonly { page: { id: string } }[]) {
  const { t } = useAccountPresentation();
  const links = useLinks(pageId);
  const asOf = useAsOf(links);
  const entries = (links?.shown?.linkedFrom ?? []).filter((entry) => !entry.mentioned && !listed.some(({ page }) => page.id === entry.id));
  const detail = [t("backlinks.inLinks"), asOf].filter(Boolean).join(" · ");
  return {
    rows: entries.map((entry): ListedRow => ({ page: asRow(entry, t("common.untitled")), excerpt: detail, entry })),
    open: (entry: ShownPage) => links?.open(entry),
  };
}

/** A row of the list of backlinks. `entry`: it is one of "Linked from", which the shell knows how to open. */
export type ListedRow = BacklinkRow & { entry?: ShownPage };

const asRow = (entry: ShownPage, untitled: string): DiscoveryPage => ({
  id: entry.id,
  title: pageLinkName(entry, untitled),
  icon: entry.icon,
  parentId: entry.databaseId ?? null,
  workspaceId: "",
  // The server names no block under "Linked from".
  kind: entry.kind as DiscoveryPage["kind"],
  pageType: entry.pageType,
  createdAt: null,
  updatedAt: null,
  workspaceName: null,
  workspaceKind: null,
  // Nothing is said of a copy: opening it tells.
  downloaded: 1,
});

/** The groups "Pages" and "Web links" of the section "Links", as in the browser, and from when they are without a connection. */
export function LinkGroups({ pageId, links, edits }: { pageId: string; links: Links; edits: boolean }) {
  const { t, scheme } = useAccountPresentation();
  const asOf = useAsOf(links);
  const { shown, online, failed } = links;
  if (!shown) return null;
  const change = (next: LinkChange, said?: string) =>
    void links.change(next).then(
      () => said && AccessibilityInfo.announceForAccessibility(said),
      () => Alert.alert(t("mobileSidebar.editFailed")),
    );
  const removed = (name: string, kind: string) => t("links.removed", { name, kind });
  const rename = (link: WebLink) =>
    Alert.prompt(
      t("pageFiles.newName", { name: webLinkName(link) }),
      t("links.webOwnTitle"),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("common.rename"),
          onPress: (title?: string) =>
            change({ type: "webLink.rename", payload: { id: pageId, linkId: link.id, title: (title ?? "").trim().slice(0, WEB_LINK_TITLE_MAX) } }),
        },
      ],
      "plain-text",
      link.title ?? "",
    );
  const secondary = { color: colors.labelSecondary[scheme] };
  return (
    <>
      {shown.links.length > 0 && (
        <View style={styles.group}>
          <Heading name={t("links.pageGroup")} count={shown.links.length} />
          {shown.links.map((page) => {
            const name = pageLinkName(page, t("common.untitled"));
            return (
              <PageEntry
                key={page.id}
                page={page}
                open={() => links.open(page)}
                remove={
                  edits
                    ? () => change({ type: "pageLink.remove", payload: { id: pageId, targetId: page.id } }, removed(name, t("links.page")))
                    : undefined
                }
              />
            );
          })}
        </View>
      )}
      {shown.web.length > 0 && (
        <View style={styles.group}>
          <Heading name={t("links.webGroup")} count={shown.web.length} />
          {shown.web.map((link) => (
            <WebEntry
              key={link.id}
              link={link}
              rename={edits ? () => rename(link) : undefined}
              remove={
                edits
                  ? () => change({ type: "webLink.remove", payload: { id: pageId, linkId: link.id } }, removed(webLinkName(link), t("links.web")))
                  : undefined
              }
            />
          ))}
        </View>
      )}
      {asOf ? (
        <Text style={[styles.note, secondary]}>{asOf}</Text>
      ) : (
        // Nothing of the server's is here: what is shown, if anything, was added on this iPad.
        shown.readAt === undefined && (!online || failed) && <Text style={[styles.note, secondary]}>{t("mobileLinks.notRead")}</Text>
      )}
    </>
  );
}

function Heading({ name, count }: { name: string; count: number }) {
  const { scheme } = useAccountPresentation();
  return (
    <View accessible accessibilityRole="header" accessibilityLabel={`${name}, ${count}`} style={styles.heading}>
      <Text dynamicTypeRamp={typography.propertyName.textStyle} style={[styles.headingName, { color: colors.labelSecondary[scheme] }]}>
        {name}
      </Text>
      <Text dynamicTypeRamp={typography.propertyName.textStyle} style={[styles.count, { color: colors.labelSecondary[scheme] }]}>
        {count}
      </Text>
    </View>
  );
}

export function PageMark({ page }: { page: Pick<ShownPage, "icon" | "kind" | "pageType"> }) {
  const { scheme } = useAccountPresentation();
  if (page.icon) return <GalleryIcon row={page as unknown as DatabaseRow} size={16} />;
  const type = page.kind === "database" ? "database" : resolvePageType(page.kind, page.pageType);
  const glyph = page.kind === "row" ? "rectangle.split.3x1" : (pageTypeGlyph[type as keyof typeof pageTypeGlyph] ?? pageTypeGlyph.unknown).sfSymbol;
  return <NativeShellSymbol name={glyph} color={colors.labelSecondary[scheme]} style={styles.symbol} />;
}

function PageEntry({ page, open, remove }: { page: ShownPage; open: () => void; remove?: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const name = pageLinkName(page, t("common.untitled"));
  const status = page.item?.status;
  const chip = status && optionChip[status.color ?? "gray"];
  return (
    <View style={styles.entry}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[t("links.page"), name, status?.name].filter(Boolean).join(", ")}
        accessibilityActions={remove ? [{ name: "remove", label: t("links.removeShort") }] : []}
        onAccessibilityAction={({ nativeEvent }) => (nativeEvent.actionName === "remove" ? remove?.() : open())}
        onPress={open}
        style={({ pressed }) => [styles.target, styles.line, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <PageMark page={page} />
        {!!page.item && <Text style={[styles.count, { color: colors.labelSecondary[scheme] }]}>{page.item.key}</Text>}
        <Text style={[styles.name, { color: colors.labelPrimary[scheme] }]}>{page.title.trim() || t("common.untitled")}</Text>
        {chip && (
          <Text numberOfLines={1} style={[styles.chip, { color: chip.label[scheme], backgroundColor: chip.fill[scheme] }]}>
            {statusMark(status) + status.name}
          </Text>
        )}
      </Pressable>
      {remove && <IconButton symbol="xmark" label={t("links.remove", { name, kind: t("links.page") })} press={remove} />}
    </View>
  );
}

function WebEntry({ link, rename, remove }: { link: WebLink; rename?: () => void; remove?: () => void }) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const name = webLinkName(link);
  const { state } = link;
  // From more than a day ago, it says from when, as the browser's tooltip does.
  const from =
    state && Date.now() - Date.parse(state.at) > DAY
      ? t("links.stateFrom", { time: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale, dateOrder)).format(new Date(state.at)) })
      : undefined;
  // The host is always said, as a title can claim anything.
  const host = link.title === null ? undefined : hostOf(link.url);
  const secondary = { color: colors.labelSecondary[scheme] };
  return (
    <View style={styles.entry}>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={[t("links.web"), name, state?.label, from, host].filter(Boolean).join(", ")}
        accessibilityActions={[
          ...(rename ? [{ name: "rename", label: t("common.rename") }] : []),
          ...(remove ? [{ name: "remove", label: t("links.removeShort") }] : []),
        ]}
        onAccessibilityAction={({ nativeEvent }) => (nativeEvent.actionName === "remove" ? remove?.() : nativeEvent.actionName === "rename" ? rename?.() : undefined)}
        onPress={() => void Linking.openURL(link.url).catch(() => Alert.alert(t("mobileSidebar.loadFailed")))}
        style={({ pressed }) => [styles.target, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <View style={styles.line}>
          <NativeShellSymbol name="globe" color={colors.labelTertiary[scheme]} style={styles.symbol} />
          <Text numberOfLines={2} style={[styles.name, { color: colors.labelPrimary[scheme] }]}>
            {name}
          </Text>
        </View>
        {(state || host) && (
          <View style={styles.meta}>
            {state && <State state={state} />}
            {from && <Text style={[styles.note, secondary]}>{from}</Text>}
            {!!host && (
              <Text numberOfLines={1} style={[styles.note, secondary]}>
                {host}
              </Text>
            )}
          </View>
        )}
      </Pressable>
      {rename && <IconButton symbol="pencil" label={`${t("common.rename")}: ${name}`} press={rename} />}
      {remove && <IconButton symbol="xmark" label={t("links.remove", { name, kind: t("links.web") })} press={remove} />}
    </View>
  );
}

function State({ state }: { state: WebLinkState }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={styles.state}>
      <View style={[styles.dot, { backgroundColor: optionChip[TONES[state.tone]].label[scheme] }]} />
      <Text numberOfLines={1} style={[styles.note, { color: colors.labelSecondary[scheme] }]}>
        {state.label}
      </Text>
    </View>
  );
}

function IconButton({ symbol, label, press }: { symbol: string; label: string; press: () => void }) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={press}
      style={({ pressed }) => [styles.button, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <NativeShellSymbol name={symbol} color={colors.labelTertiary[scheme]} style={styles.cross} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  group: { paddingBottom: space[1] },
  heading: { flexDirection: "row", alignItems: "center", gap: space[2], paddingVertical: space[1] },
  headingName: { fontSize: typography.propertyName.size, fontWeight: "600" },
  count: { fontSize: typography.propertyName.size, fontVariant: ["tabular-nums"] },
  entry: { flexDirection: "row", alignItems: "stretch", minHeight: hitTarget.min },
  target: { flex: 1, justifyContent: "center", gap: space[0.5], paddingHorizontal: space[1], paddingVertical: space[1], borderRadius: radius.row },
  line: { flexDirection: "row", alignItems: "center", gap: space[2] },
  meta: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space[2], rowGap: space[0.5], paddingLeft: 18 + space[2] },
  state: { flexDirection: "row", alignItems: "center", gap: space[1], flexShrink: 1 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  symbol: { width: 18, height: 18 },
  name: { flexShrink: 1, flexGrow: 1 },
  chip: { maxWidth: "40%", fontSize: typography.cardMeta.size, paddingHorizontal: space[1], borderRadius: radius.chip, overflow: "hidden" },
  note: { fontSize: typography.cardMeta.size, flexShrink: 1 },
  button: { width: hitTarget.min, alignItems: "center", justifyContent: "center", borderRadius: radius.row },
  cross: { width: 14, height: 14 },
});
