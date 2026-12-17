import { useEffect, useMemo, useState } from "react";
import { connectionKeychain } from "../../modules/connection-keychain";
import { customIconId, customIconUrl } from "../reuse/sidebar";

type Icon = string | null;
const empty = new Map<string, Icon>();
const capacity = 48;
let nextRequest = 0;

export function sidebarIconPath(value: string) {
  const id = customIconId(value) ?? (value.startsWith("custom:") ? value.slice("custom:".length) : null);
  return id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? customIconUrl(id) : undefined;
}

export function useSidebarIcons(account: string, issuer: string, online: boolean) {
  const [cache, setCache] = useState<{ account: string; icons: Map<string, Icon> }>();
  const icons = cache?.account === account ? cache.icons : empty;
  const requests = useMemo(() => ({ pending: new Map<string, string>() }), [account, online]);
  useEffect(() => () => {
    for (const id of requests.pending.values()) void connectionKeychain.cancelRequest(id).catch(() => undefined);
    requests.pending.clear();
  }, [requests]);

  function load(value: string) {
    const path = sidebarIconPath(value);
    if (!online || !path || icons.has(value) || requests.pending.has(value)) return;
    const id = "sidebar-icon-" + ++nextRequest;
    requests.pending.set(value, id);
    // Custom icons are public on the connected instance. Send no account credentials.
    void connectionKeychain.requestBinary(id, issuer + path, {}, 8_000).then((response) => {
      if (requests.pending.get(value) !== id || "error" in response) return;
      const mime = response.headers["content-type"]?.split(";")[0];
      const uri = response.status === 200 && response.base64 && mime && /^image\/(png|jpeg|webp|gif)$/.test(mime)
        ? `data:${mime};base64,${response.base64}`
        : null;
      if (response.status !== 200 && response.status !== 404) return;
      setCache((previous) => {
        const updated = new Map(previous?.account === account ? previous.icons : empty);
        updated.set(value, uri);
        if (updated.size > capacity) updated.delete(updated.keys().next().value!);
        return { account, icons: updated };
      });
    }).catch(() => undefined).finally(() => {
      requests.pending.delete(value);
    });
  }

  return { icons, load };
}
