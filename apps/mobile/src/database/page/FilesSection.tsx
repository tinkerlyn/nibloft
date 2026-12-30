import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Image, Pressable, StyleSheet, Text, View } from "react-native";
import { connectionKeychain, type DroppedFile } from "../../../modules/connection-keychain";
import { nibloftCore } from "../../../modules/nibloft-core";
import { NativeMenuButton } from "../../../modules/popover";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { PageAction } from "../../design/PageAction";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import { useDownloadQueue, usePageReadiness } from "../../downloads/context";
import { outOfRoom } from "../../downloads/messages";
import { DiscoveryButton, DiscoveryText } from "../../library/DiscoveryViews";
import { intlLocale } from "../../reuse/database";
import type { PageFile } from "../../reuse/page-files";
import { FileDropView } from "../files/FileDrop";
import type { FileCellRuntime, PickResult, PickSource } from "../files/native";
import { describeFileChange, formatFileSize } from "../files/refusals";
import { useFileCellRuntime, useItemFiles, useKeptFiles, useRefusedFileChanges } from "../files/useFileCells";
import { filePickLimit, pageFilesPlace, type KeptFile } from "../files/uploads";
import type { DatabaseSelection } from "../model";
import { SectionHeading } from "../PropertySections";

/** Shown at first, as on the web. A page made by an import can have hundreds. */
const FIRST = 50;
const isPicture = (type: string) => /^image\/(png|jpeg|gif|webp|avif|heic|heif)$/.test(type);
/** One row of the list: a file of the server, or one that is still here. */
type Entry = Pick<PageFile, "id" | "filename" | "mimeType" | "size" | "inText"> &
  Partial<Pick<PageFile, "createdAt" | "createdBy">> & { waiting: boolean; kept?: KeptFile };

type Props = {
  identity: AccountIdentity;
  selection: DatabaseSelection;
  rowId: string;
  rowTitle: string;
  title: string;
  folded: boolean;
  onFold: () => void;
  online: boolean;
  /** What this iPad knows of the item: it may be edited and isn't locked. */
  editable: boolean;
};

/**
 * The files attached to an item, as a section of its page: the list that the web shows (`FilesList` there), kept on this iPad.
 * Adding, renaming and deleting also work offline and are sent later; what the server refuses is under "Changes not sent".
 */
