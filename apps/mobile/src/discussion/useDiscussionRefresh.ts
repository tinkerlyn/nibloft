import { useLayoutEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { connectionKeychain } from "../../modules/connection-keychain";
import { connection } from "../connection";
import { accountKey } from "../connection/types";
import type { SyncEngine } from "../sync/engine";
import { discussionCheck, type DiscussionAccess } from "../sync/personal/foreground";

function path(network = connectionKeychain.downloadNetwork()) {
  if (AppState.currentState !== "active" || !network.available) return "offline";
  return network.wifi ? "wifi" : "metered";
}

export function useDiscussionRefresh(engine: SyncEngine | undefined, key: string, pageId: string, access: DiscussionAccess | undefined, online: boolean) {
  const [network, setNetwork] = useState(() => path());
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const refresh = useRef<() => void>(undefined);

  useLayoutEffect(() => {
    let pending: AbortController | undefined;
    let watch: AbortController | undefined;
    let stop: (() => void) | undefined;
    const allowed = (wifiOnly: boolean) => {
      const account = connection.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === key);
      const current = path();
      return (
        engine?.personalDataAvailable() === true &&
        account?.state === "online" &&
        !account.recoveryPending &&
        current !== "offline" &&
        (!wifiOnly || current === "wifi")
      );
    };
    const close = () => {
      refresh.current = undefined;
      pending?.abort();
      pending = undefined;
      watch?.abort();
      stop?.();
      stop = undefined;
    };
    // A gesture belongs to this pane and this attempt only, including while
    // waiting for an earlier sync pass. Never put it in the watched set.
    const request = () => {
      if (!engine || !access || pending || refresh.current !== request || !allowed(!!access.wifi)) return;
      const attempt = new AbortController();
      pending = attempt;
      setState("loading");
      const finish = (result: "idle" | "failed") => {
        if (attempt.signal.aborted) return;
        attempt.abort();
        pending = undefined;
        setState(result);
      };
      void engine.refreshDiscussion(pageId, discussionCheck(pageId, access, attempt.signal, allowed)).then(
        () => finish("idle"),
        () => finish("failed"),
      );
    };
    // Cancel in the native callback. React may batch a disconnect and a
    // reconnect into one render with the same final connection state.
    const update = (current = path()) => {
      setNetwork(current);
      if (!online || !engine?.personal || !access || current === "offline" || (access.wifi && current !== "wifi") || !allowed(!!access.wifi)) {
        close();
        setState("idle");
        return;
      }
      if (refresh.current) return;
      refresh.current = request;
      setState("idle");
      if (access.pinned) {
        watch = new AbortController();
        stop = engine.personal.watchPage(pageId, discussionCheck(pageId, access, watch.signal, allowed));
        request();
      }
    };
    const listener = connectionKeychain.addListener("connectionPathChanged", (event) => update(path(event)));
    const app = AppState.addEventListener("change", (status) => update(status === "active" ? path() : "offline"));
    const account = connection.subscribe(() => update());
    update();
    return () => {
      listener.remove();
      app.remove();
      account();
      close();
    };
  }, [engine, key, pageId, access, online]);

  const wifiPaused = !!access?.wifi && network === "metered";
  return {
    loading: state === "loading",
    failed: state === "failed",
    offline: network === "offline",
    wifiPaused,
    onRefresh: online && network !== "offline" && !wifiPaused && access && engine?.personal ? () => refresh.current?.() : undefined,
  };
}
