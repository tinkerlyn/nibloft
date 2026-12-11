import type { ComponentType } from "react";
import type { MessageKey } from "../reuse/i18n";
import type { MobileStepUpActionClass } from "../reuse/security";
import type { AccountRequest } from "../security/request";
import { AuditLog } from "./audit/AuditLog";
import { instanceAdminSections } from "./instance";
import type { OperatorAccess } from "./instance/operator";
import { Accounts, Guests } from "./people/People";
import { Invitations } from "./people/Invitations";
import type { AdminSession } from "./session";

export type AdminStepUp = <T>(
  actionClass: MobileStepUpActionClass,
  action: (request: AccountRequest, signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

/**
 * Each section gets the selected account's server session and its lifetime signal.
 * Use online to disable controls, session.isOnline() at dispatch, and stepUp for
 * online-only writes. stepUp pins the authorization and retries a challenge once.
 * Keep newly issued credentials in section-local state, outside the session cache.
 */
export type AdminSectionProps = {
  session: AdminSession;
  online: boolean;
  stepUp: AdminStepUp;
  operator?: OperatorAccess;
  finishDeviceRevocation?: (signal: AbortSignal) => Promise<void>;
};

type AdminSection = {
  id: string;
  titleKey: MessageKey;
  component: ComponentType<AdminSectionProps>;
};

export const adminSections: readonly AdminSection[] = [
  { id: "accounts", titleKey: "mobileAdmin.accounts", component: Accounts },
  { id: "guests", titleKey: "admin.nav.guests", component: Guests },
  { id: "invitations", titleKey: "admin.nav.invite", component: Invitations },
  { id: "audit", titleKey: "admin.nav.activity", component: AuditLog },
  ...instanceAdminSections,
];
