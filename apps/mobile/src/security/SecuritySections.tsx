import { useState } from "react";
import { AccessibilityInfo, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsInput, SettingsText, styles } from "../account/preferences/SettingsUI";
import { SettingsCell, SettingsRow, SettingsSection } from "../design/SettingsList";
import { securityApi, type EndedSessions, type SecurityApi } from "./api";
import type { AccountRequest } from "./request";
import { useSection, useSecurityAction } from "./controls";
import {
  ActionStatus,
  CopySecret,
  RowBadge,
  RowMenu,
  SecretText,
  SecurityGroup,
  SecuritySheet,
  SectionStatus,
  useDestructiveConfirmation,
  useSecurityDate,
} from "./SecurityUI";
import { refreshAfterWrite, sessionActionDisabled } from "./online";
import { dismissSheet, revealSheet, sheetPresentation, type SheetState } from "./sheetState";

export type SecurityActions = {
  online: boolean;
  canUseBrowser: boolean;
  /** The server lists and ends browser sessions for this iPad and can end every other session. */
  otherSessions: boolean;
  perform: <T>(action: (request: AccountRequest, signal: AbortSignal) => Promise<T>, owner: AbortSignal) => Promise<T>;
  countImports: () => Promise<number>;
  endCurrent: (id: string | undefined, owner: AbortSignal) => Promise<void>;
  browser: (path: "/account/security", owner: AbortSignal) => Promise<void>;
};

/** The Security pane, grouped like the web: how you sign in, then where you are signed in. */
export function SecuritySections({ api, access }: { api: SecurityApi; access: SecurityActions }) {
  const { t } = useAccountPresentation();
  return (
    <>
      <SecurityGroup title={t("mobileSecurity.signInGroup")}>
        <PasskeysSection api={api} access={access} />
        <CodesSection api={api} access={access} />
      </SecurityGroup>
      <SecurityGroup title={t("mobileSecurity.devicesGroup")}>
        <SessionsSection api={api} access={access} />
      </SecurityGroup>
    </>
  );
}

const END = "end";

/** Says how many other sessions End All Other Sessions ended, counting only the live browser sessions the list showed. */
export function endedMessage(t: ReturnType<typeof useAccountPresentation>["t"], ended: EndedSessions | null): string {
  if (!ended) return t("mobileSecurity.othersEnded");
  const count = ended.browserSessions + ended.deviceSessions;
  return count ? t("mobileSecurity.othersEndedCount", { count }) : t("mobileSecurity.noOthersEnded");
}

