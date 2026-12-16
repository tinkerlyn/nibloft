import { Pressable, StyleSheet, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText, styles as controlStyles } from "../account/preferences/SettingsUI";
import { colors, hitTarget, layout, radius, space } from "../design/tokens";
import type { Translate } from "../sidebar/model";
import type { DownloadRow, pinState, SpaceSummary } from "./hierarchy";
import { pauses, reasons } from "./messages";
import { notDownloaded, type DownloadView, type Readiness, type Selection } from "./model";

type Format = (bytes: number) => string;

function status(readiness: Readiness, t: Translate, format: Format) {
  switch (readiness.status) {
    case "downloading":
      return readiness.total
        ? t("mobileDownloads.progress", { used: format(readiness.bytes), total: format(readiness.total) })
        : t("mobileDownloads.downloading");
    case "incomplete":
      return t(reasons[readiness.reason]);
    case "queued":
      return t(readiness.paused ? pauses[readiness.paused] : "mobileDownloads.queued");
    case "stale":
      return t("mobileDownloads.outdated");
    case "ready":
      return t("mobileDownloads.full");
    case "not_downloaded":
      return t("mobileDownloads.notDownloaded");
  }
}

type Props = {
  row: DownloadRow;
  view: DownloadView;
  pins: ReturnType<typeof pinState>;
  summary?: SpaceSummary;
  date: Intl.DateTimeFormat;
  format: Format;
  unavailable: boolean;
  indentLimit: number;
  compact: boolean;
  endOfGroup: boolean;
  toggle: () => void;
  pin: (target: Selection, on: boolean) => void;
  manage: (page: Selection, spaceId: string) => void;
  remove: (target: Selection, title: string) => void;
  retry: (id: string) => void;
};

