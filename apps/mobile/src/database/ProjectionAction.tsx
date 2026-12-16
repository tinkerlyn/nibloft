import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { ConnectionError } from "../connection/errors";
import { PageAction } from "../design/PageAction";
import { colors } from "../design/tokens";
import { useDownloadQueue } from "../downloads/context";
import { pauses } from "../downloads/messages";
import type { MessageKey } from "../reuse/i18n";
import type { DatabaseModel, DatabaseSelection } from "./model";

const emptySubscribe = () => () => {};
const unavailable = () => "account" as const;

type Props = {
  model?: DatabaseModel;
  selection: DatabaseSelection;
  online: boolean;
  refresh?: boolean;
  name?: string;
};

/** One press, no queued retry. Cancel the request on closure or policy change
 * without cancelling any existing refresh this pane might have joined. */
export function ProjectionAction({ model, selection, online, refresh = false, name }: Props) {
  const { t, scheme } = useAccountPresentation();
  const queue = useDownloadQueue();
  const network = useSyncExternalStore(queue?.subscribe ?? emptySubscribe, queue?.foregroundPause ?? unavailable);
  const pause = online ? network : "offline";
  const scope = useMemo(() => ({ model, selection, queue, pause }), [model, selection, queue, pause]);
  const live = useRef<{ scope: object; request?: AbortController } | undefined>(undefined);
  const [status, setStatus] = useState<{ scope: object; message: MessageKey }>();
  useLayoutEffect(() => {
    if (!queue || pause || !model) return;
    const pane = { scope, request: undefined as AbortController | undefined };
    live.current = pane;
    const stop = queue.subscribe(() => {
      if (queue.foregroundPause()) pane.request?.abort();
    });
    return () => {
      live.current = undefined;
      pane.request?.abort();
      stop();
    };
  }, [scope, queue, model, pause]);
  if (!model) return null;
  const title = selection.rowId
    ? t(refresh ? "mobileDatabase.refreshRow" : "mobileDatabase.loadRow")
    : t(refresh ? "mobileDatabase.refreshDatabase" : "mobileDatabase.loadDatabase");
  const label = name ? title + " · " + name : title;
  const note = pause ? pauses[pause] : status?.scope === scope ? status.message : undefined;
  async function press() {
    const pane = live.current;
    if (!pane || pane.scope !== scope || pane.request || !queue || queue.foregroundPause() || !model) return;
    const controller = new AbortController();
    pane.request = controller;
    setStatus({ scope, message: "common.loading" });
    let issue: MessageKey | undefined;
    try {
      const result = await model.loadForViewing(selection, controller, queue.allowsProjection);
      if (result !== "current") issue = result === "unavailable" ? "mobileSidebar.notAvailable" : "mobileDatabase.loadFailed";
    } catch (error) {
      issue =
        error instanceof ConnectionError && error.details.serverCode === "database_projection_too_large"
          ? "error.databaseProjectionTooLarge"
          : "mobileDatabase.loadFailed";
    } finally {
      pane.request = undefined;
      if (live.current === pane) setStatus(issue ? { scope, message: issue } : undefined);
    }
  }
  return (
    <View style={{ alignItems: "flex-start", maxWidth: "100%" }}>
      <PageAction
        scheme={scheme}
        label={label}
        title={label}
        symbol={refresh ? "arrow.clockwise" : "arrow.down.circle"}
        disabled={!!pause || note === "common.loading"}
        onPress={() => void press()}
      />
      {note && (
        <Text accessibilityLiveRegion="polite" style={{ color: colors.labelSecondary[scheme] }}>
          {t(note)}
        </Text>
      )}
    </View>
  );
}