export function SessionsSection({ api, access }: { api: SecurityApi; access: SecurityActions }) {
  const { t, scheme } = useAccountPresentation();
  const date = useSecurityDate(true);
  const confirm = useDestructiveConfirmation();
  const devices = useSection(api.sessions, access.online);
  const browsers = useSection(api.browserSessions, access.online, access.otherSessions);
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
  const refreshAll = () => {
    devices.refresh();
    browsers.refresh();
  };
  // This iPad first, then the other iPads in the server's order.
  const ipads = [...(devices.data ?? [])].sort((a, b) => Number(b.current) - Number(a.current));
  const othersDisabled = !access.online || !!task.busy || !!devices.failed;
  return (
    <>
      <SettingsSection scheme={scheme} header={t("account.sessions.devices")}>
        {(devices.loading || devices.failed) && (
          <SettingsCell>
            <SectionStatus online={access.online} {...devices} />
          </SettingsCell>
        )}
        {devices.data?.length === 0 && (
          <SettingsCell>
            <SettingsText kind="detail">{t("account.sessions.noDevices")}</SettingsText>
          </SettingsCell>
        )}
        {ipads.map(({ id, deviceName, lastUsedAt, current }) => {
          const disabled = sessionActionDisabled(current, access.online, !!task.busy, !!devices.failed);
          return (
            <SettingsRow
              key={id}
              scheme={scheme}
              label={deviceName}
              detail={t("account.sessions.lastUsed", { date: date(lastUsedAt) })}
              accessory={
                <>
                  {current && <RowBadge label={t("mobileSecurity.thisIPad")} />}
                  <RowMenu
                    label={t("mobileSecurity.actionsFor", { name: deviceName })}
                    items={[
                      {
                        id: END,
                        title: current ? signOutLabel : t("mobileSecurity.endSession"),
                        symbol: current ? "rectangle.portrait.and.arrow.right" : "xmark.circle",
                        destructive: true,
                        disabled,
                      },
                    ]}
                    onPick={() => {
                      if (disabled) return;
                      if (current) {
                        signOut(id);
                        return;
                      }
                      confirm(
                        t("mobileSecurity.endSession"),
                        t("mobileSecurity.confirmSession", { name: deviceName }),
                        () => void task.run((owner) => access.perform((request, signal) => securityApi(request).endSession(id, signal), owner), refreshAll),
                      );
                    }}
                  />
                </>
              }
            />
          );
        })}
        {!devices.data?.some(({ current }) => current) && !access.online && (
          <SettingsRow scheme={scheme} label={signOutLabel} destructive chevron={false} disabled={task.busy} onPress={() => signOut()} />
        )}
      </SettingsSection>

      {access.otherSessions ? (
        <SettingsSection scheme={scheme} header={t("account.sessions.browsers")}>
          {(browsers.loading || browsers.failed) && (
            <SettingsCell>
              <SectionStatus online={access.online} {...browsers} />
            </SettingsCell>
          )}
          {browsers.data?.length === 0 && (
            <SettingsCell>
              <SettingsText kind="detail">{t("mobileSecurity.noBrowserSessions")}</SettingsText>
            </SettingsCell>
          )}
          {browsers.data?.map(({ id, createdAt }) => {
            const signedIn = date(createdAt);
            const disabled = !access.online || !!task.busy || !!browsers.failed;
            return (
              <SettingsRow
                key={id}
                scheme={scheme}
                label={t("account.sessions.browser")}
                detail={t("mobileSecurity.signedInOn", { date: signedIn })}
                accessory={
                  <RowMenu
                    label={t("mobileSecurity.browserActions", { date: signedIn })}
                    items={[{ id: END, title: t("mobileSecurity.endSession"), symbol: "xmark.circle", destructive: true, disabled }]}
                    onPick={() => {
                      if (disabled) return;
                      confirm(
                        t("mobileSecurity.endSession"),
                        t("mobileSecurity.confirmBrowserSession", { date: signedIn }),
                        () =>
                          void task.run(
                            (owner) => access.perform((request, signal) => securityApi(request).endBrowserSession(id, signal), owner),
                            browsers.refresh,
                          ),
                      );
                    }}
                  />
                }
              />
            );
          })}
        </SettingsSection>
      ) : (
        // A server without native browser sessions keeps them in its web security page.
        <SettingsSection scheme={scheme} header={t("account.sessions.browsers")} footer={t("mobileSecurity.browserSessions")}>
          {access.canUseBrowser && (
            <SettingsRow
              scheme={scheme}
              tinted
              label={t("mobileAccount.openSecurity")}
              disabled={!access.online || task.busy}
              onPress={() => void task.run((owner) => access.browser("/account/security", owner), refreshAll)}
            />
          )}
        </SettingsSection>
      )}

      {access.otherSessions && (
        <SettingsSection scheme={scheme} footer={t("mobileSecurity.endOthersHelp")}>
          <SettingsRow
            scheme={scheme}
            destructive
            chevron={false}
            label={t("mobileSecurity.endOthers")}
            disabled={othersDisabled}
            onPress={() =>
              confirm(
                t("mobileSecurity.endOthersQuestion"),
                t("mobileSecurity.confirmEndOthers"),
                () =>
                  void task.run(
                    (owner) => access.perform((request, signal) => securityApi(request).endOtherSessions(signal), owner),
                    (ended) => {
                      // Shown under the button as well as spoken, so it does not depend on VoiceOver.
                      const message = endedMessage(t, ended);
                      AccessibilityInfo.announceForAccessibility(message);
                      task.notify(message);
                      refreshAll();
                    },
                  ),
                t("mobileSecurity.endOthers"),
              )
            }
          />
        </SettingsSection>
      )}
      <ActionStatus action={task} />
    </>
  );
}

