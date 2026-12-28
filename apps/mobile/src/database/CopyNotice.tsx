import { useEffect, useRef, useState } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { connection } from "../connection/runtime";
import { useDownloadQueue } from "../downloads/context";
import { dateTimeFormat, intlLocale, type MessageKey } from "../reuse/i18n";
import type { CopyState, CopyStop, DatabaseModel, DatabaseSelection } from "./model";
import { ProjectionStatus } from "./ProjectionAction";

const messages = {
  too_large: "mobileDatabase.stoppedTooLarge",
  no_room: "mobileDatabase.stoppedNoRoom",
  server_outdated: "mobileDatabase.stoppedServerOutdated",
  unreadable: "mobileDatabase.stoppedUnreadable",
  app_outdated: "mobileDatabase.stoppedAppOutdated",
} as const satisfies Record<CopyStop | "app_outdated", MessageKey>;

function useCopy(model: DatabaseModel | undefined, selection: DatabaseSelection | undefined) {
  const [value, setValue] = useState<{ model: DatabaseModel; selection: DatabaseSelection; copy?: CopyState }>();
  useEffect(() => {
    if (!model || !selection) return;
    return model.observeCopy(selection, (copy) => setValue({ model, selection, copy }));
  }, [model, selection]);
  return value && value.model === model && value.selection === selection ? value.copy : undefined;
}

type Props = {
  identity: AccountIdentity;
  model?: DatabaseModel;
  /** The copy whose values are on screen. */
  shown: DatabaseSelection;
  /** The database's copy, where a row is shown: it may stand still while the row's own copy is current. */
  database?: DatabaseSelection;
  online: boolean;
  /** This app is too old for the server, so nothing of this account is brought up to date. */
  outdated?: boolean;
  style?: StyleProp<ViewStyle>;
};

/**
 * One quiet line on a page read from a copy that is no longer brought up to date, with the reason and the day of what
 * is on screen. Nothing for a current copy, or for a failure that passes by itself. It asks the server only on request.
 */
export function CopyNotice({ identity, model, shown, database, online, outdated, style }: Props) {
  const { locale, dateOrder } = useAccountPresentation();
  const queue = useDownloadQueue();
  const displayed = useCopy(model, shown);
  const source = useCopy(model, database);
  const running = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => running.current?.abort(), []);
  const stopped = outdated ? "app_outdated" : (source?.stopped ?? displayed?.stopped);
  if (!model || !displayed || !stopped) return null;

  async function retry() {
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    try {
      // The server's answer about this app's version is kept for the whole account until it is asked again.
      if (outdated) await connection.checkServerProfile(identity);
      const stale = [source?.stopped && database, displayed?.stopped && shown].filter((selection) => !!selection);
      for (const selection of stale.length ? stale : [database ?? shown]) {
        if (queue) await model!.loadForViewing(selection, controller, queue.canReadProjection);
      }
    } catch {
      // The line stays, with the reason the refresh recorded.
    } finally {
      setBusy(false);
    }
  }

  const date = new Date(displayed.asOf);
  const format = dateTimeFormat(
    { day: "numeric", month: "long", ...(date.getFullYear() !== new Date().getFullYear() && { year: "numeric" }) },
    intlLocale(locale, dateOrder),
  );
  return (
    <View style={style}>
      <ProjectionStatus
        message={messages[stopped]}
        values={{ date: format.format(date) }}
        action="common.tryAgain"
        disabled={busy || (!online && !outdated)}
        retry={() => void retry()}
      />
    </View>
  );
}
