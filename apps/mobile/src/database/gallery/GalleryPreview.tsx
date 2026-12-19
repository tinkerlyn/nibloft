import { useEffect, useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors } from "../../design/tokens";
import { useDownloadQueue, useDownloadView } from "../../downloads/context";
import { useCustomIconImage } from "../../icons/images";
import type { DatabaseRow } from "../../reuse/database";
import { coverFrame, firstEmbeddedImage, galleryCover, galleryIcon } from "./cover";

export function GalleryIcon({ row, size }: { row: DatabaseRow; size: number }) {
  const { scheme } = useAccountPresentation();
  const image = useCustomIconImage(typeof row.icon === "string" ? row.icon : undefined);
  const icon = galleryIcon(row);
  if (image) return <Image accessible={false} source={{ uri: image }} resizeMode="contain" style={{ width: size, height: size, borderRadius: size / 8 }} />;
  return icon.symbol ? (
    <NativeShellSymbol name={icon.symbol} color={colors.labelTertiary[scheme]} style={{ width: size, height: size }} />
  ) : (
    <Text numberOfLines={1} allowFontScaling={false} style={{ fontSize: size }}>
      {icon.emoji}
    </Text>
  );
}

export function GalleryPreview({ row, width, visible = true }: { row: DatabaseRow; width: number; visible?: boolean }) {
  const { scheme } = useAccountPresentation();
  const { gradient, attachment } = galleryCover(row.cover);
  const document = !row.cover && (row.pageType ?? "document") === "document";
  return (
    <View style={[styles.preview, { backgroundColor: colors.fillSecondary[scheme] }, gradient && { experimental_backgroundImage: gradient }]}>
      {!gradient &&
        (visible && (attachment || document) ? (
          <Attachment key={JSON.stringify([row.id, attachment, row.updatedAt])} row={row} attachment={attachment} width={width} />
        ) : (
          <GalleryIcon row={row} size={32} />
        ))}
    </View>
  );
}

function Attachment({ row, attachment, width }: { row: DatabaseRow; attachment?: string; width: number }) {
  const queue = useDownloadQueue();
  const view = useDownloadView(queue);
  // A fresh download plan replaces the catalog entries, including changed
  // grants. Byte progress alone leaves them intact and needs no re-read.
  const status = view.pages.get(row.id)?.readiness.status;
  const entry = status && status !== "not_downloaded" ? view.catalog.get(row.id) : undefined;
  const [image, setImage] = useState<{ queue: typeof queue; entry: typeof entry; status: typeof status; uri: string; width: number; height: number }>();
  useEffect(() => {
    setImage(undefined);
    if (!queue || !entry) return;
    let active = true;
    // Both reads are fenced by the row grant. Scrolling never records a
    // visit, requests a download or hands a document URL to Image.
    const read = async () => {
      let id = attachment;
      if (!id) {
        const snapshot = await queue.readDocument(row.id);
        if (!active || !snapshot) return;
        id = firstEmbeddedImage(snapshot.body);
      }
      if (!id) return;
      const path = await queue.readAsset(row.id, id);
      if (!active || !path) return;
      const uri = "file://" + path;
      const size = await Image.getSize(uri);
      if (active && size.width > 0 && size.height > 0) setImage({ queue, entry, status, uri, ...size });
    };
    void read().catch(() => {
      if (active) setImage(undefined);
    });
    return () => {
      active = false;
    };
  }, [queue, entry, status, row.id, attachment]);

  if (!image || image.queue !== queue || image.entry !== entry || image.status !== status) return <GalleryIcon row={row} size={32} />;
  return (
    <Image
      accessible={false}
      source={{ uri: image.uri }}
      onError={() => setImage(undefined)}
      style={[styles.image, coverFrame(width, image, row.coverPosition)]}
    />
  );
}

const styles = StyleSheet.create({
  preview: { width: "100%", aspectRatio: 16 / 9, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  image: { position: "absolute" },
});
