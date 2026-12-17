import { useEffect, useState } from "react";
import { Image } from "react-native";
import { connectionKeychain } from "../../modules/connection-keychain";
import { nibloftLogo } from "../auth/logo";

let nextRequest = 0;

// The discovery document carries a public, versioned path. Never hand a server-provided
// URL to UIKit or attach session credentials to a logo request.
export function sidebarLogoUrl(issuer: string, path?: string | null) {
  return path && /^\/api\/branding\/logo\?v=[a-f0-9]+$/.test(path) ? issuer + path : undefined;
}

export function bundledSidebarLogo() {
  return Image.resolveAssetSource(nibloftLogo)?.uri;
}

export function useSidebarLogo(issuer: string, path: string | null | undefined, online: boolean) {
  const url = sidebarLogoUrl(issuer, path);
  const [cached, setCached] = useState<{ url: string; uri: string }>();
  useEffect(() => {
    if (!url || !online || cached?.url === url) return;
    const id = "sidebar-logo-" + ++nextRequest;
    let current = true;
    void connectionKeychain
      .requestBinary(id, url + "&format=png", {}, 8_000)
      .then((response) => {
        if (!current || "error" in response || response.status !== 200 || !response.base64) return;
        const mime = response.headers["content-type"]?.split(";")[0];
        if (mime && /^image\/(png|jpeg|webp|gif)$/.test(mime)) setCached({ url, uri: `data:${mime};base64,${response.base64}` });
      })
      .catch(() => undefined);
    return () => {
      current = false;
      void connectionKeychain.cancelRequest(id).catch(() => undefined);
    };
  }, [url, online, cached?.url]);
  return cached && cached.url === url ? cached.uri : bundledSidebarLogo();
}
