import { Alert, Linking } from "react-native";
import type { Translate } from "./model";

/** The browser's Administration page, where its sidebar's update warning leads. */
export function administrationUrl(issuer: string) {
  return issuer.replace(/\/+$/, "") + "/admin";
}

export function openAdministration(issuer: string, t: Translate) {
  void Linking.openURL(administrationUrl(issuer)).catch(() => Alert.alert(t("mobileSidebar.loadFailed")));
}
