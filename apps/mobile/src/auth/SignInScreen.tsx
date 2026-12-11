import { useEffect, useRef, useState, useSyncExternalStore, type ComponentRef, type ComponentType } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  findNodeHandle,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, hitTarget, layout, radius, space, themed, typography, type Scheme } from "../design/tokens";
import { t } from "../reuse/i18n";
import { accountKey, HOSTED_ISSUER, type AccountIdentity, type ConnectionErrorCode, type ServerProfile } from "../connection";
import type { AuthorizationFlow, SignInSource } from "./authorization";
import { BrowserSetupAssistant } from "../setup/BrowserSetup";
import { SetupEntry } from "../setup/SetupEntry";
import { firstSignInTour } from "../setup/browser";
import { authErrorMessage, authProgressMessage } from "./messages";

type Reauthentication = { profile: ServerProfile; account: AccountIdentity };
type ExpiredAccount = {
  identity: AccountIdentity;
  label: string;
  signOutTitle: string;
  signOutDisabled: boolean;
  signOut: () => void;
};

export type SignInScreenProps = {
  flow: AuthorizationFlow;
  accounts: readonly AccountIdentity[];
  focused?: boolean;
  reauthenticate?: Reauthentication;
  reconnect?: readonly Reauthentication[];
  startup?: { ready: boolean; error?: ConnectionErrorCode; retry: () => Promise<void> };
  onClose?: () => void;
  onSignedIn?: (account: AccountIdentity) => void;
  onSignOut?: (account: AccountIdentity) => void;
  expiredAccount?: ExpiredAccount;
  FirstSignInTour?: ComponentType<{ identity: AccountIdentity }>;
};

