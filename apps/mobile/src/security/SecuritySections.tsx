import { useState } from "react";
import { View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsInput, SettingsText, styles } from "../account/preferences/SettingsUI";
import { securityApi, type SecurityApi } from "./api";
import type { AccountRequest } from "./request";
import { useSection, useSecurityAction } from "./controls";
import { ActionStatus, CopySecret, SecretText, SecurityRow, SecuritySheet, SectionStatus, useDestructiveConfirmation, useSecurityDate } from "./SecurityUI";
import { refreshAfterWrite, sessionActionDisabled } from "./online";
import { dismissSheet, revealSheet, sheetPresentation, type SheetState } from "./sheetState";

export type SecurityActions = {
  online: boolean;
  canUseBrowser: boolean;
  perform: <T>(action: (request: AccountRequest, signal: AbortSignal) => Promise<T>, owner: AbortSignal) => Promise<T>;
  countImports: () => Promise<number>;
  endCurrent: (id: string | undefined, owner: AbortSignal) => Promise<void>;
  browser: (path: "/account/security", owner: AbortSignal) => Promise<void>;
};

export function SessionsSection({ api, access }: { api: SecurityApi; access: SecurityActions }) {
  const { t } = useAccountPresentation();
  const date = useSecurityDate(true);
  const confirm = useDestructiveConfirmation();
  const sections = useSection(api.sessions, access.online);
  const task = useSecurityAction();
  const signOutLabel = t("mobileSecurity.signOutHere");
  const signOut = (id?: string) =>
    void access
      .countImports()
      .then((count) =>
        confirm(
          t("mobileSecurity.signOutQuestion"),
          [t("mobileSecurity.confirmCurrent"), count ? t("mobileImport.discardOnAccountEnd", { count }) : undefined].filter(Boolean).join("\n\n"),
          () => void task.run((owner) => access.endCurrent(id, owner)),
          signOutLabel,
        ),
      )
      .catch(
        (error: unknown) =>
          void task.run(async () => {
            throw error;
          }),
      );
  return (
    <SettingsGroup title={t("account.sessions.title")}>
      <SectionStatus online={access.online} {...sections} />
      <SettingsText kind="detail">{t("mobileSecurity.browserSessions")}</SettingsText>
      {access.canUseBrowser && (
        <View style={styles.actions}>
          <SettingsButton
            label={t("mobileAccount.openSecurity")}
            disabled={!access.online || task.busy}
            onPress={() => void task.run((owner) => access.browser("/account/security", owner), sections.refresh)}
          />
        </View>
      )}
      {sections.data?.length === 0 && <SettingsText kind="detail">{t("account.sessions.noDevices")}</SettingsText>}
      {sections.data?.map(({ id, deviceName, lastUsedAt, current }) => {
        const name = current ? t("mobileSecurity.thisDevice", { name: deviceName }) : deviceName;
        return (
          <SecurityRow key={id}>
            <SettingsText>{name}</SettingsText>
            <SettingsText kind="detail">{t("account.sessions.lastUsed", { date: date(lastUsedAt) })}</SettingsText>
            <View style={styles.actions}>
              <SettingsButton
                label={current ? signOutLabel : t("mobileSecurity.endSession")}
                accessibilityLabel={current ? signOutLabel : t("mobileSecurity.endNamedSession", { name: deviceName })}
                destructive
                disabled={sessionActionDisabled(current, access.online, !!task.busy, !!sections.failed)}
                onPress={() => {
                  if (current) {
                    signOut(id);
                    return;
                  }
                  confirm(
                    t("mobileSecurity.endSession"),
                    t("mobileSecurity.confirmSession", { name: deviceName }),
                    () => void task.run((owner) => access.perform((request, signal) => securityApi(request).endSession(id, signal), owner), sections.refresh),
                  );
                }}
              />
            </View>
          </SecurityRow>
        );
      })}
      {!sections.data?.some(({ current }) => current) && !access.online && (
        <View style={styles.actions}>
          <SettingsButton label={signOutLabel} destructive disabled={task.busy} onPress={() => signOut()} />
        </View>
      )}
      <ActionStatus action={task} />
    </SettingsGroup>
  );
}