export function FilesSection({ identity, selection, rowId, rowTitle, title, folded, onFold, online, editable }: Props) {
  const { t, scheme, locale } = useAccountPresentation();
  const runtime = useFileCellRuntime(identity);
  const { list, loaded, failed, refresh } = useItemFiles(runtime, selection, rowId, online, !folded);
  const kept = useKeptFiles(runtime, selection.databaseId, rowId, pageFilesPlace);
  const refused = useRefusedFileChanges(runtime);
  const [all, setAll] = useState(false);
  const [picking, setPicking] = useState(false);
  const [notice, setNotice] = useState<string>();
  const target = useMemo(() => ({ selection, rowId, rowTitle }), [selection, rowId, rowTitle]);
  const canEdit = editable && list?.canEdit === true && !!runtime;
  const camera = useMemo(() => connectionKeychain.cameraAvailable(), []);
  const open = usePreview(identity, selection.databaseId, rowId, runtime, online, setNotice);

  // What was asked for on this page is asked about right here, once; later, "Changes not sent" does.
  const asked = useRef(new Set<string>());
  useEffect(() => {
    for (const change of refused) {
      if (change.rowId !== rowId || !asked.current.delete(change.fileId)) continue;
      const { asks, message } = describeFileChange(change, t);
      if (!asks || !runtime) {
        setNotice(message);
        continue;
      }
      const name = change.filename;
      Alert.alert(
        t("mobilePageFiles.deleteLabel", { name }),
        t(change.reason === "in_text" ? "pageFiles.confirmInText" : "pageFiles.confirmElsewhere", { name }),
        [
          { text: t("common.cancel"), style: "cancel", onPress: () => void runtime.page.discard(change.id).catch(() => undefined) },
          { text: t("common.delete"), style: "destructive", onPress: () => void runtime.page.retry(change.id, true).catch(() => undefined) },
        ],
      );
    }
  }, [refused, rowId, runtime, t]);

  const failure = useCallback(() => setNotice(t("mobileSidebar.editFailed")), [t]);
  const added = (result: PickResult, unread = 0) => {
    if (result && "error" in result)
      setNotice(
        t(
          result.error === "too_large"
            ? "mobileDatabase.fileTooLargeToKeep"
            : result.error === "disk_full"
              ? "mobileDatabase.fileDiskFull"
              : result.error === "camera"
                ? "mobilePageFiles.cameraUnavailable"
                : "mobileImport.pickFailed",
        ),
      );
    else if (unread) setNotice(t("mobilePageFiles.dropFailed", { count: unread }));
  };
  const place = { ...target, propertyId: pageFilesPlace, propertyName: "" };
  const add = async (work: () => Promise<PickResult>, unread?: number) => {
    if (picking) return;
    setNotice(undefined);
    setPicking(true);
    try {
      added(await work(), unread);
    } catch {
      setNotice(t("mobileImport.pickFailed"));
    } finally {
      setPicking(false);
    }
  };
  const pick = (source: PickSource) => void add(() => runtime!.pick(source, place, filePickLimit));
  const drop = (files: DroppedFile[], unread: number) => {
    if (canEdit) void add(async () => (files.length ? runtime!.take(place, files) : null), unread);
  };

  const rename = ({ id, filename: name }: Entry) =>
    Alert.prompt(
      t("common.rename"),
      t("pageFiles.newName", { name }),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("common.save"),
          onPress: (value) => {
            const newName = value?.trim() ?? "";
            if (!newName || newName === name) return;
            setNotice(undefined);
            asked.current.add(id);
            void runtime?.page.change(target, { id, filename: name }, { newName }).catch(failure);
          },
        },
      ],
      "plain-text",
      name,
    );
  const remove = ({ id, filename: name, inText, kept }: Entry) => {
    const go = async () => {
      setNotice(undefined);
      if (kept) return void (await runtime?.uploads.remove(id));
      asked.current.add(id);
      await runtime?.page.change(target, { id, filename: name }, { used: inText });
    };
    Alert.alert(
      t("mobilePageFiles.deleteLabel", { name }),
      t(kept ? "mobilePageFiles.removeWaiting" : inText ? "pageFiles.confirmInText" : "pageFiles.confirm", { name }),
      [
        { text: t("common.cancel"), style: "cancel" },
        { text: t("common.delete"), style: "destructive", onPress: () => void go().catch(failure) },
      ],
    );
  };

  const entries: Entry[] = [
    ...kept
      .map((file) => ({
        id: file.id,
        filename: list?.names.get(file.id) ?? file.filename,
        mimeType: file.mediaType,
        size: file.size,
        inText: false,
        waiting: true,
        kept: file,
      }))
      .reverse(),
    ...(list?.files ?? []),
  ];
  const shown = all ? entries : entries.slice(0, FIRST);
  const language = intlLocale(locale, null);
  const said = (date: string) => new Intl.DateTimeFormat(language, { dateStyle: "medium" }).format(new Date(date));
  const state = ({ waiting, kept }: Entry) =>
    kept?.progress !== undefined
      ? t("mobileDatabase.fileUploading", { percent: new Intl.NumberFormat(language, { style: "percent" }).format(kept.progress) })
      : kept
        ? t(online ? "mobileDatabase.fileWaiting" : "mobileDatabase.fileWaitingOffline")
        : waiting && t("mobilePageFiles.changeWaiting");
  const details = (entry: Entry) =>
    [formatFileSize(entry.size, language), entry.createdBy?.name, entry.createdAt && said(entry.createdAt), state(entry)].filter(Boolean).join(" · ");
  const empty =
    !entries.length && (list?.files ? t("pageFiles.empty") : failed ? undefined : !loaded || online ? t("common.loading") : t("mobilePageFiles.notRead"));

  return (
    <FileDropView enabled={canEdit && !picking} onFiles={({ nativeEvent }) => drop(nativeEvent.files, nativeEvent.failed)} style={styles.section}>
      <SectionHeading title={title || t("pageFiles.title")} folded={folded} inspector={false} onPress={onFold} />
      {!folded && (
        <>
          {empty && <DiscoveryText>{empty}</DiscoveryText>}
          {shown.map((entry) => (
            <FileRow
              key={entry.id}
              entry={entry}
              rowId={rowId}
              details={details(entry)}
              onOpen={() => void open(entry.id, entry.filename)}
              onRename={canEdit ? () => rename(entry) : undefined}
              onRemove={canEdit ? () => remove(entry) : undefined}
            />
          ))}
          {entries.length > shown.length && <DiscoveryButton title={t("pageFiles.showAll", { count: entries.length })} onPress={() => setAll(true)} />}
          {failed && online && (
            <>
              <DiscoveryText>{t("mobilePageFiles.readFailed")}</DiscoveryText>
              <DiscoveryButton title={t("surfaceSync.retry")} onPress={refresh} />
            </>
          )}
          {notice && (
            <Text accessibilityLiveRegion="polite" style={[styles.detail, { color: colors.labelPrimary[scheme] }]}>
              {notice}
            </Text>
          )}
          {canEdit && (
            <View style={styles.actions}>
              {(
                [
                  ["photos", "mobileDatabase.addFromPhotos", "photo.on.rectangle"],
                  ...(camera ? ([["camera", "mobilePageFiles.takePhoto", "camera"]] as const) : []),
                  ["files", "mobileDatabase.addFromFiles", "folder"],
                ] as const
              ).map(([source, label, symbol]) => (
                <PageAction
                  key={source}
                  scheme={scheme}
                  label={t(label)}
                  title={t(label)}
                  symbol={symbol}
                  hint={online ? undefined : t("mobileDatabase.addFilesOffline")}
                  disabled={picking}
                  onPress={() => pick(source)}
                />
              ))}
            </View>
          )}
        </>
      )}
    </FileDropView>
  );
}

