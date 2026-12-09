import { useCallback, useRef, useState } from "react";
import { useFocusEffect, useLinkTo } from "@react-navigation/native";
import { AppState, Text } from "react-native";
import { AuthButton } from "../../auth/SignInScreen";
import { authErrorMessage } from "../../auth/messages";
import { accountKey, connection, retryConnectionInitialization, useConnectionSnapshot, type AccountIdentity } from "../../connection";
import { onConnectionPathChanged } from "../../connection/runtime";
import { colors, typography, type Scheme } from "../../design/tokens";
import { t } from "../../reuse/i18n";
import { AccountList } from "./AccountList";

export function Connections({ scheme }: { scheme: Scheme }) {
  const linkTo = useLinkTo();
  const { ready, accounts, startupError } = useConnectionSnapshot();
  const [available, setAvailable] = useState<boolean>();
  const [signOutError, setSignOutError] = useState(false);
  const checks = useRef(new Set<string>());

  useFocusEffect(
    useCallback(() => {
      if (!ready) return;
      const checkAccounts = () => {
        for (const { identity, state } of connection.getSnapshot().accounts) {
          if (state !== "online" && state !== "offline") continue;
          const key = accountKey(identity);
          if (checks.current.has(key)) continue;
          checks.current.add(key);
          void connection
            .checkAccount(identity)
            .catch(() => undefined)
            .finally(() => checks.current.delete(key));
        }
      };
      checkAccounts();
      const appState = AppState.addEventListener("change", (state) => {
        if (state === "active") checkAccounts();
      });
      const network = onConnectionPathChanged((hasNetwork) => {
        setAvailable(hasNetwork);
        if (hasNetwork) checkAccounts();
      });
      return () => {
        appState.remove();
        network.remove();
      };
    }, [ready]),
  );

  function signOut(identity: AccountIdentity) {
    setSignOutError(false);
    void connection.signOut(identity).catch(() => setSignOutError(true));
  }

  return (
    <>
      {ready && <AccountList accounts={accounts} available={available} scheme={scheme} onSignOut={signOut} />}
      {(startupError || signOutError) && (
        <Text accessibilityRole="alert" style={{ color: colors.danger[scheme] }} dynamicTypeRamp={typography.stateMessage.textStyle}>
          {authErrorMessage(startupError ?? "storage")}
        </Text>
      )}
      {startupError && (
        <AuthButton title={t("mobileAuth.tryAgain")} scheme={scheme} onPress={() => void retryConnectionInitialization().catch(() => undefined)} />
      )}
      {ready && <AuthButton title={t("mobileSample.addServer")} scheme={scheme} onPress={() => linkTo("/sign-in")} />}
    </>
  );
}
