import { useAccountPreferences } from "../account/preferences/AccountProvider";
import { pluginsForProfile } from "./fallback/catalog";

export function usePluginCatalog() {
  const { profile } = useAccountPreferences();
  return pluginsForProfile(profile);
}
