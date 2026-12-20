import { useEffect, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { ConnectionError } from "../connection/errors";
import { EmptyState } from "../design/feedback";
import { colors, hitTarget, space, typography, type Scheme } from "../design/tokens";
import type { MobileCatalogTrashPage, MobileCatalogTrashedPage } from "../reuse/contracts";
import type { Translate } from "../sidebar/model";
import type { PageTree } from "../sync";
import type { CancelPermanentDelete } from "../sync/outbox";
import { readTrashExtent, type LoadTrash } from "./trashPaging";
import { emojiIcon } from "../icons/display";

type Props = {
  stamp: string;
  trash: NonNullable<NonNullable<PageTree["sidebar"]>["trash"]>;
  pending: NonNullable<PageTree["pendingTrash"]>;
  restoring: ReadonlySet<string>;
  deleting?: readonly MobileCatalogTrashedPage[];
  deleted?: readonly string[];
  cancellable?: readonly string[];
  cancelDelete?: (id: string) => void | CancelPermanentDelete | Promise<void | CancelPermanentDelete>;
  spaces: ReadonlyMap<string, { name: string }>;
  scheme: Scheme;
  locale: string;
  t: Translate;
  online: boolean;
  load: LoadTrash;
  restore?: (page: MobileCatalogTrashedPage) => void;
  deletePermanently?: (page: MobileCatalogTrashedPage) => void;
};

export function TrashView({
  stamp,
  trash,
  pending,
  restoring,
  deleting = [],
  deleted = [],
  cancellable = [],
  cancelDelete,
  spaces,
  scheme,
  locale,
  t,
  online,
  load,
  restore,
  deletePermanently,
}: Props) {
  const [remote, setRemote] = useState<{ page: MobileCatalogTrashPage; stamp: string }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  const primary = colors.labelPrimary[scheme];
  const secondary = colors.labelSecondary[scheme];

  const refreshing = online && !!remote && remote.stamp !== stamp;
  useEffect(() => {
    if (!online || !remote || remote.stamp === stamp) return;
    let active = true;
    const loadCurrent: LoadTrash = (cursor) => (active ? load(cursor) : Promise.resolve(undefined));
    void readTrashExtent(loadCurrent, remote.page.pages.length).then(
      (page) => {
        if (!active) return;
        setRemote(page ? { page, stamp } : undefined);
        setFailed(!page);
      },
      () => {
        if (!active) return;
        setRemote(undefined);
        setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [load, online, remote, stamp]);

  async function more() {
    setBusy(true);
    setFailed(false);
    try {
      const first = remote?.page ?? (await load(null));
      if (!first?.cursor) {
        setRemote(first ? { page: first, stamp } : undefined);
        setFailed(!first);
        return;
      }
      const result = await load(first.cursor);
      if (result) setRemote({ page: { ...result, pages: [...first.pages, ...result.pages] }, stamp });
      else setFailed(true);
    } catch (error) {
      if (error instanceof ConnectionError && error.details.serverCode === "catalog_trash_changed") {
        const updated = await readTrashExtent(load, (remote?.page.pages.length ?? trash.pages.length) + 50).catch(() => undefined);
        setRemote(updated ? { page: updated, stamp } : undefined);
        setFailed(!updated);
      } else setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const cached = (online && remote?.page.pages) || trash.pages;
  const deletingIds = new Set(deleting.map(({ id }) => id));
  const pages = [...cached, ...deleting.filter(({ id }) => !cached.some((page) => page.id === id))].filter(
    (page) => !restoring.has(page.id) && !deleted.includes(page.id) && spaces.has(page.workspaceId),
  );
  const pendingRows = pending.filter((page) => !pages.some(({ id }) => id === page.id));
  const moreAvailable = online && remote ? !!remote.page.cursor : trash.more;
  return (
    <View style={styles.list}>
      <Text accessibilityRole="header" dynamicTypeRamp="title2" style={[styles.heading, { color: primary }]}>
        {t("trash.title")}
      </Text>
      {!pages.length && !pendingRows.length && !moreAvailable && (
        <EmptyState
          scheme={scheme}
          glyph={<NativeShellSymbol name="trash" color={colors.labelTertiary[scheme]} style={{ width: 44, height: 44 }} />}
          title={t("trash.empty")}
        />
      )}
      {pendingRows.map((page) => (
        <View key={page.id} style={[styles.row, { borderColor: colors.separator[scheme] }]}>
          <Text dynamicTypeRamp="headline" style={[styles.title, { color: primary }]}>
            {page.title.trim() || t("common.untitled")}
          </Text>
          <Text style={{ color: secondary }}>{t("sync.pending", { count: 1 })}</Text>
        </View>
      ))}
      {pages.map((page) => {
        const canCancel = cancellable.includes(page.id) && cancelDelete;
        const title = page.title.trim() || t("common.untitled");
        return (
          <View key={page.id} style={[styles.row, { borderColor: colors.separator[scheme] }]}>
            <Text dynamicTypeRamp="headline" style={[styles.title, { color: primary }]}>
              {emojiIcon(page.icon)?.concat(" ")}
              {title}
            </Text>
            {spaces.has(page.workspaceId) && (
              <Text dynamicTypeRamp="subheadline" style={[styles.details, { color: secondary }]}>
                {spaces.get(page.workspaceId)?.name}
              </Text>
            )}
            <Text dynamicTypeRamp="subheadline" style={[styles.details, { color: secondary }]}>
              {t("trash.deletedOn", { date: date.format(new Date(page.deletedAt)) })}
            </Text>
            {deletingIds.has(page.id) && (
              <Text accessibilityLiveRegion="polite" style={{ color: secondary }}>
                {canCancel ? t("sync.pending", { count: 1 }) : t("mobilePageActions.sendingDelete")}
              </Text>
            )}
            {deletingIds.has(page.id) && canCancel && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("mobilePageActions.cancelDeleteLabel", { title })}
                onPress={async () => {
                  const result = await canCancel(page.id);
                  if (result === "sent") Alert.alert(t("mobilePageActions.deleteAlreadySent"));
                  if (result === "unavailable") Alert.alert(t("mobilePageActions.deleteCancelUnavailable"));
                }}
                style={styles.button}
              >
                <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{t("mobilePageActions.cancelDelete")}</Text>
              </Pressable>
            )}
            {restore && !deletingIds.has(page.id) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("mobilePageActions.restoreLabel", { title })}
                accessibilityHint={t("mobilePageActions.restoreHint", { title })}
                onPress={() => restore(page)}
                style={styles.button}
              >
                <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{t("trash.restore")}</Text>
              </Pressable>
            )}
            {deletePermanently && !deletingIds.has(page.id) && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("mobilePageActions.deleteLabel", { title })}
                onPress={() =>
                  Alert.alert(t("trash.deleteForever"), t(online ? "mobilePageActions.confirmDelete" : "mobilePageActions.confirmDeleteOffline", { title }), [
                    { text: t("common.cancel"), style: "cancel" },
                    { text: t("trash.deleteForever"), style: "destructive", onPress: () => deletePermanently(page) },
                  ])
                }
                style={styles.button}
              >
                <Text style={{ color: colors.danger[scheme], fontSize: typography.button.size }}>{t("trash.deleteForever")}</Text>
              </Pressable>
            )}
          </View>
        );
      })}
      {failed && (
        <Text accessibilityRole="alert" style={{ color: secondary }}>
          {t("mobilePageActions.loadTrashFailed")}
        </Text>
      )}
      {moreAvailable &&
        (online ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("mobilePageActions.moreTrash")}
            accessibilityHint={t("mobilePageActions.moreTrashHint")}
            accessibilityState={{ disabled: busy || refreshing, busy: busy || refreshing }}
            disabled={busy || refreshing}
            onPress={() => void more()}
            style={styles.button}
          >
            <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{t("mobilePageActions.moreTrash")}</Text>
          </Pressable>
        ) : (
          <Text style={{ color: secondary }}>{t("mobilePageActions.moreTrashOnline")}</Text>
        ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: space[3] },
  heading: { fontSize: typography.heading2.size, fontWeight: typography.heading2.weight },
  row: { paddingVertical: space[3], gap: space[2], borderBottomWidth: StyleSheet.hairlineWidth },
  title: { fontSize: typography.sidebarRowSelected.size, fontWeight: typography.sidebarRowSelected.weight },
  details: { fontSize: typography.propertyName.size },
  button: { minHeight: hitTarget.min, justifyContent: "center", alignSelf: "flex-start", paddingVertical: space[2] },
});
