import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { setupInput } from "../reuse/account";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsText } from "../account/preferences/SettingsUI";
import { connectServer, connection, type AccountIdentity, type ServerProfile } from "../connection";
import type { DeviceSetupAttempt } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import { onConnectionPathChanged } from "../connection/runtime";
import { authErrorMessage } from "../auth/messages";
import { LOCALES, LOCALE_NAMES, type Locale } from "../reuse/i18n";
import { useAnnounce, useRetryWait } from "../spaces/useSpaceAdmin";
import { BrowserSetup } from "./BrowserSetup";
import { nativeSetup } from "./native";

type Mode =
  | { kind: "browser"; address: string }
  | { kind: "confirm"; address: string; replacement?: string }
  | { kind: "signIn"; address: string }
  | { kind: "native"; profile: ServerProfile; previous?: DeviceSetupAttempt };

export function SetupEntry({
  address,
  signIn,
  signedIn,
  onFormActive,
}: {
  address: string;
  signIn: (address: string) => void;
  signedIn: (identity: AccountIdentity) => void;
  onFormActive: (active: boolean) => void;
}) {
  const { t } = useAccountPresentation();
  const [mode, setMode] = useState<Mode>();
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState(true);
  const [error, setError] = useState<string>();
  const [retryAt, setRetryAt] = useState<number>();
  const [restartAddress, setRestartAddress] = useState<string>();
  const wait = useRetryWait(retryAt);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const listener = onConnectionPathChanged(setPath);
    return () => {
      request.current?.abort();
      listener.remove();
    };
  }, []);
  useAnnounce(error);

  function fail(error: unknown) {
    if (error instanceof ConnectionError) {
      if (error.code === "throttled") setRetryAt(Date.now() + (error.details.retryAfterMs ?? 60_000));
      const { serverCode } = error.details;
      const message =
        serverCode === "idempotency_key_reused"
          ? t("mobileSetup.retryPassword")
          : serverCode === "expired"
            ? t("mobileSetup.receiptExpired")
            : serverCode === "invalid_input"
              ? t("error.invalidInput")
              : error.code === "locked"
                ? t("mobileSetup.pending")
                : authErrorMessage(error.code);
      setError(message);
    } else {
      setError(t("mobileSetup.pending"));
    }
  }

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current || !path || wait) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    onFormActive(true);
    setError(undefined);
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) fail(error);
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  async function inspect(target: string, replacement?: string) {
    await perform(async (signal) => {
      setRestartAddress(undefined);
      try {
        const profile = await connectServer(target, { acceptReplacement: replacement, signal });
        const setup = await nativeSetup(profile);
        const previous = await setup.store.read();
        const kind = previous ? "native" : await connection.deviceSetupStatus(profile, signal);
        if (!signal.aborted) setMode(kind === "native" ? { kind, profile, previous } : { kind, address: profile.issuer });
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ConnectionError) {
          if (error.code === "redirect_confirmation" && error.details.target) {
            setMode({ kind: "confirm", address: error.details.target });
            return;
          }
          if (error.code === "server_identity_changed" && error.details.target && error.details.instanceId) {
            setMode({ kind: "confirm", address: error.details.target, replacement: error.details.instanceId });
            return;
          }
          if (error.code === "update_server" || error.code === "mobile_sign_in_unavailable") {
            setMode({ kind: "browser", address: target });
            return;
          }
        }
        throw error;
      }
    });
  }

  function cancel() {
    setMode(undefined);
    setError(undefined);
    setRestartAddress(undefined);
    onFormActive(false);
  }

  const disabled = busy || !path || wait > 0;
  return (
    <View>
      <SettingsGroup title={t("mobileSetup.setUpServer")}>
        {!mode && <SettingsButton label={t("mobileSetup.setUpServer")} disabled={disabled || !address.trim()} onPress={() => void inspect(address)} />}
        {mode?.kind === "browser" && <BrowserSetup address={mode.address} disabled={disabled} />}
        {mode?.kind === "confirm" && (
          <>
            <SettingsText>{t(mode.replacement ? "mobileAuth.confirmReplacement" : "mobileAuth.confirmRedirect", { server: mode.address })}</SettingsText>
            <SettingsButton label={t("mobileAuth.continue")} disabled={disabled} onPress={() => void inspect(mode.address, mode.replacement)} />
          </>
        )}
        {mode?.kind === "signIn" && (
          <>
            <SettingsText>{t("error.alreadySetup")}</SettingsText>
            <SettingsButton label={t("mobileAuth.signIn")} disabled={disabled} onPress={() => signIn(mode.address)} />
          </>
        )}
        {mode?.kind === "native" && (
          <FirstOwnerForm
            key={mode.previous?.key ?? mode.profile.instanceId}
            mode={mode}
            disabled={disabled}
            submit={async (input, clearPassword) => {
              await perform(async (signal) => {
                const setup = await nativeSetup(mode.profile);
                try {
                  const identity = await setup.submit(mode.profile, input, mode.previous?.key, signal);
                  if (!signal.aborted) signedIn(identity);
                } catch (error) {
                  if (signal.aborted) return;
                  const code = error instanceof ConnectionError ? error.details.serverCode : undefined;
                  if (code === "already_setup") {
                    setMode({ kind: "signIn", address: mode.profile.issuer });
                    return;
                  }
                  const previous = await setup.store.read();
                  if (previous) {
                    if (!signal.aborted) setMode({ ...mode, previous });
                  } else if (code === "expired" || mode.previous) {
                    // A spent retry window says nothing about whether setup committed.
                    if (!signal.aborted) {
                      setMode(undefined);
                      setRestartAddress(mode.profile.issuer);
                    }
                    const profile = await connectServer(mode.profile.issuer, { signal });
                    const kind = await connection.deviceSetupStatus(profile, signal);
                    if (!signal.aborted) {
                      setMode(kind === "native" ? { kind, profile } : { kind, address: profile.issuer });
                      setError(t("mobileSetup.receiptExpired"));
                    }
                    return;
                  } else {
                    if (!signal.aborted) setMode({ ...mode, previous: undefined });
                  }
                  throw error;
                } finally {
                  if (!signal.aborted) clearPassword();
                }
              });
            }}
          />
        )}
        {!path && <SettingsText kind="detail">{t("mobileAuth.offline")}</SettingsText>}
        {restartAddress && <SettingsButton label={t("mobileSetup.startOver")} disabled={disabled} onPress={() => void inspect(restartAddress)} />}
        {error && <SettingsText kind="detail">{error}</SettingsText>}
        {wait > 0 && <SettingsText kind="detail">{t("mobileSpaces.retrySeconds", { count: wait })}</SettingsText>}
        {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
        {(mode || error) && <SettingsButton label={t("common.cancel")} disabled={busy} onPress={cancel} />}
      </SettingsGroup>
    </View>
  );
}

