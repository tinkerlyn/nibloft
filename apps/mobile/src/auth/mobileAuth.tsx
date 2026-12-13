import { useIsFocused, useLinkTo, useNavigation } from "@react-navigation/native";
import { Linking } from "react-native";
import { subscribeDeletionSignIn } from "../account/deletion/native";
import { browserAuth } from "../../modules/browser-auth";
import {
  accountKey,
  beginAuthorization,
  completeAuthorization,
  connectServer,
  passwordSignIn,
  passwordSignInCode,
  profileKey,
  supportsPasswordSignIn,
  retryConnectionInitialization,
  useConnectionSnapshot,
  type AccountIdentity,
} from "../connection";
import { allowsCustomScheme, AuthorizationFlow } from "./authorization";
import { receiveSecurityCallback } from "../security/browserCallback";
import { FirstSignInTour } from "../setup/FirstSignInTour";
import { useAccountPreferences } from "../account/preferences/AccountProvider";
import { SignInScreen } from "./SignInScreen";

const scheme = "nibloft://";
const signInUrl = scheme + "sign-in";
const claimedRedirect = browserAuth.claimedRedirectUri();
export const authSimulatorMode = browserAuth.simulatorMode();
const connection = { beginAuthorization, completeAuthorization, connectServer, supportsPasswordSignIn, passwordSignIn, passwordSignInCode };
const flow = new AuthorizationFlow(connection, browserAuth, claimedRedirect, {
  appVersion: browserAuth.appVersion() ?? undefined,
  allowLoopbackHttp: __DEV__,
  allowCustomScheme: allowsCustomScheme(__DEV__),
});

browserAuth.addListener("onFlowChange", flow.observe);

export function SignInRoute() {
  const navigation = useNavigation();
  const linkTo = useLinkTo();
  const { select } = useAccountPreferences();
  const focused = useIsFocused();
  const { ready, startupError, profiles, accounts } = useConnectionSnapshot();
  const reconnect = accounts.flatMap(({ identity, state }) => {
    if (state !== "needs_sign_in") return [];
    const entry = profiles.find(({ profile }) => profileKey(profile) === profileKey(identity));
    return entry ? [{ profile: entry.profile, account: identity }] : [];
  });
  return (
    <SignInScreen
      flow={flow}
      accounts={accounts.map(({ identity }) => identity)}
      reconnect={reconnect}
      startup={{ ready, error: startupError, retry: retryConnectionInitialization }}
      focused={focused}
      FirstSignInTour={FirstSignInTour}
      onSignedIn={(identity) => {
        select(identity);
        linkTo("/");
      }}
      onClose={navigation.canGoBack() ? () => navigation.goBack() : undefined}
    />
  );
}

export function ExpiredAccountSignIn({
  identity,
  signOutTitle,
  signOutDisabled,
  onSignOut,
}: {
  identity: AccountIdentity;
  signOutTitle: string;
  signOutDisabled: boolean;
  onSignOut: () => void;
}) {
  const { ready, startupError, profiles, accounts } = useConnectionSnapshot();
  const profile = profiles.find((entry) => profileKey(entry.profile) === profileKey(identity))?.profile;
  const label = accounts.find((entry) => accountKey(entry.identity) === accountKey(identity))?.displayName ?? identity.userId;
  return (
    <SignInScreen
      flow={flow}
      accounts={accounts.map((entry) => entry.identity)}
      reauthenticate={profile && { profile, account: identity }}
      expiredAccount={{ identity, label, signOutTitle, signOutDisabled, signOut: onSignOut }}
      startup={{ ready, error: startupError, retry: retryConnectionInitialization }}
      focused
    />
  );
}

/** C01's link dispatcher can call this before routing general application URLs. */
export function handleIncomingAuthCallback(url: string, coldStart = false) {
  return receiveSecurityCallback(url) ? Promise.resolve("handled" as const) : flow.receiveCallback(url, coldStart);
}

async function routeUrl(url: string, coldStart = false) {
  const result = await handleIncomingAuthCallback(url, coldStart);
  if (result === "showSignIn") return signInUrl;
  if (result === "unrelated") return url;
  return undefined;
}

// React Navigation subscribes through this dispatcher. There is one live URL subscription.
export const authLinking = {
  prefixes: [scheme],
  async getInitialURL() {
    const [url, coldStart] = await Promise.all([Linking.getInitialURL(), browserAuth.consumeColdStart()]);
    return url ? routeUrl(url, coldStart) : undefined;
  },
  subscribe(listener: (url: string) => void) {
    let subscribed = true;
    const removeDeletionSignIn = subscribeDeletionSignIn(() => listener(signInUrl));
    const subscription = Linking.addEventListener("url", ({ url }) => {
      void routeUrl(url).then((nextUrl) => {
        if (subscribed && nextUrl) listener(nextUrl);
      });
    });
    return () => {
      subscribed = false;
      subscription.remove();
      removeDeletionSignIn();
    };
  },
};
