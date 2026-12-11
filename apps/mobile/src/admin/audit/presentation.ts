import { AUDIT_CATEGORIES, type AuditAction, type AuditCategory, type AuditEvent } from "../../reuse/admin";
import type { MessageKey } from "../../reuse/i18n";

export const auditActions: Record<Exclude<AuditCategory, "auth">, readonly AuditAction[]> = {
  account: ["account.created", "account.deleted"],
  users: AUDIT_CATEGORIES.users.filter((action) => action !== "user.two_factor_reset"),
  sharing: AUDIT_CATEGORIES.sharing,
  content: AUDIT_CATEGORIES.content,
  export: AUDIT_CATEGORIES.export,
  settings: AUDIT_CATEGORIES.settings,
};

export function actionKey(action: AuditAction) {
  return `audit.action.${action}` as const;
}

export function eventAction(event: AuditEvent, t: (key: MessageKey) => string) {
  const key = `audit.action.${event.action}` as MessageKey;
  const label = t(key);
  return label === key ? event.action : label;
}

export function eventRole(event: AuditEvent, t: (key: MessageKey, vars?: Record<string, string>) => string) {
  function role(value: unknown) {
    switch (value) {
      case "admin":
        return t("admin.admin");
      case "member":
        return t("admin.member");
      case "guest":
        return t("guest.badge");
      case "owner":
        return t("role.workspace.owner");
      case "full":
      case "editor":
      case "commenter":
      case "viewer":
        return t(`role.page.${value}`);
    }
  }
  const from = role(event.details?.from);
  const to = role(event.details?.to ?? event.details?.role);
  if (from && to) return t("audit.detail.roleChange", { from, to });
  if (to) return t("audit.detail.role", { value: to });
}
