import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { ConnectionError } from "../connection/errors";
import { colors, hitTarget, space, typography, type Scheme } from "../design/tokens";
import type { MobileCatalogTrashPage, MobileCatalogTrashedPage } from "../reuse/contracts";
import type { Translate } from "../sidebar/model";
import type { PageTree } from "../sync";
import { readTrashExtent, type LoadTrash } from "./trashPaging";

type Props = {
  stamp: string;
  trash: NonNullable<NonNullable<PageTree["sidebar"]>["trash"]>;
  pending: NonNullable<PageTree["pendingTrash"]>;
  restoring: ReadonlySet<string>;
  spaces: ReadonlyMap<string, { name: string }>;
  scheme: Scheme;
  locale: string;
  t: Translate;
  online: boolean;
  load: LoadTrash;
  restore?: (page: MobileCatalogTrashedPage) => void;
};

export function TrashView({ stamp, trash, pending, restoring, spaces, scheme, locale, t, online, load, restore }: Props) {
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

  const pages = ((online && remote?.page.pages) || trash.pages).filter((page) => !restoring.has(page.id) && spaces.has(page.workspaceId));
  const pendingRows = pending.filter((page) => !pages.some(({ id }) => id === page.id));
  const moreAvailable = online && remote ? !!remote.page.cursor : trash.more;
  return (
    <View style={styles.list}>
      <Text accessibilityRole="header" dynamicTypeRamp="title2" style={[styles.heading, { color: primary }]}>
        {t("trash.title")}
      </Text>
      {!pages.length && !pendingRows.length && !moreAvailable && <Text style={{ color: secondary }}>{t("trash.empty")}</Text>}
      {pendingRows.map((page) => (
        <View key={page.id} style={[styles.row, { borderColor: colors.separator[scheme] }]}>
          <Text dynamicTypeRamp="headline" style={[styles.title, { color: primary }]}>
            {page.title.trim() || t("common.untitled")}
          </Text>
          <Text style={{ color: secondary }}>{t("sync.pending", { count: 1 })}</Text>
        </View>
      ))}
      {pages.map((page) => {
        const title = page.title.trim() || t("common.untitled");
        return (
          <View key={page.id} style={[styles.row, { borderColor: colors.separator[scheme] }]}>
            <Text dynamicTypeRamp="headline" style={[styles.title, { color: primary }]}>
              {page.icon ? page.icon + " " : ""}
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
            {restore && (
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
