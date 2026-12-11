import { browserAuth } from "../../../modules/browser-auth";
import { connectionKeychain } from "../../../modules/connection-keychain";
import { allowsCustomScheme, browserRedirect } from "../../auth/authorization";
import { nativeConnectionCrypto } from "../../connection/runtime";
import type { ServerProfile } from "../../connection/types";
import { anchoredSecurityBrowser } from "../../security/browser";
import { withStepUp } from "../../security/stepUp";
import type { DeletionRequest } from "./flow";

export function deletionAuthentication(profile: ServerProfile, anchorTag: number) {
  return (request: DeletionRequest, signal: AbortSignal) =>
    withStepUp(
      {
        actionClass: "account-deletion",
        force: true,
        request,
        issuer: profile.issuer,
        redirect: browserRedirect(profile, browserAuth.claimedRedirectUri(), allowsCustomScheme(__DEV__)),
        allowLoopbackHttp: __DEV__,
        elapsed: () => connectionKeychain.clock().elapsedMs,
        crypto: nativeConnectionCrypto,
        withBrowser: anchoredSecurityBrowser(anchorTag),
      },
      signal,
      async () => {},
    );
}
