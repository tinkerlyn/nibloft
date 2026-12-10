import { useState } from "react";
import { View } from "react-native";
import type { ApiToken } from "../reuse/security";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsSwitch, SettingsText, styles } from "../account/preferences/SettingsUI";
import { useSection, useSecurityAction } from "../security/controls";
import {
  ActionStatus,
  CopySecret,
  SecretText,
  SectionStatus,
  SecurityRow,
  SecuritySheet,
  useDestructiveConfirmation,
  useSecurityDate,
} from "../security/SecurityUI";
import type { SecurityActions } from "../security/SecuritySections";
import { refreshAfterWrite } from "../security/online";
import { dismissSheet, revealSheet, sheetPresentation, type SheetState } from "../security/sheetState";
import { connectionsApi, type ConnectionsApi, type TokenSpace } from "./api";

const expiration = [30, 90, 365, null] as const;

export function ConnectionSections({ api, access, catalog }: { api: ConnectionsApi; access: SecurityActions; catalog: boolean }) {
  const { t } = useAccountPresentation();
  const date = useSecurityDate();
  const confirm = useDestructiveConfirmation();
  const tokens = useSection(api.list, access.online);
  const spaces = useSection(api.spaces, access.online, catalog);
  const task = useSecurityAction();
  const [creating, setCreating] = useState<SheetState<string>>({ kind: "closed" });
  const sheet = sheetPresentation(creating, access.online && catalog);
  const disabled = !access.online || !!task.busy || tokens.failed;
  const nameOf = (space: TokenSpace) => (space.kind === "personal" ? t("workspace.personal") : space.name);
  const names = new Map(spaces.data?.map((space) => [space.id, nameOf(space)]));

  const row = (token: ApiToken) => {
    const { id, name, prefix, workspaceIds, readOnly, app, expiresAt, lastUsedAt } = token;
    const expired = !!expiresAt && Date.parse(expiresAt) < Date.now();
    const label = t(app ? "mobileSecurity.disconnect" : "tokens.revoke");
    return (
      <SecurityRow key={id}>
        <SettingsText>{name}</SettingsText>
        {!app && <SettingsText kind="detail">{prefix}…</SettingsText>}
        <SettingsText kind="detail">{t(readOnly ? "tokens.readOnly" : "tokens.readWrite")}</SettingsText>
        <SettingsText kind="detail">{workspaceIds.map((id) => names.get(id) ?? t("mobileSecurity.unknownSpace")).join(", ")}</SettingsText>
        <SettingsText kind="detail">{lastUsedAt ? t("tokens.lastUsed", { date: date(lastUsedAt) }) : t("tokens.neverUsed")}</SettingsText>
        {!app && expiresAt && <SettingsText kind="detail">{expired ? t("tokens.expired") : t("tokens.expiresOn", { date: date(expiresAt) })}</SettingsText>}
        <View style={styles.actions}>
          <SettingsButton
            label={label}
            accessibilityLabel={t(app ? "mobileSecurity.revokeAgent" : "mobileSecurity.revokeToken", { name })}
            destructive
            disabled={disabled}
            onPress={() =>
              confirm(
                label,
                `${t(app ? "mobileSecurity.confirmAgent" : "tokens.confirmRevoke", { name })} ${t("mobileSecurity.cannotUndo")}`,
                () => void task.run((owner) => access.perform((request, signal) => connectionsApi(request).revoke(id, signal), owner), tokens.refresh),
              )
            }
          />
        </View>
      </SecurityRow>
    );
  };

  const apiTokens = tokens.data?.filter((token) => !token.app);
  const agents = tokens.data?.filter((token) => token.app);
  return (
    <>
      <SettingsGroup title={t("tokens.title")}>
        <SectionStatus online={access.online} {...tokens} />
        {apiTokens?.length === 0 && <SettingsText kind="detail">{t("tokens.empty")}</SettingsText>}
        {apiTokens?.map(row)}
        {access.online && catalog && <SectionStatus online {...spaces} />}
        {access.online && !catalog && <SettingsText kind="detail">{t("mobileSecurity.noSpaceCatalog")}</SettingsText>}
        {access.online && spaces.data?.length === 0 && <SettingsText kind="detail">{t("mobileSecurity.noTokenSpaces")}</SettingsText>}
        <View style={styles.actions}>
          <SettingsButton
            label={t("tokens.new")}
            disabled={disabled || !catalog || spaces.failed || !spaces.data?.length}
            onPress={() => setCreating({ kind: "form" })}
          />
        </View>
        <ActionStatus action={task} />
      </SettingsGroup>
      <SettingsGroup title={t("mobileSecurity.agentConnections")}>
        <SectionStatus online={access.online} {...tokens} />
        {agents?.length === 0 && <SettingsText kind="detail">{t("mobileSecurity.noAgents")}</SettingsText>}
        {agents?.map(row)}
        <ActionStatus action={task} />
      </SettingsGroup>
      {sheet.mounted && (
        <TokenSheet
          access={access}
          spaces={spaces.data ?? []}
          token={creating.kind === "shown" ? creating.value : undefined}
          reveal={(value) => setCreating((state) => revealSheet(state, value))}
          editable={sheet.editable}
          swipe={sheet.swipe}
          close={() => setCreating((state) => dismissSheet(state, true))}
          dismiss={() => setCreating((state) => dismissSheet(state, false))}
          refresh={tokens.refresh}
        />
      )}
    </>
  );
}