export function PasskeysSection({ api, access }: { api: SecurityApi; access: SecurityActions }) {
  const { t, scheme } = useAccountPresentation();
  const date = useSecurityDate();
  const confirm = useDestructiveConfirmation();
  const section = useSection(api.passkeys, access.online);
  const task = useSecurityAction();
  const [rename, setRename] = useState<{ id: string; name: string }>();
  const disabled = !access.online || !!task.busy || !!section.failed;
  const footer =
    section.data && !(section.data.available && access.canUseBrowser)
      ? t(section.data.available ? "mobileSecurity.noCallback" : "passkeys.unavailable")
      : undefined;
  return (
    <>
      <SettingsSection scheme={scheme} header={t("passkeys.title")} footer={footer}>
        {(section.loading || section.failed) && (
          <SettingsCell>
            <SectionStatus online={access.online} {...section} />
          </SettingsCell>
        )}
        {section.data?.passkeys.length === 0 && (
          <SettingsCell>
            <SettingsText kind="detail">{t("passkeys.empty")}</SettingsText>
          </SettingsCell>
        )}
        {section.data?.passkeys.map(({ id, name, createdAt, lastUsedAt, backedUp }) =>
          rename?.id === id && access.online ? (
            <SettingsCell key={id}>
              <SettingsInput
                label={t("passkeys.name")}
                value={rename.name}
                onChangeText={(name) => setRename({ id, name })}
                maxLength={100}
                editable={!task.busy}
                autoFocus
              />
              <View style={styles.actions}>
                <SettingsButton
                  label={t("common.save")}
                  disabled={disabled || !rename.name.trim()}
                  onPress={() =>
                    void task.run(
                      (owner) => access.perform((request, signal) => securityApi(request).renamePasskey(id, rename.name.trim(), signal), owner),
                      () => {
                        setRename(undefined);
                        section.refresh();
                      },
                    )
                  }
                />
                <SettingsButton label={t("common.cancel")} disabled={task.busy} onPress={() => setRename(undefined)} />
              </View>
            </SettingsCell>
          ) : (
            <SettingsRow
              key={id}
              scheme={scheme}
              label={name}
              detail={[
                t("passkeys.createdOn", { date: date(createdAt) }),
                lastUsedAt ? t("passkeys.lastUsed", { date: date(lastUsedAt) }) : t("passkeys.neverUsed"),
                backedUp ? t("passkeys.backedUp") : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
              accessory={
                <RowMenu
                  label={t("mobileSecurity.actionsFor", { name })}
                  items={[
                    { id: "rename", title: t("passkeys.rename"), symbol: "pencil", disabled },
                    { id: "remove", title: t("passkeys.delete"), symbol: "trash", destructive: true, disabled },
                  ]}
                  onPick={(action) => {
                    if (disabled) return;
                    if (action === "rename") {
                      setRename({ id, name });
                      return;
                    }
                    confirm(
                      t("mobileSecurity.removePasskey", { name }),
                      `${t("passkeys.deleteConfirm", { name })} ${t("mobileSecurity.cannotUndo")}`,
                      () =>
                        void task.run((owner) => access.perform((request, signal) => securityApi(request).removePasskey(id, signal), owner), section.refresh),
                      t("passkeys.delete"),
                    );
                  }}
                />
              }
            />
          ),
        )}
        {section.data?.available && access.canUseBrowser && (
          <SettingsRow
            scheme={scheme}
            tinted
            label={t("mobileSecurity.addPasskeyWeb")}
            disabled={disabled}
            onPress={() => void task.run((owner) => access.browser("/account/security", owner), section.refresh)}
          />
        )}
      </SettingsSection>
      <ActionStatus action={task} />
    </>
  );
}

type CodesValue = { kind: "key"; secret: string } | { kind: "codes"; recoveryCodes: string[] };

export function CodesSection({ api, access }: { api: SecurityApi; access: SecurityActions }) {
  const { t, scheme } = useAccountPresentation();
  const status = useSection(api.codes, access.online);
  const task = useSecurityAction();
  const confirm = useDestructiveConfirmation();
  const [setup, setSetup] = useState<SheetState<CodesValue>>({ kind: "closed" });
  const sheet = sheetPresentation(setup, access.online);
  const disabled = !access.online || !!task.busy || !!status.failed;
  const renew = () =>
    confirm(
      t("twoFactor.newRecovery"),
      t("twoFactor.newRecoveryHelp"),
      () =>
        void task.run(
          (owner) => refreshAfterWrite(() => access.perform((request, signal) => securityApi(request).renewCodes(signal), owner), status.refresh),
          (recoveryCodes) => {
            setSetup({ kind: "shown", value: { kind: "codes", recoveryCodes } });
            status.refresh();
          },
        ),
      t("twoFactor.newRecovery"),
    );
  return (
    <>
      <SettingsSection scheme={scheme} header={t("twoFactor.title")}>
        {(status.loading || status.failed) && (
          <SettingsCell>
            <SectionStatus online={access.online} {...status} />
          </SettingsCell>
        )}
        {status.data && <SettingsRow scheme={scheme} label={t(status.data.enabled ? "twoFactor.on" : "twoFactor.off")} />}
        {status.data &&
          (status.data.enabled ? (
            <SettingsRow
              scheme={scheme}
              destructive
              chevron={false}
              label={t("mobileSecurity.turnOffCodes")}
              disabled={disabled}
              onPress={() =>
                confirm(
                  t("mobileSecurity.turnOffCodes"),
                  t("twoFactor.disableHelp"),
                  () => void task.run((owner) => access.perform((request, signal) => securityApi(request).disableCodes(signal), owner), status.refresh),
                  t("twoFactor.disable"),
                )
              }
            />
          ) : (
            <SettingsRow scheme={scheme} tinted label={t("mobileSecurity.setupCodes")} disabled={disabled} onPress={() => setSetup({ kind: "form" })} />
          ))}
      </SettingsSection>
      {status.data?.enabled && (
        <SettingsSection scheme={scheme} header={t("twoFactor.recoveryTitle")} footer={t("twoFactor.newRecoveryHelp")}>
          <SettingsRow scheme={scheme} label={t("twoFactor.recoveryLeft", { count: status.data.recoveryCodesLeft })} />
          <SettingsRow scheme={scheme} tinted chevron={false} label={t("twoFactor.newRecovery")} disabled={disabled} onPress={renew} />
        </SettingsSection>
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
    </>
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