export function SignInScreen({
  flow,
  accounts,
  focused,
  reauthenticate,
  reconnect = [],
  startup,
  onClose,
  onSignedIn,
  onSignOut,
  expiredAccount,
  FirstSignInTour,
}: SignInScreenProps) {
  const scheme: Scheme = useColorScheme() === "dark" ? "dark" : "light";
  const { width } = useWindowDimensions();
  const anchor = useRef<ComponentRef<typeof View>>(null);
  const [owner] = useState(() => Symbol("sign-in window"));
  const state = useSyncExternalStore(flow.subscribe, () => flow.getState(owner));
  const incoming = useSyncExternalStore(flow.subscribe, flow.getIncoming);
  const [custom, setCustom] = useState(false);
  const [address, setAddress] = useState("");
  const [adding, setAdding] = useState(false);
  const [localError, setLocalError] = useState<string>();
  const [setupActive, setSetupActive] = useState(false);
  const [setupAccount, setSetupAccount] = useState<AccountIdentity>();
  const [selectedReconnect, setSelectedReconnect] = useState<Reauthentication>();
  const knownAccounts = useRef(accounts);
  const busy = state.kind === "busy" || state.kind === "ready" || state.kind === "otherWindow";
  const signedIn = state.kind === "signedIn" ? state.account : setupAccount;
  const signedInElsewhere = expiredAccount && signedIn && accountKey(signedIn) !== accountKey(expiredAccount.identity);
  const target = adding && !signedInElsewhere ? undefined : (reauthenticate ?? selectedReconnect);
  const account = signedInElsewhere ? undefined : signedIn;
  const error = localError ?? (state.kind === "error" ? authErrorMessage(state.code) : undefined);
  const serverLabel = state.kind === "ready" ? t("mobileAuth.serverReady", { server: state.issuer }) : undefined;
  const replacementNotice = state.kind === "confirmReplacement" ? t("mobileAuth.confirmReplacement", { server: state.issuer }) : undefined;
  const notice =
    state.kind === "identityMismatch" || signedInElsewhere
      ? t("mobileAuth.identityMismatch")
      : state.kind === "confirmRedirect"
        ? t("mobileAuth.confirmRedirect", { server: state.origin })
        : state.kind === "otherWindow"
          ? t("mobileAuth.otherWindow")
          : undefined;
  const startupError = startup?.error ? authErrorMessage(startup.error) : undefined;

  useEffect(() => () => flow.close(owner), [flow, owner]);
  useEffect(() => {
    if (focused && incoming) flow.claimIncoming(owner);
  }, [flow, focused, incoming, owner]);

  useEffect(() => {
    const announcement = startupError ?? error ?? replacementNotice ?? notice ?? serverLabel;
    if (announcement) AccessibilityInfo.announceForAccessibility(announcement);
  }, [error, notice, replacementNotice, serverLabel, startupError]);

  function withAnchor(action: (tag: number) => void) {
    const tag = findNodeHandle(anchor.current);
    if (typeof tag !== "number") {
      setLocalError(authErrorMessage("browser_unavailable"));
      return;
    }
    Keyboard.dismiss();
    setLocalError(undefined);
    action(tag);
  }

  function enter(source: SignInSource) {
    knownAccounts.current = accounts;
    withAnchor((anchorTag) => {
      void flow.start({ owner, source, accounts, anchorTag });
    });
  }

  function cancel() {
    void flow.cancel().catch(() => setLocalError(authErrorMessage("browser_failed")));
  }

  function bringForward() {
    void flow
      .bringForward()
      .then((opened) => {
        if (!opened) setLocalError(authErrorMessage("browser_unavailable"));
      })
      .catch(() => setLocalError(authErrorMessage("browser_unavailable")));
  }

  function decide(choice: "retry" | "add") {
    withAnchor((tag) => {
      if (choice === "add") setAdding(true);
      void flow.chooseMismatch(owner, choice, tag, accounts);
    });
  }

  function useReplacement() {
    withAnchor((tag) => {
      if (flow.chooseReplacement(owner, tag, accounts) && target) setAdding(true);
    });
  }

  function addAnother() {
    setAdding(true);
    setCustom(false);
    setAddress("");
    setSetupActive(false);
    setSetupAccount(undefined);
    flow.clear(owner);
  }

  function backToServers() {
    setCustom(false);
    setSetupActive(false);
    setLocalError(undefined);
    flow.clear(owner);
  }

  const title = target || (expiredAccount && !adding) ? t("mobileAuth.reauth") : adding ? t("mobileAuth.addAccount") : t("mobileAuth.signIn");
  const heading = account ? t("mobileAuth.signedIn", { server: account.issuer }) : title;

  return (
    <SafeAreaView style={[styles.safeArea, { backgroundColor: themed(colors.background, scheme) }]}>
      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingHorizontal: width < layout.contentMin ? layout.document.marginCompact : layout.document.margin }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        <View ref={anchor} collapsable={false} style={styles.form}>
          {onClose && (!custom || account) && <AuthButton title={t("common.back")} scheme={scheme} disabled={busy} onPress={onClose} />}
          <Text
            accessibilityRole="header"
            dynamicTypeRamp={typography.stateTitle.textStyle}
            style={[styles.title, { color: themed(colors.labelPrimary, scheme) }]}
          >
            {heading}
          </Text>
          {error && (
            <AuthMessage scheme={scheme} danger>
              {error}
            </AuthMessage>
          )}
          {notice && <AuthMessage scheme={scheme}>{notice}</AuthMessage>}
          {expiredAccount && (
            <>
              <AuthMessage scheme={scheme}>{t("mobileSecurity.signedOut")}</AuthMessage>
              <AuthMessage scheme={scheme}>
                {t("mobileAuth.reconnectAccount", { account: expiredAccount.label, server: expiredAccount.identity.issuer })}
              </AuthMessage>
            </>
          )}
          {startup && !startup.ready && !busy ? (
            startupError ? (
              <>
                <AuthMessage scheme={scheme} danger>
                  {startupError}
                </AuthMessage>
                <AuthButton title={t("mobileAuth.tryAgain")} scheme={scheme} onPress={() => void startup.retry().catch(() => undefined)} />
              </>
            ) : (
              <AuthMessage scheme={scheme}>{t("common.loading")}</AuthMessage>
            )
          ) : state.kind === "otherWindow" ? (
            <>
              <AuthButton title={t("mobileAuth.bringForward")} scheme={scheme} primary onPress={bringForward} />
              <AuthButton title={t("mobileAuth.cancelSignIn")} scheme={scheme} disabled={!state.cancellable} onPress={cancel} />
            </>
          ) : state.kind === "ready" ? (
            <>
              {serverLabel && <AuthMessage scheme={scheme}>{serverLabel}</AuthMessage>}
              <AuthButton title={t("mobileAuth.continue")} scheme={scheme} primary onPress={() => flow.confirm(owner)} />
              <AuthButton title={t("mobileAuth.cancelSignIn")} scheme={scheme} onPress={cancel} />
            </>
          ) : state.kind === "busy" ? (
            <>
              <View accessible style={styles.progress} accessibilityState={{ busy: true }} accessibilityLabel={authProgressMessage(state.phase)}>
                <ActivityIndicator accessible={false} color={themed(colors.tint, scheme)} />
                <AuthMessage scheme={scheme}>{authProgressMessage(state.phase)}</AuthMessage>
              </View>
              <AuthButton title={t("mobileAuth.cancelSignIn")} scheme={scheme} disabled={state.phase === "finishing"} onPress={cancel} />
            </>
          ) : account ? (
            <>
              {setupAccount && <BrowserSetupAssistant issuer={setupAccount.issuer} />}
              {FirstSignInTour && firstSignInTour(account, knownAccounts.current, !!expiredAccount || !!target) && <FirstSignInTour identity={account} />}
              {onSignedIn && <AuthButton title={t("mobileAuth.continue")} scheme={scheme} primary onPress={() => onSignedIn(account)} />}
              <AuthButton title={t("mobileAuth.addAccount")} scheme={scheme} onPress={addAnother} />
              {onSignOut && <AuthButton title={t("mobileAuth.signOut")} scheme={scheme} onPress={() => onSignOut(account)} />}
            </>
          ) : state.kind === "identityMismatch" ? (
            <>
              {state.received?.name && <AuthMessage scheme={scheme}>{state.received.name}</AuthMessage>}
              {state.received?.email && <AuthMessage scheme={scheme}>{state.received.email}</AuthMessage>}
              <AuthButton title={t("mobileAuth.tryAgain")} scheme={scheme} primary onPress={() => decide("retry")} />
              <AuthButton title={t("mobileAuth.useOther")} scheme={scheme} onPress={() => decide("add")} />
              <AuthButton title={t("common.cancel")} scheme={scheme} onPress={() => flow.clear(owner)} />
            </>
          ) : state.kind === "confirmRedirect" ? (
            <>
              <AuthButton title={t("mobileAuth.continue")} scheme={scheme} primary onPress={() => enter({ address: state.origin })} />
              <AuthButton title={t("common.cancel")} scheme={scheme} onPress={() => flow.clear(owner)} />
            </>
          ) : state.kind === "confirmReplacement" ? (
            <>
              {replacementNotice && <AuthMessage scheme={scheme}>{replacementNotice}</AuthMessage>}
              <AuthButton title={t("common.cancel")} scheme={scheme} primary onPress={() => flow.clear(owner)} />
              <AuthButton title={t("mobileAuth.useReplacement")} scheme={scheme} onPress={useReplacement} />
            </>
          ) : target ? (
            <>
              {!expiredAccount && <AuthMessage scheme={scheme}>{t("mobileAuth.reauthServer", { server: target.profile.issuer })}</AuthMessage>}
              <AuthButton
                title={t("mobileAuth.reauth")}
                scheme={scheme}
                primary
                onPress={() => {
                  setAdding(false);
                  enter(expiredAccount ? { profile: target.profile, privateSession: true } : { profile: target.profile, expectedAccount: target.account });
                }}
              />
              {expiredAccount && <AuthButton title={t("mobileAuth.addAccount")} scheme={scheme} onPress={addAnother} />}
            </>
          ) : custom ? (
            <>
              <Text dynamicTypeRamp={typography.button.textStyle} style={[styles.fieldLabel, { color: themed(colors.labelPrimary, scheme) }]}>
                {t("mobileAuth.serverAddress")}
              </Text>
              <TextInput
                accessibilityLabel={t("mobileAuth.serverAddress")}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                textContentType="URL"
                returnKeyType="go"
                value={address}
                editable={!setupActive}
                onChangeText={(text) => {
                  setAddress(text);
                  setLocalError(undefined);
                  flow.clear(owner);
                }}
                onSubmitEditing={() => {
                  if (address.trim() && !setupActive) enter({ address });
                }}
                style={[
                  styles.field,
                  {
                    color: themed(colors.labelPrimary, scheme),
                    borderColor: themed(colors.separatorStrong, scheme),
                    backgroundColor: themed(colors.fillSecondary, scheme),
                  },
                ]}
              />
              {!setupActive && (
                <AuthButton title={t("mobileAuth.continue")} scheme={scheme} primary disabled={!address.trim()} onPress={() => enter({ address })} />
              )}
              <SetupEntry
                key={address}
                address={address}
                onFormActive={setSetupActive}
                signIn={(server) => {
                  setSetupActive(false);
                  enter({ address: server });
                }}
                signedIn={(identity) => {
                  knownAccounts.current = accounts;
                  setSetupAccount(identity);
                }}
              />
              <AuthButton title={t("common.back")} scheme={scheme} onPress={backToServers} />
            </>
          ) : (
            <>
              {reconnect.map((entry) => (
                <AuthButton
                  key={accountKey(entry.account)}
                  title={t("mobileAuth.reconnectAccount", { account: entry.account.userId, server: entry.profile.issuer })}
                  scheme={scheme}
                  onPress={() => {
                    setAdding(false);
                    setSelectedReconnect(entry);
                    flow.clear(owner);
                  }}
                />
              ))}
              <AuthButton title={t("mobileAuth.hosted")} scheme={scheme} primary onPress={() => enter({ address: HOSTED_ISSUER })} />
              <AuthButton
                title={t("mobileAuth.anotherServer")}
                scheme={scheme}
                onPress={() => {
                  setCustom(true);
                  setLocalError(undefined);
                  flow.clear(owner);
                }}
              />
            </>
          )}
          {expiredAccount && (
            <AuthButton
              title={expiredAccount.signOutTitle}
              scheme={scheme}
              disabled={busy || expiredAccount.signOutDisabled}
              onPress={expiredAccount.signOut}
            />
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function AuthMessage({ children, scheme, danger }: { children: string; scheme: Scheme; danger?: boolean }) {
  return (
    <Text
      dynamicTypeRamp={typography.stateMessage.textStyle}
      style={[styles.message, { color: themed(danger ? colors.danger : colors.labelSecondary, scheme) }]}
    >
      {children}
    </Text>
  );
}

export function AuthButton({
  title,
  scheme,
  onPress,
  primary,
  disabled,
  accessibilityLabel,
}: {
  title: string;
  scheme: Scheme;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: themed(primary && !disabled ? colors.tint : pressed ? colors.fillPressed : colors.fillSecondary, scheme),
          opacity: primary && pressed ? 0.8 : 1,
        },
      ]}
    >
      <Text
        dynamicTypeRamp={typography.button.textStyle}
        style={[styles.buttonText, { color: themed(disabled ? colors.labelTertiary : primary ? colors.onTint : colors.labelPrimary, scheme) }]}
      >
        {title}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  scroll: { flexGrow: 1, justifyContent: "center", alignItems: "center", paddingVertical: space[8] },
  form: { width: "100%", maxWidth: 420, gap: space[3] }, // components.md: EmptyState message width.
  title: { fontSize: typography.stateTitle.size, fontWeight: typography.stateTitle.weight },
  message: { flexShrink: 1, fontSize: typography.stateMessage.size },
  progress: { flexDirection: "row", alignItems: "center", gap: space[2] },
  button: { minHeight: hitTarget.min, justifyContent: "center", alignItems: "center", padding: space[3], borderRadius: radius.control },
  buttonText: { fontSize: typography.button.size, fontWeight: typography.button.weight, textAlign: "center" },
  fieldLabel: { fontSize: typography.button.size, fontWeight: typography.button.weight },
  field: {
    minHeight: hitTarget.min,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    padding: space[3],
    fontSize: typography.contentBody.size,
  },
});
