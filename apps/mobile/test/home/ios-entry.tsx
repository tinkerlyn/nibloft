// Entry for checking Home on the simulator against test/home/ios-server.mjs: signs in to the fixture given by
// `--nibloft-connection-check={"issuer":"…","selectAccount":true}`, then opens the normal app. Build it as an embedded,
// ad hoc-signed app with its own bundle ID (see scripts/ios-connection-check.mjs) and ENTRY_FILE set to this file.
import "../../src/runtime/install";
import { registerRootComponent } from "expo";
import { useEffect, useState } from "react";
import { Text } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { connectionKeychain } from "../../modules/connection-keychain";
import { nibloftCore } from "../../modules/nibloft-core";
import { beginAuthorization, completeAuthorization, connectServer } from "../../src/connection";
import { MobileAppRoot } from "../../src/navigation/MobileApp";
import { saveAccountSelection } from "../../src/account/preferences/runtime";

const fixtureScheme = "nibloft-home-check://";

async function authorize(issuer: string) {
  const profile = await connectServer(issuer);
  const { handle, authorizeUrl } = await beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const reply = await connectionKeychain.request(
    "home-approve",
    issuer + "/__connection_check/approve?" + new URLSearchParams({ authorizeUrl }),
    "GET",
    {},
    null,
    8_000,
  );
  if ("error" in reply || reply.status !== 200) throw new Error("Local test sign-in failed");
  return completeAuthorization(handle, JSON.parse(reply.body).callbackUrl);
}

function HomeCheck() {
  const [message, setMessage] = useState("Connecting to the local Home fixture");
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const input = connectionKeychain.checkInput?.();
    if (ready && input && (JSON.parse(input) as { compact?: boolean }).compact) {
      const resize = requestAnimationFrame(() => {
        void nibloftCore.resizeSmokeWindow(false);
      });
      return () => cancelAnimationFrame(resize);
    }
  }, [ready]);
  useEffect(() => {
    const input = connectionKeychain.checkInput?.();
    const options = input ? (JSON.parse(input) as { issuer?: string; selectAccount?: boolean }) : {};
    const { issuer, selectAccount } = options;
    if (!issuer) {
      setReady(true);
      return;
    }
    void authorize(issuer)
      .then(async (identity) => {
        if (selectAccount) await saveAccountSelection(identity);
      })
      .then(
        () => setReady(true),
        (error: unknown) => setMessage(error instanceof Error ? error.message : "Local fixture failed"),
      );
  }, []);
  return (
    <SafeAreaProvider>
      {ready ? (
        <MobileAppRoot fixtureScheme={fixtureScheme} />
      ) : (
        <SafeAreaView>
          <Text>{message}</Text>
        </SafeAreaView>
      )}
    </SafeAreaProvider>
  );
}

registerRootComponent(HomeCheck);
