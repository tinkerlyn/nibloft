import { t } from "../reuse/i18n";

export function authErrorMessage(code: string): string {
  switch (code) {
    case "invalid_url":
    case "insecure_url":
      return t("mobileAuth.invalidAddress");
    case "not_nibloft":
      return t("mobileAuth.notNibloft");
    case "update_server":
      return t("mobileAuth.serverTooOld");
    case "upgrade_required":
      return t("mobileAuth.appUpdate");
    case "tls":
      return t("mobileAuth.tlsFailure");
    case "timeout":
    case "offline":
      return t("mobileAuth.offline");
    case "state_mismatch":
      return t("mobileAuth.stateMismatch");
    case "issuer_mismatch":
      return t("mobileAuth.issuerMismatch");
    case "callback_mismatch":
      return t("mobileAuth.callbackMismatch");
    case "replayed_callback":
      return t("mobileAuth.replayed");
    case "browser_busy":
      return t("mobileAuth.browserBusy");
    case "browser_unavailable":
      return t("mobileAuth.browserUnavailable");
    case "browser_failed":
      return t("mobileAuth.browserFailed");
    case "interrupted":
      return t("mobileAuth.interrupted");
    case "unsupported_callback":
    case "mobile_sign_in_unavailable":
      return t("mobileAuth.unsupportedCallback");
    case "custom_scheme_unavailable":
      return t("mobileAuth.customSchemeUnavailable");
    case "authorize_configuration":
    case "outside_issuer":
    case "redirect_blocked":
      return t("mobileAuth.authorizeConfiguration");
    case "catalog_corrupt":
    case "storage":
      return t("mobileAuth.connectionUnavailable");
    case "reauth_server_changed":
    case "server_identity_changed":
      return t("mobileAuth.serverChanged");
    default:
      return t("mobileAuth.signInFailed");
  }
}

export function authProgressMessage(phase: "connecting" | "browser" | "finishing"): string {
  switch (phase) {
    case "connecting":
      return t("mobileAuth.opening");
    case "browser":
      return t("mobileAuth.browser");
    case "finishing":
      return t("mobileAuth.finishing");
  }
}
