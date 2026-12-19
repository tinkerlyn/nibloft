import { recentIcons, setRecentIcons } from "../../modules/shell";
import { parseRecentIcons, rememberIcon } from "../reuse/icons";

/*
 * Recently picked icons, kept on this device for each account (server, instance and user), like the other device
 * preferences of an account. They are removed with the account's other device preferences when it signs out or is
 * removed from the device.
 */
export function readRecentIcons(account: string): string[] {
  try {
    return parseRecentIcons(recentIcons(account));
  } catch {
    return [];
  }
}

export function rememberRecentIcon(account: string, icon: string) {
  try {
    setRecentIcons(account, rememberIcon(readRecentIcons(account), icon));
  } catch {
    // A preference that cannot be written only loses the recent list.
  }
}
