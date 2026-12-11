import type { ComponentType } from "react";
import type { MessageKey } from "../../reuse/i18n";
import { BackupsSection } from "./BackupsSection";
import { CoverOperator } from "./CoverOperator";
import { ResetTwoFactor } from "./DeviceOperators";
import { BrandingSection } from "./BrandingSection";
import { MailSection } from "./MailSection";
import { PluginsSection } from "./PluginsSection";
import { SettingsSection } from "./SettingsSection";
import { SignInSection } from "./SignInSection";
import { UpdatesSection } from "./UpdatesSection";
import type { AdminSectionProps } from "../sections";

export const instanceAdminSections = [
  { id: "settings", titleKey: "mobileInstance.settings", component: SettingsSection },
  { id: "branding", titleKey: "admin.nav.branding", component: BrandingSection },
  { id: "mail", titleKey: "admin.nav.mail", component: MailSection },
  { id: "backups", titleKey: "admin.nav.backups", component: BackupsSection },
  { id: "sso", titleKey: "sso.title", component: SignInSection },
  { id: "plugins", titleKey: "admin.nav.plugins", component: PluginsSection },
  { id: "covers", titleKey: "admin.nav.covers", component: CoverOperator },
  { id: "reset-two-factor", titleKey: "mobileOperator.resetTwoFactor", component: ResetTwoFactor },
  { id: "updates", titleKey: "mobileInstance.updates", component: UpdatesSection },
] as const satisfies readonly { id: string; titleKey: MessageKey; component: ComponentType<AdminSectionProps> }[];
