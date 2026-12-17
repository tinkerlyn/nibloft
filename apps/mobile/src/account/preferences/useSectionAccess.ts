import { supportsSecurity } from "../../security/api";
import { useAccountPreferences } from "./AccountProvider";
import { useOptionalSettings } from "./SettingsModel";
import type { SectionAccess } from "./accountSections";

/** What the connected account and server allow, for choosing which sections My account lists. */
export function useSectionAccess(): SectionAccess {
  const settings = useOptionalSettings();
  const { profile } = useAccountPreferences();
  const operations = profile?.profile.descriptor.operations;
  return {
    signedIn: settings !== undefined,
    guest: settings?.guest ?? true,
    canImport: operations?.contentAdmin?.import === true,
    canManageAgents: !!operations && supportsSecurity(operations),
  };
}
