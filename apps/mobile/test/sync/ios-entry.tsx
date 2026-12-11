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

const fixtureScheme = "nibloft-r02-check://";

async function authorize(issuer: string) {
  const profile = await connectServer(issuer);
  const { handle, authorizeUrl } = await beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const reply = await connectionKeychain.request(
    "r02-approve",
    issuer + "/__connection_check/approve?" + new URLSearchParams({ authorizeUrl }),
    "GET",
    {},
    null,
    8_000,
  );
  if ("error" in reply || reply.status !== 200) throw new Error("Local test sign-in failed");
  return completeAuthorization(handle, JSON.parse(reply.body).callbackUrl);
}

function SyncCheck() {
  const [message, setMessage] = useState("Connecting to the local sync fixture");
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

registerRootComponent(SyncCheck);