export function DownloadItem({
  row,
  view,
  pins,
  summary,
  date,
  format,
  unavailable,
  indentLimit,
  compact,
  endOfGroup,
  toggle,
  pin,
  manage,
  remove,
  retry,
}: Props) {
  const { t, scheme } = useAccountPresentation();
  const { node, depth, expandable, expanded } = row;
  const { target, title } = node;
  const state = target && pins(target);
  const page = target?.kind === "page" ? view.pages.get(target.id) : undefined;
  const action = (action: string) => t("mobileDownloads.rowAction", { action, title });
  const label = state?.direct
    ? t(state.space ? "mobileDownloads.unpinPage" : "mobileDownloads.unpin")
    : t(state?.space ? "mobileDownloads.pinPage" : "documentReader.keepOffline");
  const metadata: string[] = [];
  const copy = page?.copy;
  const used = summary?.used ?? copy?.used ?? 0;
  const updatedAt = summary?.updatedAt ?? copy?.updatedAt;
  if (summary) {
    if (state?.direct) metadata.push(t("mobileDownloads.pinned"));
    if (summary.outdated) metadata.push(t("mobileDownloads.outdated"));
    if (summary.uncertain || (summary.total && summary.ready !== summary.total))
      metadata.push(t(used ? "mobileDownloads.partial" : "mobileDownloads.notDownloaded"));
    else if (summary.total) metadata.push(t("mobileDownloads.full"));
    if (summary.total) metadata.push(t("mobileDownloads.pageCount", { ready: summary.ready, total: summary.total }));
    else if (!summary.uncertain) metadata.push(t("tree.empty"));
  } else if (target && state) {
    if (state.direct) metadata.push(t("mobileDownloads.direct"));
    if (state.space) metadata.push(t("mobileDownloads.included", { title: state.space.name }));
    if (node.page?.retentionOnly && !state.direct) metadata.push(t("mobileDownloads.rowOnly"));
    if (state.dependency) metadata.push(t("mobileDownloads.dependency"));
    if (state.temporary) metadata.push(t("mobileDownloads.temporary"));
    if (state.protectedWork) metadata.push(t("mobileDownloads.protected"));
    if (page?.cached && !state.direct && !state.space) metadata.push(t("mobileDownloads.cached"));
    const readiness = copy?.readiness ?? notDownloaded;
    if (copy?.outdated && readiness.status !== "stale") metadata.push(t("mobileDownloads.outdated"));
    if (used && !copy?.outdated && (unavailable || readiness.status !== "ready") && readiness.status !== "stale") metadata.push(t("mobileDownloads.partial"));
    if (unavailable && readiness.status !== "incomplete") metadata.push(t("mobileDownloads.unavailable"));
    else if (readiness.status !== "not_downloaded" || !used) metadata.push(status(readiness, t, format));
  }

  const details = [metadata.join(" · ")];
  if (target) {
    const size = t("mobileDownloads.localSize", { size: format(used) });
    const time =
      updatedAt != null
        ? t(summary ? "mobileDownloads.latestPage" : "mobileDownloads.updated", { date: date.format(updatedAt) })
        : t(used ? "mobileDownloads.unknownTime" : "mobileDownloads.noCopy");
    details.push(size, time);
  }
  const description = details.join(compact ? "\n" : " · ");
  const canRetry = state?.canRetry;
  const inherited = state?.space;
  return (
    <View
      style={[
        styles.item,
        depth === 0 && styles.first,
        endOfGroup && styles.last,
        {
          paddingLeft: Math.min(depth * layout.sidebarRow.indent, indentLimit),
          backgroundColor: colors.background[scheme],
          borderColor: colors.separator[scheme],
        },
      ]}
    >
      <View style={styles.line}>
        <Pressable
          accessible={expandable}
          accessibilityRole={expandable ? "button" : undefined}
          accessibilityLabel={expandable ? action(t(expanded ? "tree.collapse" : "tree.expand")) : undefined}
          accessibilityValue={expandable ? { text: description } : undefined}
          accessibilityState={expandable ? { expanded } : undefined}
          disabled={!expandable}
          onPress={toggle}
          style={({ pressed }) => [styles.heading, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <View style={styles.icon}>
            <NativeShellSymbol name={node.symbol} color={(node.page ? colors.labelSecondary : colors.tint)[scheme]} style={styles.glyph} />
          </View>
          <View style={styles.text}>
            <SettingsText kind={node.page ? "body" : "header"}>{title}</SettingsText>
            {!compact && !!description && <SettingsText kind="detail">{description}</SettingsText>}
          </View>
          {expandable && <NativeShellSymbol name={expanded ? "chevron.down" : "chevron.right"} color={colors.labelSecondary[scheme]} style={styles.chevron} />}
        </Pressable>
        {target && state && (
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: state.direct }}
            accessibilityLabel={action(label)}
            accessibilityValue={{ text: description }}
            onPress={() => pin(target, !state.direct)}
            style={({ pressed }) => [styles.icon, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
          >
            <NativeShellSymbol name={state.direct ? "pin.circle.fill" : "pin.circle"} color={colors.tint[scheme]} style={styles.pin} />
          </Pressable>
        )}
      </View>
      {compact && !!description && (
        <View style={styles.detail}>
          <SettingsText kind="detail">{description}</SettingsText>
        </View>
      )}
      {target && (inherited || page?.canRemove || canRetry) && (
        <View style={[controlStyles.actions, styles.actions]}>
          {inherited && (
            <SettingsButton
              label={t("mobileDownloads.manage")}
              accessibilityLabel={action(t("mobileDownloads.manage"))}
              onPress={() => manage(target, inherited.id)}
            />
          )}
          {canRetry && (
            <SettingsButton label={t("mobileAuth.tryAgain")} accessibilityLabel={action(t("mobileAuth.tryAgain"))} onPress={() => retry(target.id)} />
          )}
          {page?.canRemove && (
            <SettingsButton
              label={t("mobileDownloads.remove")}
              accessibilityLabel={action(t("mobileDownloads.remove"))}
              destructive
              onPress={() => remove(target, title)}
            />
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  item: { paddingVertical: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  first: { borderTopLeftRadius: radius.card, borderTopRightRadius: radius.card, marginTop: space[2] },
  last: { borderBottomLeftRadius: radius.card, borderBottomRightRadius: radius.card, borderBottomWidth: 0 },
  line: { flexDirection: "row", alignItems: "center" },
  heading: { flex: 1, flexDirection: "row", alignItems: "center", minHeight: hitTarget.min },
  text: { flex: 1, gap: space[1] },
  detail: { paddingHorizontal: space[3] },
  icon: { width: hitTarget.min, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center" },
  glyph: { width: layout.sidebarRow.iconSize, height: layout.sidebarRow.iconSize },
  chevron: { width: 14, height: 14, marginLeft: space[1] },
  pin: { width: 28, height: 28 },
  actions: { paddingHorizontal: space[3], marginTop: space[1.5] },
});
