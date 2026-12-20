import { useState } from "react";
import { View } from "react-native";
import type { ApiToken } from "../reuse/security";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsInput, SettingsSwitch, SettingsText, styles } from "../account/preferences/SettingsUI";
import { SettingsCell, SettingsRow, SettingsSection } from "../design/SettingsList";
import { useSection, useSecurityAction } from "../security/controls";
import { ActionStatus, CopySecret, SecretText, SectionStatus, SecuritySheet, useDestructiveConfirmation, useSecurityDate } from "../security/SecurityUI";
import type { SecurityActions } from "../security/SecuritySections";
import { refreshAfterWrite } from "../security/online";
import { dismissSheet, revealSheet, sheetPresentation, type SheetState } from "../security/sheetState";
import { connectionsApi, type ConnectionsApi, type TokenSpace } from "./api";

const expiration = [30, 90, 365, null] as const;

/** API tokens and agent connections as two lists; a row opens its details, where it can be revoked. */
export function ConnectionSections({ api, access, catalog }: { api: ConnectionsApi; access: SecurityActions; catalog: boolean }) {
  const { t, scheme } = useAccountPresentation();
  const date = useSecurityDate();
  const confirm = useDestructiveConfirmation();
  const tokens = useSection(api.list, access.online);
  const spaces = useSection(api.spaces, access.online, catalog);
  const task = useSecurityAction();
  const [creating, setCreating] = useState<SheetState<string>>({ kind: "closed" });
  const [opened, setOpened] = useState<string>();
  const sheet = sheetPresentation(creating, access.online && catalog);
  const disabled = !access.online || !!task.busy || !!tokens.failed;
  const names = new Map(spaces.data?.map((space) => [space.id, space.name]));
  const lastUsed = (token: ApiToken) => (token.lastUsedAt ? t("tokens.lastUsed", { date: date(token.lastUsedAt) }) : t("tokens.neverUsed"));

  const row = (token: ApiToken) => (
    <SettingsRow
      key={token.id}
      scheme={scheme}
      label={token.name}
      detail={[t(token.readOnly ? "tokens.readOnly" : "tokens.readWrite"), lastUsed(token)].join(" · ")}
      accessibilityLabel={token.name}
      accessibilityHint={t("mobileSecurity.connectionDetails", { name: token.name })}
      onPress={() => setOpened(token.id)}
    />
  );

  // A revoked or vanished token closes its details.
  const shown = opened === undefined ? undefined : tokens.data?.find((token) => token.id === opened);
  if (shown) {
    const { id, name, prefix, workspaceIds, readOnly, app, expiresAt, createdAt, lastUsedAt } = shown;
    const expired = !!expiresAt && Date.parse(expiresAt) < Date.now();
    const label = t(app ? "mobileSecurity.disconnect" : "tokens.revoke");
    return (
      <>
        <SettingsSection scheme={scheme}>
          <SettingsRow
            scheme={scheme}
            tinted
            chevron={false}
            symbol="chevron.left"
            label={t("common.back")}
            accessibilityLabel={t("common.back")}
            onPress={() => setOpened(undefined)}
          />
        </SettingsSection>
        <SettingsSection scheme={scheme} header={name}>
          {!app && <SettingsRow scheme={scheme} label={t("mobileSecurity.tokenPrefix")} value={`${prefix}…`} />}
          <SettingsRow scheme={scheme} label={t("tokens.access")} value={t(readOnly ? "tokens.readOnly" : "tokens.readWrite")} />
          <SettingsRow
            scheme={scheme}
            label={t("tokens.spaces")}
            detail={workspaceIds.map((space) => names.get(space) ?? t("mobileSecurity.unknownSpace")).join(", ")}
          />
          <SettingsRow scheme={scheme} label={t("mobileSecurity.created")} value={date(createdAt)} />
          <SettingsRow scheme={scheme} label={t("mobileSecurity.lastUsedLabel")} value={lastUsedAt ? date(lastUsedAt) : t("tokens.neverUsed")} />
          {!app && (
            <SettingsRow scheme={scheme} label={t("tokens.expires")} value={!expiresAt ? t("tokens.never") : expired ? t("tokens.expired") : date(expiresAt)} />
          )}
        </SettingsSection>
        <SettingsSection scheme={scheme}>
          <SettingsRow
            scheme={scheme}
            destructive
            chevron={false}
            label={label}
            accessibilityLabel={t(app ? "mobileSecurity.revokeAgent" : "mobileSecurity.revokeToken", { name })}
            disabled={disabled}
            onPress={() =>
              confirm(
                t(app ? "mobileSecurity.revokeAgent" : "mobileSecurity.revokeToken", { name }),
                `${t(app ? "mobileSecurity.confirmAgent" : "tokens.confirmRevoke", { name })} ${t("mobileSecurity.cannotUndo")}`,
                () =>
                  void task.run(
                    (owner) => access.perform((request, signal) => connectionsApi(request).revoke(id, signal), owner),
                    () => {
                      setOpened(undefined);
                      tokens.refresh();
                    },
                  ),
                label,
              )
            }
          />
        </SettingsSection>
        <ActionStatus action={task} />
      </>
    );
  }

  const apiTokens = tokens.data?.filter((token) => !token.app);
  const agents = tokens.data?.filter((token) => token.app);
  const spaceNote = !access.online
    ? undefined
    : !catalog
      ? t("mobileSecurity.noSpaceCatalog")
      : spaces.data?.length === 0
        ? t("mobileSecurity.noTokenSpaces")
        : undefined;
  const status = (tokens.loading || tokens.failed) && (
    <SettingsCell>
      <SectionStatus online={access.online} {...tokens} />
    </SettingsCell>
  );
  return (
    <>
      <SettingsSection scheme={scheme} header={t("tokens.title")} footer={spaceNote}>
        {status}
        {apiTokens?.length === 0 && (
          <SettingsCell>
            <SettingsText kind="detail">{t("tokens.empty")}</SettingsText>
          </SettingsCell>
        )}
        {apiTokens?.map(row)}
        {access.online && catalog && (spaces.loading || spaces.failed) && (
          <SettingsCell>
            <SectionStatus online {...spaces} />
          </SettingsCell>
        )}
        <SettingsRow
          scheme={scheme}
          tinted
          chevron={false}
          label={t("tokens.new")}
          disabled={disabled || !catalog || !!spaces.failed || !spaces.data?.length}
          onPress={() => setCreating({ kind: "form" })}
        />
      </SettingsSection>
      <SettingsSection scheme={scheme} header={t("mobileSecurity.agentConnections")}>
        {status}
        {agents?.length === 0 && (
          <SettingsCell>
            <SettingsText kind="detail">{t("mobileSecurity.noAgents")}</SettingsText>
          </SettingsCell>
        )}
        {agents?.map(row)}
      </SettingsSection>
      <ActionStatus action={task} />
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
          {spaces.map(({ id, name }) => {
            const checked = workspaceIds.includes(id);
            return (
              <SettingsSwitch
                key={id}
                label={name}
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