function FileRow({
  entry,
  rowId,
  details,
  onOpen,
  onRename,
  onRemove,
}: {
  entry: Entry;
  rowId: string;
  details: string;
  onOpen: () => void;
  onRename?: () => void;
  onRemove?: () => void;
}) {
  const { t, scheme } = useAccountPresentation();
  const { id, filename: name, inText, mimeType } = entry;
  const picture = isPicture(mimeType);
  const uri = useThumbnail(rowId, picture && !entry.kept ? id : undefined);
  const secondary = { color: colors.labelSecondary[scheme] };
  const actions = [
    ...(onRename ? [{ id: "rename", title: t("common.rename"), symbol: "pencil" }] : []),
    ...(onRemove ? [{ id: "delete", title: t("common.delete"), symbol: "trash", destructive: true }] : []),
  ];
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[name, inText && t("pageFiles.inText"), details].filter(Boolean).join(", ")}
        accessibilityHint={t("mobileDatabase.openItem", { name })}
        focusable
        onPress={onOpen}
        style={({ pressed }) => [styles.file, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <View style={[styles.picture, { backgroundColor: colors.fillSecondary[scheme] }]}>
          {uri ? (
            <Image accessible={false} source={{ uri }} resizeMode="cover" style={styles.fill} />
          ) : (
            <NativeShellSymbol name={picture ? "photo" : "doc"} color={colors.labelSecondary[scheme]} style={styles.symbol} />
          )}
        </View>
        <View style={styles.text}>
          <View style={styles.nameLine}>
            <Text
              numberOfLines={1}
              ellipsizeMode="middle"
              dynamicTypeRamp={typography.treeTitle.textStyle}
              style={[styles.name, { color: colors.labelPrimary[scheme] }]}
            >
              {name}
            </Text>
            {inText && (
              <Text dynamicTypeRamp="caption1" style={[styles.badge, secondary, { backgroundColor: colors.fillSecondary[scheme] }]}>
                {t("pageFiles.inText")}
              </Text>
            )}
          </View>
          <Text dynamicTypeRamp={typography.propertyName.textStyle} style={[styles.detail, secondary]}>
            {details}
          </Text>
        </View>
      </Pressable>
      {actions.length > 0 && (
        <NativeMenuButton
          menu={JSON.stringify(actions)}
          symbol="ellipsis"
          label={t("pageFiles.actions", { name })}
          color={colors.labelSecondary[scheme]}
          onMenuAction={({ nativeEvent }) => (nativeEvent.id === "rename" ? onRename?.() : nativeEvent.id === "delete" ? onRemove?.() : undefined)}
          style={styles.menu}
        />
      )}
    </View>
  );
}

