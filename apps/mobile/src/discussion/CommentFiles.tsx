import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { nibloftCore } from "../../modules/nibloft-core";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { accountKey, type AccountIdentity } from "../connection/types";
import { formatFileSize } from "../database/files/refusals";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { intlLocale } from "../reuse/i18n";
import { isCommentPicture, type CommentFile } from "../reuse/personal";
import { LIST_WIDTH, type CommentFiles } from "./files";
import { openCommentFiles } from "./native";
import { Caption, useDiscussionType } from "./text";

/** How high a picture is in a comment, as on the web. A tap shows it whole. */
const HEIGHT = 288;

type FileAccess = { identity: AccountIdentity; pageId: string; online: boolean; store?: CommentFiles };
export const CommentFilesContext = createContext<FileAccess | undefined>(undefined);

/** Opened once a comment here has a file. */
export function useCommentFiles(identity: AccountIdentity, wanted: boolean) {
  const [store, setStore] = useState<CommentFiles>();
  useEffect(() => {
    if (!wanted) return;
    let current = true;
    void openCommentFiles(identity).then(
      (files) => current && setStore(files),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [identity, wanted]);
  return store;
}

/** The viewer goes by the ending of the name: a smaller copy is a WebP, whatever the picture is. */
export const viewerName = ({ filename, mimeType }: CommentFile, copyType: string) =>
  copyType === "image/webp" && mimeType !== "image/webp" ? filename.replace(/\.[^.]*$/, "") + ".webp" : filename;

/** A picture or a file of a comment. A tap shows it in the system's viewer, like a file of a page. */
export function ShownFile({ file }: { file: CommentFile }) {
  const { t, scheme, locale } = useAccountPresentation();
  const access = useContext(CommentFilesContext);
  const style = useDiscussionType(typography.cardMeta);
  const picture = isCommentPicture(file);
  const [notice, setNotice] = useState<string>();
  const leaving = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = (leaving.current = new AbortController());
    return () => controller.abort();
  }, []);
  const { filename: name } = file;

  async function open() {
    const { signal } = leaving.current!;
    const store = access?.store;
    if (!store) return;
    let copy = await store.kept(file.id);
    if (!copy && access.online) {
      setNotice(t("mobilePageFiles.opensLater", { name }));
      copy = await store.original(access.pageId, file, signal).catch(() => undefined);
    }
    // Better a smaller picture than none.
    if (!copy && picture) copy = await store.kept(file.id, LIST_WIDTH);
    if (signal.aborted) return;
    if (!copy) return setNotice(t(access.online ? "mobileSidebar.loadFailed" : "mobileSidebar.notDownloaded"));
    setNotice(undefined);
    await nibloftCore.previewDatabaseFile(copy.path, viewerName(file, copy.mediaType), accountKey(access.identity));
  }
  const press = () => void open().catch(() => leaving.current?.signal.aborted || setNotice(t("mobileSidebar.loadFailed")));

  return (
    <View style={styles.file}>
      {picture ? (
        <Picture file={file} onOpen={press} />
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={[name, formatFileSize(file.size, intlLocale(locale))].join(", ")}
          accessibilityHint={t("mobileDatabase.openItem", { name })}
          onPress={press}
          style={({ pressed }) => [styles.row, { borderColor: colors.separator[scheme] }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <NativeShellSymbol name="doc" color={colors.labelSecondary[scheme]} style={styles.symbol} />
          <Text allowFontScaling={false} numberOfLines={1} ellipsizeMode="middle" style={[style, styles.name, { color: colors.labelPrimary[scheme] }]}>
            {name}
          </Text>
          <Caption>{formatFileSize(file.size, intlLocale(locale))}</Caption>
        </Pressable>
      )}
      {notice && <Caption live>{notice}</Caption>}
    </View>
  );
}

/** The copy of a picture to show: its address here, or that there is none. Nothing for another file, and until that is known. */
export function useCommentPicture(file: CommentFile) {
  const access = useContext(CommentFilesContext);
  const { store, pageId, online } = access ?? {};
  const picture = isCommentPicture(file);
  const [shown, setShown] = useState<{ uri?: string; failed?: true }>();
  useEffect(() => {
    if (!store || !pageId || !picture) return;
    let current = true;
    const here = async () => (await store.kept(file.id, LIST_WIDTH)) ?? (await store.kept(file.id));
    void (online ? store.picture(pageId, file) : here())
      .catch(() => undefined)
      .then((copy) => current && setShown(copy ? { uri: "file://" + encodeURI(copy.path) } : { failed: true }));
    return () => {
      current = false;
    };
    // The bytes of an id never change.
  }, [store, pageId, online, file.id, picture]);
  return shown;
}

function Picture({ file, onOpen }: { file: CommentFile; onOpen: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const copy = useCommentPicture(file);
  const [unreadable, setUnreadable] = useState(false);
  const { uri, failed } = unreadable ? { uri: undefined, failed: true } : (copy ?? {});
  const { width, height, filename } = file;
  // Its place is there before the picture is, so that what is read doesn't move.
  const [widest, aspectRatio] = width && height ? [Math.min(width, (HEIGHT * width) / height), width / height] : [200, 4 / 3];
  return (
    // As wide as there is room, and its height goes by that: one element with both limits would keep the height of the wider one.
    <View style={[styles.place, { maxWidth: widest }]}>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={failed ? [filename, t("mobileSidebar.notDownloaded")].join(", ") : filename}
        accessibilityHint={t("mobileDatabase.openItem", { name: filename })}
        hitSlop={widest < hitTarget.min ? space[3] : undefined}
        onPress={onOpen}
        style={[styles.picture, { aspectRatio, borderColor: colors.separator[scheme], backgroundColor: colors.fillSecondary[scheme] }]}
      >
        {uri ? (
          <Image accessible={false} source={{ uri }} resizeMode="contain" onError={() => setUnreadable(true)} style={styles.fill} />
        ) : (
          failed && <NativeShellSymbol name="photo" color={colors.labelSecondary[scheme]} style={styles.symbol} />
        )}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  file: { gap: space[1], alignSelf: "stretch", alignItems: "flex-start" },
  place: { width: "100%" },
  row: {
    minHeight: hitTarget.min,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    paddingHorizontal: space[2],
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.row,
  },
  name: { flexShrink: 1 },
  symbol: { width: 18, height: 18 },
  picture: {
    width: "100%",
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.row,
  },
  fill: { width: "100%", height: "100%" },
});
