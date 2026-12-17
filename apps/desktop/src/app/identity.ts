// The app's name and data folder. A development run (`pnpm --filter @nibloft/desktop desktop:dev`, not packaged) is
// "Nibloft Dev", with a data folder of its own, so that it never reads or changes the saved servers, sessions and
// offline copies of an installed Nibloft.

import path from "node:path";

/** Windows' AppUserModelID, the same as the installer's `appId`: notifications and the taskbar group by it. */
export const APP_USER_MODEL_ID = "app.nibloft.desktop";

export interface Identity {
  name: string;
  isDev: boolean;
  userData: string;
  appUserModelId: string;
}

/**
 * `NIBLOFT_DESKTOP_USER_DATA` points a development run at a throwaway folder (tests, trying a first start); an
 * installed app ignores it.
 */
export function resolveIdentity(input: { isPackaged: boolean; appData: string; env: Record<string, string | undefined> }): Identity {
  const isDev = !input.isPackaged;
  const name = isDev ? "Nibloft Dev" : "Nibloft";
  const override = isDev ? input.env.NIBLOFT_DESKTOP_USER_DATA?.trim() : undefined;
  return {
    name,
    isDev,
    userData: override ? path.resolve(override) : path.join(input.appData, name),
    appUserModelId: isDev ? `${APP_USER_MODEL_ID}.dev` : APP_USER_MODEL_ID,
  };
}
