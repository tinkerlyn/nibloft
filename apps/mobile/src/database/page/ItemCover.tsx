import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Image, StyleSheet, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { externalCardImage } from "../../connection/urls";
import { colors, layout } from "../../design/tokens";
import { ExternalImage } from "../../document/read/ExternalImage";
import { useCardPreviews } from "../../document/read/usePageImages";
import { useDownloadQueue, usePageReadiness } from "../../downloads/context";
import type { DatabaseRow } from "../../reuse/database";
import { coverFrame, galleryCover } from "../gallery/cover";

/**
 * The cover of an item over the whole width of its page. An uploaded picture is shown once it is on this iPad; one from
 * another website is loaded when somebody taps it, as everywhere. Without either there is no band, rather than an empty one.
 */
export function ItemCover({ row: { id, cover, coverPosition } }: { row: DatabaseRow }) {
  const { scheme, t, locale } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const queue = useDownloadQueue();
  const readiness = usePageReadiness(id);
  const { gradient, attachment } = galleryCover(cover);
  const [file, setFile] = useState<{ queue: typeof queue; attachment: string; uri: string }>();
  useEffect(() => {
    if (!queue || !attachment) return;
    let active = true;
    void queue
      .readAsset(id, attachment)
      .catch(() => null)
      .then((path) => active && setFile(path ? { queue, attachment, uri: "file://" + path } : undefined));
    return () => {
      active = false;
    };
  }, [queue, id, attachment, readiness]);
  const uri = file && file.queue === queue && file.attachment === attachment ? file.uri : undefined;

  const preview = gradient || attachment ? undefined : externalCardImage(cover, account?.identity.issuer);
  const latest = useRef(cover);
  latest.current = cover;
  const target = useMemo(() => (cover ? { cover, current: async () => latest.current === cover } : undefined), [cover]);
  const access = useCardPreviews(queue, id, preview && target);

  const [width, setWidth] = useState(0);
  const height = width >= layout.pageGutter.regular * 14 ? layout.cover.height : layout.cover.heightCompact;
  if (!gradient && !uri && !(preview && access)) return null;
  const band = (content: ReactNode) => (
    <View
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      style={[styles.band, { height, backgroundColor: colors.fillSecondary[scheme] }, gradient && { experimental_backgroundImage: gradient }]}
    >
      {content}
    </View>
  );
  if (gradient) return band(null);
  if (uri) return band(<Picture uri={uri} position={coverPosition} {...{ width, height }} />);
  return band(
    <ExternalImage profile="document" presentation={{ scheme, t, locale }} preview={preview!} access={access!}>
      {(uri, failed) =>
        uri && <Picture uri={uri} position={coverPosition} failed={failed} {...{ width, height }} />
      }
    </ExternalImage>,
  );
}

/** The part of the picture that was chosen for the band. */
function Picture({ uri, position, width, height, failed }: { uri: string; position: number; width: number; height: number; failed?: () => void }) {
  const [size, setSize] = useState<{ uri: string; width: number; height: number }>();
  const frame = size?.uri === uri && size.width > 0 && size.height > 0 ? coverFrame(width, size, position, height) : { width, height, left: 0, top: 0 };
  return (
    <Image
      accessible={false}
      source={{ uri }}
      resizeMode="cover"
      onLoad={({ nativeEvent }) => setSize({ uri, width: nativeEvent.source.width, height: nativeEvent.source.height })}
      onError={failed}
      style={[styles.picture, frame]}
    />
  );
}

const styles = StyleSheet.create({
  band: { overflow: "hidden" },
  picture: { position: "absolute" },
});
