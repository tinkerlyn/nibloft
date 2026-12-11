import { localized, type Locale, type LocalizedText } from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { currentVersion, isNewer, type LatestRelease } from "../../updates.js";
import { withLocale } from "../../i18n.js";
import type { MobilePrincipal } from "../sessions/store.js";
import type { catalogTrash } from "./trash.js";

export type SidebarPlugin = { id: string; title: LocalizedText; icon: string | null; enabled: boolean };

export function sidebarStatusStore(db: Db) {
  const readPlugins = db.$client.prepare<[], string>("SELECT plugins FROM mobile_catalog_sidebar_status WHERE id = 1").pluck();
  const readRelease = db.$client.prepare<[], string | null>("SELECT latest_release FROM mobile_catalog_sidebar_status WHERE id = 1").pluck();
  const savePlugins = db.$client.prepare("UPDATE mobile_catalog_sidebar_status SET plugins = @value WHERE id = 1 AND plugins IS NOT @value");
  const saveRelease = db.$client.prepare("UPDATE mobile_catalog_sidebar_status SET latest_release = @value WHERE id = 1 AND latest_release IS NOT @value");
  const saveVersion = db.$client.prepare("UPDATE mobile_catalog_sidebar_status SET running_version = @value WHERE id = 1 AND running_version IS NOT @value");
  return {
    plugins: () => JSON.parse(readPlugins.get()!) as SidebarPlugin[],
    release: () => JSON.parse(readRelease.get() ?? "null") as LatestRelease | null,
    savePlugins: (plugins: SidebarPlugin[]) => savePlugins.run({ value: JSON.stringify(plugins) }),
    saveRelease: (release: LatestRelease | null) => saveRelease.run({ value: release ? JSON.stringify(release) : null }),
    saveVersion: (version: string) => saveVersion.run({ value: version }),
  };
}

export function catalogSidebarExtras(db: Db, trash: ReturnType<typeof catalogTrash>) {
  const status = sidebarStatusStore(db);
  const version = currentVersion();
  return (principal: MobilePrincipal) => {
    const { user } = principal;
    const plugins = withLocale(user.locale as Locale, () => status.plugins().map((plugin) => ({ ...plugin, title: localized(plugin.title) })));
    const data = { plugins, trash: trash.first(principal) };
    if (user.role !== "admin") return data;
    const latest = status.release();
    const updateWarning = !!latest && isNewer(latest.version, version) && user.dismissedUpdate !== latest.version ? latest.version : null;
    return { ...data, updateWarning };
  };
}
