import { useCallback, useMemo, useState } from "react";
import { Share, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsText, styles } from "../../account/preferences/SettingsUI";
import { SecurityRow, useSecurityDate } from "../../security/SecurityUI";
import { expoReplicaFiles } from "../../storage/expo";
import { AdminFeedback, AdminReadStatus, adminError } from "../AdminUI";
import { useAdminBusy, useAdminResource } from "../resource";
import { isAdminRefusal } from "../session";
import type { AdminSectionProps } from "../sections";
import { auditApi, auditCsv, emptyFilters, validDates, type AuditFilters, type AuditPage } from "./api";
import { actionKey, auditActions, eventAction, eventRole } from "./presentation";
import { shareAuditFile } from "./share";

type AuditView = AuditPage & { filters: AuditFilters };
type Picker = "actor" | "action";

export function AuditLog({ session, online }: AdminSectionProps) {
  const { t } = useAccountPresentation();
  const date = useSecurityDate(true);
  const remote = useMemo(() => auditApi(session.request), [session]);
  const actors = useAdminResource(session, online, "audit-actors", remote.actors);
  const eventsResource = session.resource<AuditView>("audit-events");
  const read = useCallback(
    async (signal: AbortSignal) => {
      const filters = eventsResource.snapshot?.value.filters ?? emptyFilters;
      return { ...(await remote.read(filters, signal)), filters };
    },
    [eventsResource, remote],
  );
  const log = useAdminResource(session, online, "audit-events", read);
  const [draft, setDraft] = useState(log.snapshot?.value.filters ?? emptyFilters);
  const [picker, setPicker] = useState<Picker>();
  const [exportError, setExportError] = useState<unknown>();
  const busy = useAdminBusy(session);
  const applied = log.snapshot?.value;
  const disabled = !online || log.loading || busy;
  const valid = validDates(draft);
  const actor = actors.snapshot?.value.find(({ id }) => id === draft.actorId);
  const actorName = actor?.name || actor?.email || (draft.actorId ? t("audit.noActor") : t("audit.everyone"));

  function apply(filters: AuditFilters) {
    if (disabled || !validDates(filters)) return;
    setExportError(undefined);
    setPicker(undefined);
    void log.load(async (signal) => ({ ...(await remote.read(filters, signal)), filters }));
  }

  function more() {
    if (disabled || !applied?.next) return;
    void log.load(async (signal) => {
      const page = await remote.read(applied.filters, signal, applied.next!);
      return { ...page, events: [...applied.events, ...page.events], filters: applied.filters };
    });
  }

  function exportFile() {
    if (disabled || !applied || !session.isOnline() || session.isBusy()) return;
    setExportError(undefined);
    void session.exclusive(async () => {
      try {
        const bytes = await auditCsv(session, applied.filters);
        session.assertOnline();
        await shareAuditFile(bytes, expoReplicaFiles, (url) => Share.share({ url }), session.signal);
      } catch (error) {
        if (isAdminRefusal(error)) session.accessDenied();
        if (!session.signal.aborted) setExportError(error);
      }
    });
  }

  return (
    <>
      <AdminReadStatus {...log} online={online} refresh={() => void log.load()} />
      <SettingsGroup title={t("mobileAdmin.filters")}>
        <View style={styles.actions}>
          <SettingsButton
            label={t("mobileAdmin.byActor", { name: actorName })}
            disabled={disabled || actors.loading}
            onPress={() => setPicker(picker === "actor" ? undefined : "actor")}
          />
          <SettingsButton
            label={t("mobileAdmin.byAction", { action: draft.action ? t(actionKey(draft.action)) : t("audit.allActions") })}
            disabled={disabled}
            onPress={() => setPicker(picker === "action" ? undefined : "action")}
          />
        </View>
        {picker === "actor" && (
          <>
            {actors.error !== undefined && <AdminReadStatus {...actors} online={online} refresh={() => void actors.load()} />}
            <Choices
              label={t("mobileAdmin.actor")}
              choices={[
                { value: "", label: t("audit.everyone") },
                ...(actors.snapshot?.value ?? []).map(({ id, name, email }) => ({
                  value: id,
                  label: [name, email].filter(Boolean).join(" · ") || t("audit.noActor"),
                })),
              ]}
              value={draft.actorId}
              disabled={disabled}
              onChange={(actorId) => {
                setDraft({ ...draft, actorId });
                setPicker(undefined);
              }}
            />
          </>
        )}
        {picker === "action" && (
          <>
            <SettingsButton
              label={t("audit.allActions")}
              disabled={disabled}
              onPress={() => {
                setDraft({ ...draft, action: "" });
                setPicker(undefined);
              }}
            />
            {Object.entries(auditActions).map(([category, actions]) => (
              <Choices
                key={category}
                label={t(`audit.category.${category as keyof typeof auditActions}`)}
                choices={actions.map((value) => ({ value, label: t(actionKey(value)) }))}
                value={draft.action}
                disabled={disabled}
                onChange={(action) => {
                  setDraft({ ...draft, action });
                  setPicker(undefined);
                }}
              />
            ))}
          </>
        )}
        <SettingsInput
          label={t("audit.from")}
          placeholder={t("mobileAdmin.dateFormat")}
          value={draft.from}
          onChangeText={(from) => setDraft({ ...draft, from })}
          editable={!disabled}
          maxLength={10}
        />
        <SettingsInput
          label={t("audit.to")}
          placeholder={t("mobileAdmin.dateFormat")}
          value={draft.to}
          onChangeText={(to) => setDraft({ ...draft, to })}
          editable={!disabled}
          maxLength={10}
        />
        {!valid && <SettingsText kind="detail">{t("mobileAdmin.invalidDate")}</SettingsText>}
        <View style={styles.actions}>
          <SettingsButton label={t("mobileAdmin.applyFilters")} disabled={disabled || !valid} onPress={() => apply(draft)} />
          <SettingsButton
            label={t("audit.reset")}
            disabled={disabled}
            onPress={() => {
              setDraft(emptyFilters);
              apply(emptyFilters);
            }}
          />
        </View>
      </SettingsGroup>
      {applied && (
        <SettingsGroup title={t("audit.title")}>
          <View style={styles.actions}>
            <SettingsButton label={t("audit.export")} disabled={disabled || log.error !== undefined} onPress={exportFile} />
          </View>
          {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
          {exportError !== undefined && <AdminFeedback message={adminError(exportError, t)} />}
          {!applied.events.length && <SettingsText kind="detail">{t("audit.empty")}</SettingsText>}
          {applied.events.map((event) => {
            const role = eventRole(event, t);
            return (
              <SecurityRow key={event.id}>
                <SettingsText kind="header">{eventAction(event, t)}</SettingsText>
                <SettingsText kind="detail">{date(event.createdAt)}</SettingsText>
                <SettingsText>{event.actor?.name || event.actor?.email || t(event.details?.via === "scim" ? "audit.directory" : "audit.noActor")}</SettingsText>
                {event.target?.label && <SettingsText kind="detail">{event.target.label}</SettingsText>}
                {role && <SettingsText kind="detail">{role}</SettingsText>}
                {event.ip && <SettingsText kind="detail">{t("audit.address", { ip: event.ip })}</SettingsText>}
              </SecurityRow>
            );
          })}
          {applied.next && <SettingsButton label={t("audit.more")} disabled={disabled} onPress={more} />}
        </SettingsGroup>
      )}
    </>
  );
}
