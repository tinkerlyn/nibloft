import { useEffect, useRef, useState, useSyncExternalStore, type ComponentRef, type ComponentType, type ReactNode } from "react";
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
import type { AuthorizationFlow, AuthState, CodeState, CredentialsState, SignInSource } from "./authorization";
import { SetupEntry } from "../setup/SetupEntry";
import { firstSignInTour } from "../setup/browser";
import { SignInLogo, signInLogoUrl } from "./SignInLogo";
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
  const passwordField = useRef<ComponentRef<typeof TextInput>>(null);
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
  // Uncontrolled fields: the app never writes text back into them, so AutoFill and password managers fill cleanly.
  const email = useRef("");
  const password = useRef("");
  const code = useRef("");
  const lastForm = useRef<CredentialsState | CodeState | undefined>(undefined);
  if (state.kind === "credentials" || state.kind === "code") lastForm.current = state;
  else if (state.kind !== "busy") lastForm.current = undefined;
  // While the password or code is checked, the form stays on screen (and keeps its text) with a busy button.
  const form = state.kind === "credentials" || state.kind === "code" ? state : state.kind === "busy" && state.phase === "signingIn" ? lastForm.current : undefined;
  const busy = state.kind === "busy" || state.kind === "otherWindow";
  const signedIn = state.kind === "signedIn" ? state.account : setupAccount;
  const signedInElsewhere = expiredAccount && signedIn && accountKey(signedIn) !== accountKey(expiredAccount.identity);
  const target = adding && !signedInElsewhere ? undefined : (reauthenticate ?? selectedReconnect);
  const account = signedInElsewhere ? undefined : signedIn;
  const stateError = state.kind === "error" ? state.code : state.kind === "credentials" || state.kind === "code" ? state.error : undefined;
  const error = localError ?? (stateError ? authErrorMessage(stateError) : undefined);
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
    const announcement = startupError ?? error ?? replacementNotice ?? notice;
    if (announcement) AccessibilityInfo.announceForAccessibility(announcement);
  }, [error, notice, replacementNotice, startupError]);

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

  function submitPassword() {
    Keyboard.dismiss();
    setLocalError(undefined);
    if (!email.current.trim() || !password.current) {
      setLocalError(authErrorMessage("invalid_request"));
      return;
    }
    void flow.submitPassword(owner, email.current, password.current)?.then((next: AuthState) => {
      // The password is only kept while the form shows it: never once the code step or the app takes over.
      if (next.kind !== "credentials") password.current = "";
    });
  }

  function submitCode() {
    Keyboard.dismiss();
    setLocalError(undefined);
    if (!code.current.trim()) return;
    void flow.submitCode(owner, code.current)?.then(() => {
      code.current = "";
    });
  }

  function otherOptions() {
    withAnchor((tag) => {
      password.current = "";
      void flow.useBrowser(owner, tag, accounts);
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
    password.current = "";
    code.current = "";
    flow.clear(owner);
  }

  const title = target || (expiredAccount && !adding) ? t("mobileAuth.reauth") : adding ? t("mobileAuth.addAccount") : t("mobileAuth.signIn");
  const heading = account
    ? t("mobileAuth.signedIn", { server: account.issuer })
    : form?.kind === "code"
      ? t("twoFactor.title")
      : title;
  const profile = !account ? form?.profile : undefined;
  const branding = profile?.descriptor?.branding;
  const logoUrl = profile && signInLogoUrl(profile.issuer, branding?.logoUrl);
  const welcome = !account && !form && !custom && !target && !expiredAccount && state.kind === "idle" && !(startup && !startup.ready);
  const fieldStyle = [
    styles.field,
    {
      color: themed(colors.labelPrimary, scheme),
      borderColor: themed(colors.separatorStrong, scheme),
      backgroundColor: themed(colors.background, scheme),
    },
  ];
  const signingIn = state.kind === "busy" && state.phase === "signingIn";

  return (
    // The web sign-in page: a white card on neutral-50 (neutral-900 on neutral-950 in dark), the sidebar's colours here.
    <SafeAreaView style={[styles.safeArea, { backgroundColor: themed(colors.sidebarBackground, scheme) }]}>
      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingHorizontal: width < layout.contentMin ? space[5] : space[12] }]}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        {onClose && (!custom || account) && !form && (
          <View style={styles.closeRow}>
            <AuthLink title={t("common.back")} scheme={scheme} disabled={busy} onPress={onClose} />
          </View>
        )}
        <View
          ref={anchor}
          collapsable={false}
          style={[styles.form, styles.card, { backgroundColor: themed(colors.background, scheme), borderColor: themed(colors.separator, scheme) }]}
        >
          <View style={styles.header}>
            <SignInLogo key={JSON.stringify([profile?.issuer, profile?.instanceId, logoUrl])} url={logoUrl} style={styles.logo} />
            <Text
              accessibilityRole="header"
              dynamicTypeRamp={typography.stateTitle.textStyle}
              style={[styles.title, { color: themed(colors.labelPrimary, scheme) }]}
            >
              {heading}
            </Text>
            {profile && (
              <Text dynamicTypeRamp={typography.stateMessage.textStyle} style={[styles.subtitle, { color: themed(colors.labelSecondary, scheme) }]}>
                {profile.issuer}
              </Text>
            )}
            {branding?.accentColor && (
              <View accessible={false} importantForAccessibility="no" style={[styles.accent, { backgroundColor: branding.accentColor }]} />
            )}
            {branding?.signInMessage && (
              <Text dynamicTypeRamp={typography.stateMessage.textStyle} style={[styles.subtitle, { color: themed(colors.labelSecondary, scheme) }]}>
                {branding.signInMessage}
              </Text>
            )}
            {welcome && (
              <Text dynamicTypeRamp={typography.stateMessage.textStyle} style={[styles.subtitle, { color: themed(colors.labelSecondary, scheme) }]}>
                {t("mobileAuth.welcome")}
              </Text>
            )}
          </View>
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
          ) : form?.kind === "credentials" ? (
            <>
              <Field label={t("auth.email")} scheme={scheme}>
                <TextInput
                  accessibilityLabel={t("auth.email")}
                  autoCapitalize="none"
                  autoComplete="username"
                  autoCorrect={false}
                  autoFocus
                  defaultValue={email.current}
                  editable={!signingIn}
                  keyboardType="email-address"
                  onChangeText={(text) => {
                    email.current = text;
                    if (localError) setLocalError(undefined);
                  }}
                  onSubmitEditing={() => passwordField.current?.focus()}
                  returnKeyType="next"
                  submitBehavior="submit"
                  textContentType="username"
                  style={fieldStyle}
                />
              </Field>
              <Field label={t("auth.password")} scheme={scheme}>
                <TextInput
                  ref={passwordField}
                  accessibilityLabel={t("auth.password")}
                  autoCapitalize="none"
                  autoComplete="current-password"
                  autoCorrect={false}
                  editable={!signingIn}
                  onChangeText={(text) => {
                    password.current = text;
                    if (localError) setLocalError(undefined);
                  }}
                  onSubmitEditing={submitPassword}
                  returnKeyType="go"
                  secureTextEntry
                  textContentType="password"
                  style={fieldStyle}
                />
              </Field>
              <AuthButton title={signingIn ? t("mobileAuth.signingIn") : t("login.submit")} scheme={scheme} primary busy={signingIn} disabled={signingIn} onPress={submitPassword} />
              {signingIn ? (
                <AuthLink title={t("common.cancel")} scheme={scheme} onPress={cancel} />
              ) : (
                <>
                  <AuthLink title={t("mobileAuth.otherOptions")} scheme={scheme} onPress={otherOptions} />
                  {!target && !expiredAccount && <AuthLink title={t("common.back")} scheme={scheme} onPress={backToServers} />}
                </>
              )}
            </>
          ) : form?.kind === "code" ? (
            <>
              <AuthMessage scheme={scheme}>{t("mobileAuth.codeHelp")}</AuthMessage>
              <Field label={t("twoFactor.code")} scheme={scheme}>
                <TextInput
                  accessibilityLabel={t("twoFactor.code")}
                  autoCapitalize="characters"
                  autoComplete="one-time-code"
                  autoCorrect={false}
                  autoFocus
                  editable={!signingIn}
                  maxLength={32}
                  onChangeText={(text) => {
                    code.current = text;
                    if (localError) setLocalError(undefined);
                  }}
                  onSubmitEditing={submitCode}
                  returnKeyType="go"
                  spellCheck={false}
                  textContentType="oneTimeCode"
                  style={fieldStyle}
                />
              </Field>
              <AuthButton title={signingIn ? t("mobileAuth.signingIn") : t("login.submit")} scheme={scheme} primary busy={signingIn} disabled={signingIn} onPress={submitCode} />
              {signingIn ? (
                <AuthLink title={t("common.cancel")} scheme={scheme} onPress={cancel} />
              ) : (
                <AuthLink title={t("twoFactor.loginOther")} scheme={scheme} onPress={() => flow.backToCredentials(owner)} />
              )}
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
                style={fieldStyle}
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
              <AuthLink title={t("common.back")} scheme={scheme} onPress={backToServers} />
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
              <AuthButton title={t("mobileAuth.hostedSignIn")} scheme={scheme} primary onPress={() => enter({ address: HOSTED_ISSUER })} />
              <AuthButton
                title={t("mobileAuth.customServer")}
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

function Field({ label, scheme, children }: { label: string; scheme: Scheme; children: ReactNode }) {
  return (
    <View style={styles.fieldGroup}>
      <Text
        accessible={false}
        dynamicTypeRamp={typography.stateMessage.textStyle}
        style={[styles.fieldLabel, { color: themed(colors.labelPrimary, scheme) }]}
      >
        {label}
      </Text>
      {children}
    </View>
  );
}

/** A plain text button, for the secondary ways out of a form. */
function AuthLink({ title, scheme, onPress, disabled }: { title: string; scheme: Scheme; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={space[1]}
      style={({ pressed }) => [styles.link, { opacity: pressed ? 0.6 : 1 }]}
    >
      <Text
        dynamicTypeRamp={typography.stateMessage.textStyle}
        style={[styles.linkText, { color: themed(disabled ? colors.labelTertiary : colors.tint, scheme) }]}
      >
        {title}
      </Text>
    </Pressable>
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
  busy,
  accessibilityLabel,
}: {
  title: string;
  scheme: Scheme;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
}) {
  const filled = primary && (!disabled || busy);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, busy }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: themed(filled ? colors.tint : pressed ? colors.fillPressed : colors.fillSecondary, scheme),
          opacity: (primary && pressed) || busy ? 0.8 : 1,
        },
      ]}
    >
      <View style={styles.buttonContent}>
        {busy && <ActivityIndicator accessible={false} color={themed(colors.onTint, scheme)} />}
        <Text
          dynamicTypeRamp={typography.button.textStyle}
          style={[styles.buttonText, { color: themed(filled ? colors.onTint : disabled ? colors.labelTertiary : colors.labelPrimary, scheme) }]}
        >
          {title}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  scroll: { flexGrow: 1, justifyContent: "center", alignItems: "center", paddingVertical: space[8] },
  form: { width: "100%", maxWidth: 420, gap: space[3] }, // components.md: EmptyState message width.
  // Web: apps/web/src/components/ui.tsx AuthCard (max-w-sm, rounded-xl, border, p-6, logo h-10 above a centred title).
  card: { borderRadius: radius.card, borderWidth: StyleSheet.hairlineWidth, padding: space[6] },
  closeRow: { width: "100%", maxWidth: 420, alignItems: "flex-start", marginBottom: space[2] },
  header: { alignItems: "center", gap: space[1], marginBottom: space[3] },
  logo: { width: 48, height: 48, borderRadius: radius.card, marginBottom: space[2] },
  accent: { width: space[8], height: space[1], borderRadius: radius.capsule, marginVertical: space[1] },
  title: { fontSize: typography.stateTitle.size, fontWeight: typography.stateTitle.weight, textAlign: "center" },
  subtitle: { fontSize: typography.stateMessage.size, textAlign: "center" },
  fieldGroup: { gap: space[1.5] },
  link: { minHeight: hitTarget.min, justifyContent: "center", alignItems: "center" },
  linkText: { fontSize: typography.stateMessage.size, fontWeight: "500", textAlign: "center" },
  buttonContent: { flexDirection: "row", alignItems: "center", gap: space[2] },
  message: { flexShrink: 1, fontSize: typography.stateMessage.size },
  progress: { flexDirection: "row", alignItems: "center", gap: space[2] },
  button: { minHeight: hitTarget.min, justifyContent: "center", alignItems: "center", padding: space[3], borderRadius: radius.capsule },
  buttonText: { fontSize: typography.button.size, fontWeight: typography.button.weight, textAlign: "center" },
  fieldLabel: { fontSize: typography.stateMessage.size, fontWeight: "500" },
  field: {
    minHeight: hitTarget.min,
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    padding: space[3],
    fontSize: typography.contentBody.size,
  },
});