/** A picture that is on this iPad. */
function useThumbnail(rowId: string, id?: string) {
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(rowId);
  const [file, setFile] = useState<{ queue: typeof queue; id: string; uri: string }>();
  useEffect(() => {
    if (!queue || !id) return;
    let active = true;
    void queue
      .readAsset(rowId, id)
      .catch(() => null)
      .then((path) => active && setFile(path ? { queue, id, uri: "file://" + path } : undefined));
    return () => {
      active = false;
    };
  }, [queue, rowId, id, readiness]);
  return file && file.queue === queue && file.id === id ? file.uri : undefined;
}

/**
 * Opens a file with the system's viewer: the copy that was downloaded with the item, or the one kept here until it is sent. One
 * that isn't here yet is downloaded, and opens then, unless something else was opened meanwhile.
 */
function usePreview(
  identity: AccountIdentity,
  databaseId: string,
  rowId: string,
  runtime: FileCellRuntime | undefined,
  online: boolean,
  say: (notice?: string) => void,
) {
  const { t } = useAccountPresentation();
  const downloads = useDownloadQueue();
  const readiness = usePageReadiness(rowId);
  const noRoom = outOfRoom(readiness);
  const [wanted, setWanted] = useState<{ id: string; name: string }>();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const show = useCallback(
    async (id: string, name: string) => {
      const path = (await downloads?.readAsset(rowId, id)) ?? (await runtime?.uploads.localFile(databaseId, rowId, id));
      if (!path || !live.current) return false;
      await nibloftCore.previewDatabaseFile(path, name, accountKey(identity));
      return true;
    },
    [downloads, runtime, databaseId, rowId, identity],
  );
  useEffect(() => {
    if (!wanted) return;
    let current = true;
    void show(wanted.id, wanted.name).then(
      (shown) => {
        if (!current || !shown) return;
        setWanted(undefined);
        say(undefined);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [wanted, readiness, show, say]);
  useEffect(() => {
    if (wanted) say(noRoom ? t(noRoom) : t("mobilePageFiles.opensLater", { name: wanted.name }));
  }, [wanted, noRoom, say, t]);
  return async (id: string, name: string) => {
    say(undefined);
    setWanted(undefined);
    try {
      if (await show(id, name)) return;
      if (online) await downloads?.recordOpen(rowId);
    } catch {
      // Said below: it isn't here.
    }
    if (!live.current) return;
    if (online && downloads) setWanted({ id, name });
    else say(t("mobileSidebar.notDownloaded"));
  };
}

const styles = StyleSheet.create({
  section: { gap: space[1] },
  row: { flexDirection: "row", alignItems: "center", gap: space[1] },
  file: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space[3],
    minHeight: hitTarget.min,
    paddingVertical: space[1],
    borderRadius: radius.row,
  },
  picture: { width: 36, height: 36, borderRadius: radius.row, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  fill: { width: 36, height: 36 },
  symbol: { width: 18, height: 18 },
  text: { flex: 1, minWidth: 0 },
  nameLine: { flexDirection: "row", alignItems: "center", gap: space[2] },
  name: { flexShrink: 1, fontSize: typography.treeTitle.size, fontWeight: "500" },
  badge: { fontSize: 12, paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.row, overflow: "hidden" },
  detail: { fontSize: typography.propertyName.size },
  menu: { width: hitTarget.min, height: hitTarget.min },
  actions: { flexDirection: "row", flexWrap: "wrap", columnGap: space[3] },
});
