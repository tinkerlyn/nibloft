import { useEffect, useState, useSyncExternalStore } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, radius, space, typography } from "../../design/tokens";
import type { DownloadQueue } from "../../downloads/queue";
import { openDocumentEditing } from "../../sync/native";
import type { Peer } from "./presence";
import { liveRoutes } from "./protocol";
import type { LivePane } from "./rooms";

const nobody: readonly Peer[] = [];
const subscribeNobody = () => () => {};
/** The names that fit above a page in a narrow pane; the rest are counted in one more badge. */
const SHOWN = 8;

/** Who else is on the page, from its live room. */
export function usePeers(pane: LivePane | undefined): readonly Peer[] {
  return useSyncExternalStore(pane?.subscribe ?? subscribeNobody, pane?.peers ?? (() => nobody));
}

/** Whether the account's server has live rooms, as its stored discovery document says. */
function useLiveRoutes(): boolean {
  return !!liveRoutes(useAccountPreferences().profile?.profile.descriptor.operations.documents);
}

/** The live room of a page in the read view, while its text `shows`: its changes are fetched soon. Returns who is there. */
export function useLiveReader(pageId: string, queue: DownloadQueue | undefined, shows: boolean): readonly Peer[] {
  const { account } = useAccountPreferences();
  const identity = useLiveRoutes() ? account?.identity : undefined;
  const [pane, setPane] = useState<LivePane>();
  // Counts the account's rooms destroyed under this page: each time, it asks for them again.
  const [opening, setOpening] = useState(0);
  useEffect(() => {
    if (!identity || !queue || !shows) return;
    let live = true;
    let stop: (() => void) | undefined;
    let opened: LivePane | undefined;
    void openDocumentEditing(identity, queue)
      .then((editing) => {
        if (!live) return;
        stop = editing.onDestroyed(() => live && setOpening((count) => count + 1));
        setPane((opened = editing.joinReader(pageId, () => queue.readAgain(pageId))));
      })
      .catch(() => undefined);
    return () => {
      live = false;
      stop?.();
      opened?.close();
      setPane(undefined);
    };
  }, [identity, queue, pageId, shows, opening]);
  return usePeers(pane);
}

/**
 * A round badge for everyone else on the page, as in the web app: their first letter in their colour. The row keeps its
 * height while nobody else is there, so that the text stays where it is when somebody comes or goes.
 */
export function LivePeople({ peers }: { peers: readonly Peer[] }) {
  const { t, scheme } = useAccountPresentation();
  if (!useLiveRoutes()) return null;
  const rest = peers.length > SHOWN ? peers.slice(SHOWN - 1) : [];
  const badge = (key: string | number, text: string, label: string, backgroundColor: string, color: string) => (
    <View key={key} accessible accessibilityRole="image" accessibilityLabel={label} style={[styles.badge, { backgroundColor }]}>
      <Text allowFontScaling={false} style={[styles.initial, { color }]}>
        {text}
      </Text>
    </View>
  );
  const name = (peer: Peer) => t("editor.presence", { name: peer.name });
  return (
    <View style={styles.people}>
      {peers
        .slice(0, peers.length - rest.length)
        .map((peer) => badge(peer.clientId, [...peer.name][0]!.toUpperCase(), name(peer), peer.color, colors.onBadge[scheme]))}
      {!!rest.length && badge("rest", `+${rest.length}`, rest.map(name).join(", "), colors.fillSecondary[scheme], colors.labelSecondary[scheme])}
    </View>
  );
}

const styles = StyleSheet.create({
  people: { flexDirection: "row", justifyContent: "flex-end", gap: space[2], height: 24 },
  badge: { height: 24, minWidth: 24, borderRadius: radius.capsule, alignItems: "center", justifyContent: "center" },
  initial: { fontSize: typography.badge.size, lineHeight: typography.badge.lineHeight, fontWeight: typography.badge.weight },
});