function TokenSheet({
  access,
  spaces,
  token,
  reveal,
  editable,
  swipe,
  close,
  dismiss,
  refresh,
}: {
  access: SecurityActions;
  spaces: readonly TokenSpace[];
  token?: string;
  reveal: (value: string) => void;
  editable: boolean;
  swipe: boolean;
  close: () => void;
  dismiss: () => void;
  refresh: () => void;
}) {
  const { t } = useAccountPresentation();
  const action = useSecurityAction();
  const [name, setName] = useState("");
  const [workspaceIds, setWorkspaceIds] = useState<string[]>([]);
  const [readOnly, setReadOnly] = useState(true);
  const [expiresInDays, setExpiry] = useState<(typeof expiration)[number]>(90);
  const disabled = !editable || !!action.busy;

  return (
    <SecuritySheet title={t("tokens.new")} close={close} dismiss={dismiss} swipe={swipe}>
      {token ? (
        <>
          <SettingsText>{t("tokens.copyNow")}</SettingsText>
          <SecretText testID="security-new-api-token">{token}</SecretText>
          <CopySecret value={token} label="mobileSecurity.copyToken" />
        </>
      ) : (
        <>
          {!editable && <SettingsText kind="detail">{t("mobileSecurity.offline")}</SettingsText>}
          <SettingsInput label={t("tokens.name")} value={name} onChangeText={setName} maxLength={100} editable={!disabled} />
          <SettingsText kind="header">{t("tokens.spaces")}</SettingsText>
          {spaces.map(({ id, kind, name }) => {
            const checked = workspaceIds.includes(id);
            return (
              <SettingsSwitch
                key={id}
                label={kind === "personal" ? t("workspace.personal") : name}
                value={checked}
                disabled={disabled || (!checked && workspaceIds.length >= 100)}
                onChange={(on) => setWorkspaceIds((current) => (on ? [...current, id] : current.filter((value) => value !== id)))}
              />
            );
          })}
          <Choices
            label={t("tokens.access")}
            value={readOnly}
            choices={[
              { value: true, label: t("tokens.readOnly") },
              { value: false, label: t("tokens.readWrite") },
            ]}
            onChange={setReadOnly}
            disabled={disabled}
          />
          <Choices
            label={t("tokens.expires")}
            value={expiresInDays}
            choices={expiration.map((value) => ({ value, label: value === null ? t("tokens.never") : t("tokens.days", { count: value }) }))}
            onChange={setExpiry}
            disabled={disabled}
          />
          <View style={styles.actions}>
            <SettingsButton
              label={t("tokens.create")}
              disabled={disabled || !name.trim() || !workspaceIds.length}
              onPress={() =>
                void action.run(
                  (owner) =>
                    refreshAfterWrite(
                      () => access.perform((request, signal) => connectionsApi(request).create({ name, workspaceIds, readOnly, expiresInDays }, signal), owner),
                      refresh,
                    ),
                  (value) => {
                    reveal(value);
                    refresh();
                  },
                )
              }
            />
          </View>
          <ActionStatus action={action} />
        </>
      )}
    </SecuritySheet>
  );
}