function FirstOwnerForm({
  mode,
  disabled,
  submit,
}: {
  mode: Extract<Mode, { kind: "native" }>;
  disabled: boolean;
  submit: (input: { name: string; email: string; password: string; locale: Locale }, clearPassword: () => void) => Promise<void>;
}) {
  const { t, locale } = useAccountPresentation();
  const prior = mode.previous?.owner;
  const [name, setName] = useState(prior?.name ?? "");
  const [email, setEmail] = useState(prior?.email ?? "");
  const [password, setPassword] = useState("");
  const [language, setLanguage] = useState(prior?.locale ?? locale);
  const [showLanguage, setShowLanguage] = useState(false);
  const input = { name, email, password, locale: language };
  const enabled = !disabled && setupInput.safeParse(input).success;
  const editable = !disabled && !prior;
  const save = () => {
    if (enabled) void submit(input, () => setPassword(""));
  };
  return (
    <>
      <SettingsText kind="header">{t("setup.title")}</SettingsText>
      <SettingsText kind="detail">{t("setup.subtitle")}</SettingsText>
      <SettingsText kind="detail">{mode.profile.issuer}</SettingsText>
      <SettingsButton
        label={LOCALE_NAMES[language]}
        accessibilityLabel={t("account.language")}
        disabled={!editable}
        onPress={() => setShowLanguage((value) => !value)}
      />
      {showLanguage && (
        <Choices
          label={t("account.language")}
          value={language}
          disabled={!editable}
          choices={LOCALES.map((value) => ({ value, label: LOCALE_NAMES[value] }))}
          onChange={(value) => {
            setLanguage(value);
            setShowLanguage(false);
          }}
        />
      )}
      <SettingsInput label={t("auth.name")} value={name} onChangeText={setName} maxLength={100} editable={editable} autoComplete="name" />
      <SettingsInput
        label={t("auth.email")}
        value={email}
        onChangeText={setEmail}
        maxLength={254}
        editable={editable}
        keyboardType="email-address"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="email"
      />
      {prior && <SettingsText kind="detail">{t("mobileSetup.retryPassword")}</SettingsText>}
      <SettingsInput
        label={t("auth.newPassword")}
        value={password}
        onChangeText={setPassword}
        maxLength={256}
        editable={!disabled}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        textContentType="none"
        returnKeyType="go"
        onSubmitEditing={save}
      />
      {password.length > 0 && password.length < 8 && <SettingsText kind="detail">{t("auth.passwordTooShort")}</SettingsText>}
      <SettingsButton label={t(prior ? "mobileAuth.tryAgain" : "setup.submit")} disabled={!enabled} onPress={save} />
    </>
  );
}
