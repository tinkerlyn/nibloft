import { useEffect, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { ConnectionError } from "../connection/errors";
import { PageAction } from "../design/PageAction";
import { colors, space } from "../design/tokens";
import { useDownloadQueue } from "../downloads/context";
import { pauses } from "../downloads/messages";
import type { MessageKey } from "../reuse/i18n";
import type { DatabaseModel, DatabaseSelection } from "./model";

const idle = () => () => {};

type Props = {
  model?: DatabaseModel;
  selection: DatabaseSelection;
  online: boolean;
  /** False where the page shows another copy: this one is loaded, and then left as it is. */
  follow?: boolean;
};

type ProjectionState = { message: MessageKey; retry?: () => void };

/** Loads the copy a mounted page shows, and keeps it up to date as long as the page is on screen. */
export function useProjection({ model, selection, online, follow = true }: Props): ProjectionState {
  const queue = useDownloadQueue();
  const pause = useSyncExternalStore(queue?.subscribe ?? idle, queue?.foregroundPause ?? (() => undefined));
  const [failure, setFailure] = useState<{ selection: DatabaseSelection; message: MessageKey }>();
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{ model: DatabaseModel; selection: DatabaseSelection; stopped?: boolean }>();
  useEffect(() => {
    if (!model || !queue || !online || pause) return;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    let delay = 1_000;
    const stop = queue.subscribe(() => {
      if (queue.foregroundPause()) controller?.abort();
    });
    const run = async () => {
      if (!active || queue.foregroundPause()) return;
      controller = new AbortController();
      try {
        const result = await model.loadForViewing(selection, controller, queue.canReadProjection);
        if (!active || queue.foregroundPause()) return;
        if (result === "current") {
          setFailure(undefined);
          setLoaded({ model, selection });
          return;
        }
        if (result === "unavailable") setFailure({ selection, message: "mobileSidebar.notAvailable" });
      } catch (error) {
        if (!active || queue.foregroundPause()) return;
        if (!controller.signal.aborted) {
          const tooLarge = error instanceof ConnectionError && error.details.serverCode === "database_projection_too_large";
          setFailure({ selection, message: tooLarge ? "error.databaseProjectionTooLarge" : "mobileDatabase.loadFailed" });
          if (tooLarge) return setLoaded({ model, selection, stopped: true });
          if (error instanceof ConnectionError && error.details.retryAfterMs) delay = Math.max(delay, error.details.retryAfterMs);
        }
      }
      timer = setTimeout(() => void run(), Math.min(2_147_483_647, delay));
      delay = Math.min(60_000, delay * 2);
    };
    void run();
    return () => {
      active = false;
      setLoaded(undefined);
      controller?.abort();
      clearTimeout(timer);
      stop();
    };
  }, [model, queue, selection, online, pause, retry]);
  useEffect(() => {
    if (!follow || !loaded || !queue) return;
    // Asked for from the start again when it is lost: that says why, and tries again at its own pace.
    const viewer = { allowed: queue.canReadProjection, lost: () => setRetry((revision) => revision + 1) };
    return loaded.model.followLive(loaded.selection, viewer, loaded.stopped);
  }, [follow, loaded, queue]);
  if (!online || pause === "offline") return { message: "mobileDownloads.unavailableOffline" };
  if (pause) return { message: pauses[pause] };
  if (failure?.selection === selection) return {
    message: failure.message,
    retry: () => { setFailure(undefined); setRetry((revision) => revision + 1); },
  };
  return { message: "common.loading" };
}

type StatusProps = ProjectionState & {
  values?: Record<string, string>;
  /** The retry button's text, shown beside its symbol. */
  action?: MessageKey;
  disabled?: boolean;
};

export function ProjectionStatus({ message, values, retry, action, disabled }: StatusProps) {
  const { t, scheme } = useAccountPresentation();
  return (
    <View style={{ alignItems: "flex-start", gap: space[1] }}>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.labelSecondary[scheme] }}>{t(message, values)}</Text>
      {retry && (
        <PageAction
          scheme={scheme}
          symbol="arrow.clockwise"
          label={t(action ?? "surfaceSync.retry")}
          title={action && t(action)}
          disabled={disabled}
          onPress={retry}
        />
      )}
    </View>
  );
}

export function ProjectionAction({ silent, ...options }: Props & { silent?: boolean }) {
  const state = useProjection(options);
  return silent ? null : <ProjectionStatus {...state} />;
}