export function PasskeysSection({ api, access }: { api: SecurityApi; access: SecurityActions }) {
  const { t } = useAccountPresentation();
  const date = useSecurityDate();
  const confirm = useDestructiveConfirmation();
  const section = useSection(api.passkeys, access.online);
  const task = useSecurityAction();
  const [rename, setRename] = useState<{ id: string; name: string }>();
  const disabled = !access.online || !!task.busy || section.failed;
  return (
    <SettingsGroup title={t("passkeys.title")}>
      <SectionStatus online={access.online} {...section} />
      {section.data?.passkeys.length === 0 && <SettingsText kind="detail">{t("passkeys.empty")}</SettingsText>}
      {section.data?.passkeys.map(({ id, name, createdAt, lastUsedAt, backedUp }) => (
        <SecurityRow key={id}>
          <SettingsText>{name}</SettingsText>
          {backedUp && <SettingsText kind="detail">{t("passkeys.backedUp")}</SettingsText>}
          <SettingsText kind="detail">{t("passkeys.createdOn", { date: date(createdAt) })}</SettingsText>
          <SettingsText kind="detail">{lastUsedAt ? t("passkeys.lastUsed", { date: date(lastUsedAt) }) : t("passkeys.neverUsed")}</SettingsText>
          {rename?.id === id && access.online ? (
            <>
              <SettingsInput
                label={t("passkeys.name")}
                value={rename.name}
                onChangeText={(name) => setRename({ id, name })}
                maxLength={100}
                editable={!task.busy}
              />
              <View style={styles.actions}>
                <SettingsButton
                  label={t("common.save")}
                  disabled={disabled || !rename.name.trim()}
                  onPress={() => {
                    void task.run(
                      (owner) => access.perform((request, signal) => securityApi(request).renamePasskey(id, rename.name.trim(), signal), owner),
                      () => {
                        setRename(undefined);
                        section.refresh();
                      },
                    );
                  }}
                />
                <SettingsButton label={t("common.cancel")} disabled={task.busy} onPress={() => setRename(undefined)} />
              </View>
            </>
          ) : (
            <View style={styles.actions}>
              <SettingsButton
                label={t("passkeys.rename")}
                accessibilityLabel={t("mobileSecurity.renamePasskey", { name })}
                disabled={disabled}
                onPress={() => setRename({ id, name })}
              />
              <SettingsButton
                label={t("passkeys.delete")}
                accessibilityLabel={t("mobileSecurity.removePasskey", { name })}
                destructive
                disabled={disabled}
                onPress={() =>
                  confirm(
                    t("passkeys.delete"),
                    `${t("passkeys.deleteConfirm", { name })} ${t("mobileSecurity.cannotUndo")}`,
                    () => void task.run((owner) => access.perform((request, signal) => securityApi(request).removePasskey(id, signal), owner), section.refresh),
                  )
                }
              />
            </View>
          )}
        </SecurityRow>
      ))}
      {section.data &&
        (section.data.available && access.canUseBrowser ? (
          <View style={styles.actions}>
            <SettingsButton
              label={t("mobileSecurity.addPasskeyWeb")}
              disabled={disabled}
              onPress={() => void task.run((owner) => access.browser("/account/security", owner), section.refresh)}
            />
          </View>
        ) : (
          <SettingsText kind="detail">{t(section.data.available ? "mobileSecurity.noCallback" : "passkeys.unavailable")}</SettingsText>
        ))}
      <ActionStatus action={task} />
    </SettingsGroup>
  );
}

type CodesValue = { kind: "key"; secret: string } | { kind: "codes"; recoveryCodes: string[] };

