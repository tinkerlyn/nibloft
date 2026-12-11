import { getRandomValues } from "expo-crypto";
import { useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { AccessibilityInfo, Alert, KeyboardAvoidingView, Modal, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { nibloftCore } from "../../modules/nibloft-core";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsInput, SettingsText, styles as controlStyles } from "../account/preferences/SettingsUI";
import { connection } from "../connection";
import { colors, hitTarget, layout, lockBadge, optionChip, radius, space, typography } from "../design/tokens";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import type { PageRole } from "../reuse/sharing";
import type { SharingCache } from "./cache";
import { sharingClientForSession, type SharingClient } from "./client";
import {
  changesOwnShare,
  emailAddress,
  emailRoles,
  needsShareConfirmation,
  pageRoles,
  pendingInvitationForEmail,
  roleLabel,
  sharingModel,
  type ShareChange,
  type SharingPermission,
} from "./model";
import { SharingHost, SharingMenu, SharingTitleBar, type SharingMenuHandle } from "./native";
import { sharingOptions, type ShareAttempt, type SharingFailure } from "./operation";
import { useSharing } from "./useSharing";

type Props = {
  title: string;
  pageId: string;
  accountId: string;
  client: SharingClient;
  cache: SharingCache;
  permission: SharingPermission;
  sync: () => Promise<unknown>;
  close: () => void;
};

type MenuItem = { id: string; label: string; selected?: boolean; destructive?: boolean };
type Recipient = {
  key: string;
  name: string;
  detail: string;
  shortDetail?: string;
  badge?: "group" | "guest";
  role: PageRole;
  options?: MenuItem[];
  select?: (id: string) => void;
};

function Failure({
  failure,
  online,
  retry,
  email,
  waiting,
  discard,
}: {
  failure: SharingFailure;
  online: boolean;
  retry: () => void;
  email?: string;
  waiting?: ShareAttempt;
  discard?: () => void;
}) {
  const { t } = useAccountPresentation();
  const [clock, updateClock] = useState(0);
  const { currentRole, retryAfter } = failure;
  const change = waiting && (waiting.wireChange ?? waiting.change);
  const description =
    waiting &&
    change &&
    (change.kind === "person" || change.kind === "group"
      ? t("mobileSharing.waitingGrant", { name: waiting.recipientName, role: t(roleLabel[change.role]) })
      : change.kind === "invite"
        ? t("mobileSharing.waitingInvite", { email: change.email })
        : change.kind === "withdraw"
          ? t("mobileSharing.waitingWithdrawal", { email: waiting.recipientName })
          : t("mobileSharing.waitingRemoval", { name: waiting.recipientName }));
  const message = [
    description,
    (!description || failure.message !== "mobileSharing.writeUncertain") && t(failure.message, email === undefined ? undefined : { email }),
    currentRole === null ? t("mobileSharing.noDirectRole") : currentRole && t("mobileSharing.currentRole", { role: t(roleLabel[currentRole]) }),
  ]
    .filter(Boolean)
    .join(" ");
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  useEffect(() => {
    const wait = (retryAfter ?? 0) - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => updateClock((value) => value + 1), Math.min(wait, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [clock, retryAfter]);
  return (
    <View style={styles.section}>
      <SettingsText>{message}</SettingsText>
      {!!failure.retry && <SettingsButton label={t("mobileAuth.tryAgain")} disabled={!online || (failure.retryAfter ?? 0) > Date.now()} onPress={retry} />}
      {discard && <SettingsButton label={t("mobileSharing.discardWaiting")} accessibilityLabel={t("mobileSharing.discardWaiting")} onPress={discard} />}
    </View>
  );
}

function Menu({
  title,
  label,
  options,
  select,
  disabled,
  menuRef,
}: {
  title: string;
  label: string;
  options: MenuItem[];
  select: (id: string) => void;
  disabled: boolean;
  menuRef?: (value: SharingMenuHandle | null) => void;
}) {
  const { fontScale } = useWindowDimensions();
  // UIKit lays out the button contents. Keep enough room for the label and chevron.
  const width = Math.min(layout.sheet.formWidth - 2 * space[5], Math.max(hitTarget.min, (title.length * typography.button.size * 0.62 + space[8]) * fontScale));
  return (
    <SharingMenu
      ref={menuRef}
      style={{ width, maxWidth: "100%", height: Math.max(hitTarget.min, typography.button.lineHeight * fontScale + space[3]) }}
      configuration={JSON.stringify({ title, label, options, disabled })}
      onPick={({ nativeEvent }) => select(nativeEvent.id)}
    />
  );
}

function Badge({ type }: { type: "group" | "guest" }) {
  const { scheme, t } = useAccountPresentation();
  const palette = type === "group" ? { fill: optionChip.blue.fill, label: optionChip.blue.label } : { fill: lockBadge.background, label: lockBadge.label };
  return (
    <View style={[styles.badge, { backgroundColor: palette.fill[scheme] }]}>
      <Text
        dynamicTypeRamp={typography.badge.textStyle}
        maxFontSizeMultiplier={typography.badge.maxScale}
        style={{ color: palette.label[scheme], fontSize: typography.badge.size, fontWeight: typography.badge.weight }}
      >
        {t(type === "group" ? "group.badge" : "guest.badge")}
      </Text>
    </View>
  );
}

export function SharingSheet({ title, pageId, accountId, client, cache, permission, sync, close }: Props) {
  const { locale, dateOrder, scheme, t } = useAccountPresentation();
  const { account, profile } = useAccountPreferences();
  const identity = account?.identity;
  const { writeReceipts, expectedRoles, emailLookup } = profile?.profile.descriptor.operations.sharing ?? {};
  const options = useMemo(
    () =>
      sharingOptions(
        { writeReceipts, expectedRoles, emailLookup },
        identity && {
          randomBytes: (length) => getRandomValues(new Uint8Array(length)),
          pin: async (session, signal) => sharingClientForSession((await connection.pinAccount(identity)).request, session, signal),
        },
      ),
    [writeReceipts, expectedRoles, emailLookup, identity],
  );
  const { fontScale } = useWindowDimensions();
  const stackRole = fontScale > 1.5;
  const { online } = permission;
  const sharing = useSharing(client, cache, pageId, permission, sync, options);
  const [groupId, setGroupId] = useState<string>();
  const [groupRole, setGroupRole] = useState<PageRole>("viewer");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [emailTouched, setEmailTouched] = useState(false);
  const [emailRole, setEmailRole] = useState<PageRole>("viewer");
  const [copied, setCopied] = useState(false);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const offsets = useRef(new Map<string, number>());
  const menus = useRef(new Map<string, SharingMenuHandle>());
  const snapshot = sharing.snapshot;
  const model =
    snapshot &&
    sharingModel(
      snapshot.list,
      sharing.groupChoices.groups ?? [],
      {
        ...permission,
        role: sharing.manage ? permission.role : "viewer",
      },
      options.emailLookup,
    );
  const showActions = !!model?.writable && sharing.live;
  const disabled = !showActions || sharing.busy || !!sharing.waiting;
  const shareByEmail = options.emailLookup ? "mobileSharing.shareByEmail" : "guest.invite";
  const selectedGroup = model?.candidates.find(({ id }) => id === groupId);
  const invitation = emailAddress.safeParse(email);
  const invitationRoles = emailRoles(options.emailLookup);
  const invalidEmail = emailTouched && !invitation.success;
  const result = sharing.write.result;
  const date = (value: string | number) =>
    dateTimeFormat({ dateStyle: "medium", timeStyle: typeof value === "number" ? "short" : undefined }, intlLocale(locale, dateOrder)).format(new Date(value));

  useEffect(() => {
    const person = sharing.write.person;
    if (!person) return;
    const id = "person:" + person.userId;
    scroll.current?.scrollTo({ y: offsets.current.get(id) ?? 0, animated: false });
    // Let the row settle before moving accessibility and keyboard focus.
    const timer = requestAnimationFrame(() => {
      void menus.current
        .get(id)
        ?.focusMenu()
        .catch(() => undefined);
    });
    return () => cancelAnimationFrame(timer);
  }, [sharing.write.person]);

  useEffect(() => {
    if (!online) AccessibilityInfo.announceForAccessibility(t("mobileSharing.offline"));
  }, [online, t]);

  function dismiss() {
    if (!email.trim() || !model?.invite) return close();
    Alert.alert(t("mobileSharing.discard"), undefined, [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("mobileSharing.discardAction"), style: "destructive", onPress: close },
    ]);
  }

  function send(change: ShareChange, name: string) {
    if (disabled || !snapshot) return;
    const apply = () => {
      void sharing.send(change);
    };
    const groups = sharing.groupChoices.groups ?? [];
    if (!needsShareConfirmation(change, accountId, snapshot.list, groups)) return apply();
    const self = changesOwnShare(change, accountId, snapshot.list, groups);
    const action =
      change.kind === "person" || change.kind === "group"
        ? "mobileSharing.confirmChange"
        : change.kind === "withdraw"
          ? "guest.cancelInvitation"
          : "share.removeAccess";
    const message = self ? "mobileSharing.confirmSelf" : change.kind === "withdraw" ? "mobileSharing.withdrawNamed" : "mobileSharing.removeNamed";
    Alert.alert(t(action), t(message, { name }), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t(action), style: "destructive", onPress: apply },
    ]);
  }

  function sendInvitation() {
    setEmailTouched(true);
    if (disabled || !snapshot || !invitation.success) return;
    const address = invitation.data;
    const pending = pendingInvitationForEmail(snapshot.list, address);
    const apply = () => {
      setCopied(false);
      void sharing.send({ kind: "invite", email: address, role: emailRole, replaceInvitationId: pending?.id }).then((sent) => {
        if (sent) clearEmail();
      });
    };
    if (!pending) return apply();
    Alert.alert(t("mobileSharing.replaceInvite"), t("mobileSharing.replaceInviteDetail"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("guest.send"), style: "destructive", onPress: apply },
    ]);
  }

  function clearEmail() {
    setEmail("");
    setEmailTouched(false);
  }

  function retryWrite(failure: SharingFailure) {
    const change = sharing.write.attempt?.change;
    void sharing.retry(failure)?.then((sent) => {
      if (sent && change?.kind === "invite") clearEmail();
    });
  }

  const roleOptions = (roles: readonly PageRole[], selected: PageRole) =>
    roles.map((role) => ({ id: role, label: t(roleLabel[role]), selected: role === selected }));

  const rows: Recipient[] = [
    ...(model?.groups ?? []).map(({ grant, editable, roles }): Recipient => ({
      key: "group:" + grant.groupId,
      badge: "group",
      name: grant.name,
      detail: [
        t("group.memberCount", { count: grant.memberCount }),
        grant.inheritedFrom && t("share.inheritedFrom", { title: grant.inheritedFrom.title || t("common.untitled") }),
      ]
        .filter(Boolean)
        .join(" · "),
      role: grant.role,
      options: editable ? [...roleOptions(roles, grant.role), { id: "remove", label: t("share.removeAccess"), destructive: true }] : undefined,
      select: (id) => {
        if (id === "remove") send({ kind: "removeGroup", id: grant.groupId }, grant.name);
        else if (id !== grant.role && pageRoles.some((role) => role === id)) send({ kind: "group", id: grant.groupId, role: id as PageRole }, grant.name);
      },
    })),
    ...(model?.people ?? []).map(({ grant, editable, roles }): Recipient => ({
      key: "person:" + grant.userId,
      badge: grant.guest ? "guest" : undefined,
      name: grant.name,
      detail: [grant.email, grant.inheritedFrom && t("share.inheritedFrom", { title: grant.inheritedFrom.title || t("common.untitled") })]
        .filter(Boolean)
        .join(" · "),
      role: grant.role,
      options: editable ? [...roleOptions(roles, grant.role), { id: "remove", label: t("share.removeAccess"), destructive: true }] : undefined,
      select: (id) => {
        if (id === "remove") send({ kind: "removePerson", id: grant.userId }, grant.name);
        else if (id !== grant.role && roles.some((role) => role === id)) send({ kind: "person", id: grant.userId, role: id as PageRole }, grant.name);
      },
    })),
    ...(model?.pending ?? []).map((grant): Recipient => ({
      key: "pending:" + grant.id,
      badge: "guest",
      name: grant.email,
      detail: t("guest.pending", { date: date(grant.expiresAt) }),
      shortDetail: t("mobileSharing.pendingShort", { date: date(grant.expiresAt) }),
      role: grant.role,
      options: [{ id: "withdraw", label: t("guest.cancelInvitation"), destructive: true }],
      select: () => send({ kind: "withdraw", id: grant.id }, grant.email),
    })),
  ];

  return (
    <Modal animationType="slide" presentationStyle="formSheet" allowSwipeDismissal={!email.trim() && !sharing.busy} onRequestClose={dismiss}>
      <SharingHost formHeight={layout.sheet.formHeight} accessibilityViewIsModal onAccessibilityEscape={dismiss} onClose={dismiss} style={styles.sheet}>
        <SafeAreaView style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
          <SharingTitleBar title={t("share.title")} closeLabel={t("common.close")} onClose={dismiss} style={styles.titleBar} />
          <KeyboardAvoidingView behavior="padding" style={styles.sheet}>
            <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
              <SettingsText kind="header">{title}</SettingsText>
              {!online && (
                <View style={[styles.banner, { backgroundColor: colors.fillSecondary[scheme] }]}>
                  <SettingsText>{t("mobileSharing.offline")}</SettingsText>
                  <SettingsText kind="detail">
                    {snapshot ? t("mobileSharing.asOf", { date: date(snapshot.readAt) }) : t("mobileSharing.noSavedList")}
                  </SettingsText>
                </View>
              )}
              {online && sharing.readFailure && <Failure failure={sharing.readFailure} online={online} retry={() => sharing.retry(sharing.readFailure!)} />}
              {sharing.write.failure && (
                <Failure
                  failure={sharing.write.failure}
                  email={sharing.write.person?.email}
                  online={online && !sharing.busy}
                  retry={() => retryWrite(sharing.write.failure!)}
                  waiting={sharing.waiting}
                  discard={sharing.waiting && !sharing.busy && !sharing.waiting.sending ? () => void sharing.discard() : undefined}
                />
              )}
              {sharing.write.notice && <SettingsText>{t(sharing.write.notice)}</SettingsText>}
              {online && !model && !sharing.readFailure && !sharing.write.failure && (
                <View accessible accessibilityLabel={t("common.loading")} style={styles.section}>
                  {[0, 1, 2].map((row) => (
                    <View key={row} style={[styles.skeleton, { backgroundColor: colors.skeleton[scheme] }]} />
                  ))}
                </View>
              )}
              {showActions && model && (
                <View style={styles.section}>
                  {model.invite ? (
                    !inviteOpen ? (
                      <SettingsButton label={t(shareByEmail)} disabled={disabled} onPress={() => setInviteOpen(true)} />
                    ) : (
                      <>
                        <SettingsText kind="header">{t(shareByEmail)}</SettingsText>
                        {(!options.emailLookup || snapshot?.list.guestsAllowed) && <SettingsText kind="detail">{t("guest.inviteHelp")}</SettingsText>}
                        <View style={styles.field}>
                          <SettingsInput
                            label={t("auth.email")}
                            value={email}
                            onChangeText={setEmail}
                            onBlur={() => setEmailTouched(!!email)}
                            placeholder={t("guest.emailPlaceholder")}
                            keyboardType="email-address"
                            returnKeyType="send"
                            onSubmitEditing={sendInvitation}
                            autoCapitalize="none"
                            autoCorrect={false}
                            autoComplete="email"
                            editable={!disabled}
                            maxLength={254}
                          />
                        </View>
                        {invalidEmail && <SettingsText>{t("mobileSharing.invalidEmail")}</SettingsText>}
                        <View style={controlStyles.actions}>
                          <Menu
                            title={t(roleLabel[emailRole])}
                            label={t("share.access")}
                            options={roleOptions(invitationRoles, emailRole)}
                            disabled={disabled}
                            select={(id) => {
                              const role = invitationRoles.find((role) => role === id);
                              if (role) setEmailRole(role);
                            }}
                          />
                          <SettingsButton label={t(options.emailLookup ? "share.button" : "guest.send")} disabled={disabled} onPress={sendInvitation} />
                        </View>
                      </>
                    )
                  ) : (
                    <SettingsText kind="detail">{t("mobileSharing.guestsUnavailable")}</SettingsText>
                  )}
                  {result && !result.shared && (
                    <View style={styles.section}>
                      <SettingsText>{result.emailed ? t("guest.emailed", { email: result.invitation.email }) : t("guest.linkReady")}</SettingsText>
                      <Text
                        selectable
                        dynamicTypeRamp={typography.propertyValue.textStyle}
                        style={{ color: colors.labelSecondary[scheme], fontSize: typography.propertyValue.size }}
                      >
                        {result.url}
                      </Text>
                      <SettingsButton
                        label={t(copied ? "common.copied" : "common.copy")}
                        onPress={() => {
                          void nibloftCore.copyAccountSecret(result.url).then(
                            () => {
                              setCopied(true);
                              AccessibilityInfo.announceForAccessibility(t("common.copied"));
                            },
                            () => AccessibilityInfo.announceForAccessibility(t("mobileSecurity.copyFailed")),
                          );
                        }}
                      />
                    </View>
                  )}
                  {sharing.groupChoices.failure ? (
                    <Failure failure={sharing.groupChoices.failure} online={online} retry={sharing.reloadGroups} />
                  ) : model.candidates.length > 0 ? (
                    <View style={controlStyles.actions}>
                      <Menu
                        title={selectedGroup?.name ?? t("mobileSharing.addGroup")}
                        label={t("mobileSharing.addGroup")}
                        disabled={disabled}
                        options={model.candidates.map(({ id, name }) => ({ id, label: name, selected: id === groupId }))}
                        select={setGroupId}
                      />
                      {selectedGroup && (
                        <>
                          <Menu
                            title={t(roleLabel[groupRole])}
                            label={t("share.access")}
                            disabled={disabled}
                            options={roleOptions(pageRoles, groupRole)}
                            select={(id) => {
                              const role = pageRoles.find((choice) => choice === id);
                              if (role) setGroupRole(role);
                            }}
                          />
                          <SettingsButton
                            label={t("common.add")}
                            disabled={disabled}
                            onPress={() => {
                              void sharing.send({ kind: "group", id: selectedGroup.id, role: groupRole }).then((sent) => {
                                if (sent) {
                                  setGroupId(undefined);
                                  setGroupRole("viewer");
                                }
                              });
                            }}
                          />
                        </>
                      )}
                    </View>
                  ) : (
                    sharing.groupChoices.groups && <SettingsText kind="detail">{t("mobileSharing.noGroups")}</SettingsText>
                  )}
                </View>
              )}
              {rows.map((row) => {
                const role = t(roleLabel[row.role]);
                const badge = row.badge && t(row.badge === "group" ? "group.badge" : "guest.badge");
                const options = showActions && row.options;
                const pending = row.key.startsWith("pending:");
                return (
                  <View
                    key={row.key}
                    onLayout={({ nativeEvent }) => offsets.current.set(row.key, nativeEvent.layout.y)}
                    style={[styles.row, stackRole && styles.stackedRow, { borderColor: colors.separator[scheme] }]}
                  >
                    <View accessible accessibilityLabel={[row.name, badge, row.detail, role].filter(Boolean).join(", ")} style={styles.recipient}>
                      <View style={[styles.name, pending && styles.pending]}>
                        <SettingsText>{row.name}</SettingsText>
                        {row.badge && <Badge type={row.badge} />}
                        {pending && <SettingsText kind="detail">{row.shortDetail}</SettingsText>}
                      </View>
                      {!pending && <SettingsText kind="detail">{row.detail}</SettingsText>}
                    </View>
                    {options && row.select ? (
                      <Menu
                        title={role}
                        label={t(row.badge === "group" ? "share.groupAccessOf" : "share.accessOf", { name: row.name })}
                        options={options}
                        disabled={disabled}
                        select={row.select}
                        menuRef={(ref) => {
                          if (ref) menus.current.set(row.key, ref);
                          else menus.current.delete(row.key);
                        }}
                      />
                    ) : (
                      <View accessibilityElementsHidden>
                        <SettingsText kind="detail">{role}</SettingsText>
                      </View>
                    )}
                  </View>
                );
              })}
              {model && !rows.length && <SettingsText kind="detail">{t("share.nobody")}</SettingsText>}
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </SharingHost>
    </Modal>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  titleBar: { height: layout.toolbar.groupHeight },
  body: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, gap: space[3], padding: space[5] },
  banner: { gap: space[1], padding: space[3] },
  section: { gap: space[2], alignItems: "flex-start", maxWidth: "100%" },
  field: { width: "100%" },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[3], paddingVertical: space[2], borderTopWidth: StyleSheet.hairlineWidth },
  stackedRow: { flexDirection: "column", flexWrap: "nowrap", alignItems: "flex-start" },
  recipient: { flexGrow: 1, flexShrink: 1, gap: space[1], maxWidth: "100%" },
  name: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space[1.5] },
  pending: { gap: space[1.5] },
  badge: { borderRadius: radius.capsule, paddingVertical: space[1], paddingHorizontal: space[2] },
  skeleton: { height: hitTarget.min, width: "100%", borderRadius: radius.control },
});
