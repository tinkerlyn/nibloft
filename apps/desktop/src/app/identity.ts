// The app's name and data folder. A development run (`pnpm --filter @nibloft/desktop desktop:dev`, not packaged) is
// "Nibloft Dev", with a data folder of its own, so that it never reads or changes the saved servers, sessions and
// offline copies of an installed Nibloft. `--user-data-dir=<folder>` on the command line puts any run, installed or not,
// in a folder of its own: test runs of a packaged app never touch the real profile.

import path from "node:path";

/** Windows' AppUserModelID, the same as the installer's `appId`: notifications and the taskbar group by it. */
export const APP_USER_MODEL_ID = "app.nibloft.desktop";

export interface Identity {
  name: string;
  isDev: boolean;
  userData: string;
  /** The data folder was given (`--user-data-dir`, `NIBLOFT_DESKTOP_USER_DATA`): the logs go in it too. */
  customUserData: boolean;
  appUserModelId: string;
}

/**
 * `userDataDir`: the value of `--user-data-dir`, which Electron would otherwise lose to `app.setPath("userData")`.
 * `NIBLOFT_DESKTOP_USER_DATA` does the same for a development run only (tests, trying a first start); an installed app
 * ignores it.
 */
export function resolveIdentity(input: { isPackaged: boolean; appData: string; env: Record<string, string | undefined>; userDataDir?: string }): Identity {
  const isDev = !input.isPackaged;
  const name = isDev ? "Nibloft Dev" : "Nibloft";
  const override = input.userDataDir?.trim() || (isDev ? input.env.NIBLOFT_DESKTOP_USER_DATA?.trim() : undefined);
  return {
    name,
    isDev,
    userData: override ? path.resolve(override) : path.join(input.appData, name),
    customUserData: Boolean(override),
    appUserModelId: isDev ? `${APP_USER_MODEL_ID}.dev` : APP_USER_MODEL_ID,
  };
}