export function CodesSection({ api, access }: { api: SecurityApi; access: SecurityActions }) {
  const { t } = useAccountPresentation();
  const status = useSection(api.codes, access.online);
  const task = useSecurityAction();
  const confirm = useDestructiveConfirmation();
  const [setup, setSetup] = useState<SheetState<CodesValue>>({ kind: "closed" });
  const sheet = sheetPresentation(setup, access.online);
  const disabled = !access.online || !!task.busy || status.failed;
  return (
    <SettingsGroup title={t("twoFactor.title")}>
      <SectionStatus online={access.online} {...status} />
      {status.data && (
        <>
          <SettingsText>{t(status.data.enabled ? "twoFactor.on" : "twoFactor.off")}</SettingsText>
          {status.data.enabled && <SettingsText kind="detail">{t("twoFactor.recoveryLeft", { count: status.data.recoveryCodesLeft })}</SettingsText>}
          <View style={styles.actions}>
            {status.data.enabled ? (
              <>
                <SettingsButton
                  label={t("twoFactor.newRecovery")}
                  disabled={disabled}
                  onPress={() =>
                    confirm(
                      t("twoFactor.newRecovery"),
                      t("twoFactor.newRecoveryHelp"),
                      () =>
                        void task.run(
                          (owner) =>
                            refreshAfterWrite(() => access.perform((request, signal) => securityApi(request).renewCodes(signal), owner), status.refresh),
                          (recoveryCodes) => {
                            setSetup({ kind: "shown", value: { kind: "codes", recoveryCodes } });
                            status.refresh();
                          },
                        ),
                    )
                  }
                />
                <SettingsButton
                  label={t("twoFactor.disable")}
                  accessibilityLabel={t("mobileSecurity.turnOffCodes")}
                  destructive
                  disabled={disabled}
                  onPress={() =>
                    confirm(
                      t("mobileSecurity.turnOffCodes"),
                      t("twoFactor.disableHelp"),
                      () => void task.run((owner) => access.perform((request, signal) => securityApi(request).disableCodes(signal), owner), status.refresh),
                    )
                  }
                />
              </>
            ) : (
              <SettingsButton
                label={t("twoFactor.enable")}
                accessibilityLabel={t("mobileSecurity.setupCodes")}
                disabled={disabled}
                onPress={() => setSetup({ kind: "form" })}
              />
            )}
          </View>
        </>
      )}
      <ActionStatus action={task} />
      {sheet.mounted && (
        <CodesSheet
          access={access}
          value={setup.kind === "shown" ? setup.value : undefined}
          reveal={(value) => setSetup((state) => revealSheet(state, value))}
          refresh={status.refresh}
          editable={sheet.editable}
          swipe={sheet.swipe}
          close={() => setSetup((state) => dismissSheet(state, true))}
          dismiss={() => setSetup((state) => dismissSheet(state, false))}
        />
      )}
    </SettingsGroup>
  );
}

function CodesSheet({
  access,
  value,
  reveal,
  refresh,
  editable,
  swipe,
  close,
  dismiss,
}: {
  access: SecurityActions;
  value?: CodesValue;
  reveal: (value: CodesValue) => void;
  refresh: () => void;
  editable: boolean;
  swipe: boolean;
  close: () => void;
  dismiss: () => void;
}) {
  const { t } = useAccountPresentation();
  const operation = useSecurityAction();
  const [code, setCode] = useState("");
  const busy = operation.busy || !editable;
  if (value?.kind === "codes") {
    const codes = value.recoveryCodes.join("\n");
    return (
      <SecuritySheet title={t("twoFactor.recoveryTitle")} close={close} dismiss={dismiss} swipe={swipe} done="twoFactor.done">
        <SettingsText>{t("twoFactor.recoveryHelp")}</SettingsText>
        <SecretText testID="security-recovery-codes">{codes}</SecretText>
        <CopySecret value={codes} label="mobileSecurity.copyCodes" />
      </SecuritySheet>
    );
  }
  return (
    <SecuritySheet title={t("twoFactor.title")} close={close} dismiss={dismiss} swipe={swipe}>
      {!editable && <SettingsText kind="detail">{t("mobileSecurity.offline")}</SettingsText>}
      {!value ? (
        <View style={styles.actions}>
          <SettingsButton
            label={t("twoFactor.enable")}
            accessibilityLabel={t("mobileSecurity.setupCodes")}
            disabled={busy}
            onPress={() =>
              void operation.run(
                (owner) => access.perform((request, signal) => securityApi(request).setupCodes(signal), owner),
                (secret) => reveal({ kind: "key", secret }),
              )
            }
          />
        </View>
      ) : (
        <>
          <SettingsText>{t("mobileSecurity.manualTotp")}</SettingsText>
          <SettingsText>{t("mobileSecurity.onlyOnce")}</SettingsText>
          <SecretText testID="security-two-step-key">{value.secret}</SecretText>
          <CopySecret value={value.secret} label="mobileSecurity.copyKey" />
          <SettingsInput
            label={t("twoFactor.code")}
            value={code}
            onChangeText={setCode}
            textContentType="oneTimeCode"
            keyboardType="number-pad"
            maxLength={6}
            editable={!busy}
          />
          <View style={styles.actions}>
            <SettingsButton
              label={t("twoFactor.confirm")}
              disabled={busy || !/^\d{6}$/.test(code)}
              onPress={() =>
                void operation.run(
                  (owner) => refreshAfterWrite(() => access.perform((request, signal) => securityApi(request).enableCodes(code, signal), owner), refresh),
                  (recoveryCodes) => {
                    setCode("");
                    reveal({ kind: "codes", recoveryCodes });
                    refresh();
                  },
                )
              }
            />
          </View>
        </>
      )}
      <ActionStatus action={operation} />
    </SecuritySheet>
  );
}
