import { useEffect, useState } from "react";
import { Image, type ImageStyle, type StyleProp } from "react-native";
import { connectionKeychain } from "../../modules/connection-keychain";
import { validIssuer } from "../connection/types";
import { nibloftLogo } from "./logo";

let nextRequest = 0;

export function signInLogoUrl(issuer: string, path: string | null | undefined) {
  const match = path?.match(/^\/api\/branding\/logo\?v=[a-f0-9]+$/);
  if (!match || match[0] !== path || !validIssuer(issuer)) return undefined;
  return `${issuer}${path}&format=png`;
}

/** Mount separately for each validated instance and logo version. */
export function SignInLogo({ url, style }: { url?: string; style: StyleProp<ImageStyle> }) {
  const [uri, setUri] = useState<string>();
  useEffect(() => {
    if (!url) return;
    const id = "sign-in-logo-" + ++nextRequest;
    let active = true;
    // The native binary transport has no cookies, credential storage or redirect following.
    void connectionKeychain
      .requestBinary(id, url, {}, 8_000)
      .then((response) => {
        if (!active || "error" in response || response.status !== 200 || !response.base64) return;
        const type = response.headers["content-type"]?.split(";")[0].trim().toLowerCase();
        if (type && /^image\/(png|jpeg|webp|gif)$/.test(type)) setUri(`data:${type};base64,${response.base64}`);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      void connectionKeychain.cancelRequest(id).catch(() => undefined);
    };
  }, [url]);

  return (
    <Image
      accessible={false}
      accessibilityIgnoresInvertColors
      source={uri ? { uri } : nibloftLogo}
      onError={uri ? () => setUri(undefined) : undefined}
      resizeMode="contain"
      style={style}
    />
  );
}
