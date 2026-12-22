import {
  mailSecretFate,
  t,
  type AdminPluginInfo,
  type BackupSchedule,
  type BackupScheduleInput,
  type MailSettings,
  type MailSettingsInput,
  type SsoSettings,
  type SsoSettingsInput,
  type coverSearchSettingsInput,
  type updatePluginInput,
} from "@nibloft/shared";
import type { z } from "zod";
import { backupPassword } from "../../../backups.js";
import { HttpError } from "../../../http.js";

// Render every field in the same parsed input types the handlers use. Fields for the other provider or destination
// get an empty description because the handler ignores them. Adding a schema field requires an explicit decision here.
type Fields<Input> = { [Key in keyof Input]-?: string };
const describe = (fields: Record<string, string>) => Object.values(fields).filter(Boolean).join(" ");
const onOff = (value: boolean) => (value ? "on" : "off");

export function cleanOperatorUrl(value: string) {
  const url = new URL(value);
  // Embedded credentials or signed URLs are unsafe to show on the confirmation page.
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(value))
    throw new HttpError(400, "invalid_input", "Use an HTTP(S) URL without embedded credentials, a query, or a fragment.");
  return value;
}

export function mailEffect(input: MailSettingsInput, saved: MailSettings | null) {
  const relay = input.provider === "smtp" ? input.smtp : undefined;
  if (input.provider === "smtp" && (!relay || !/^[a-z0-9.:[\]_-]+$/i.test(relay.host))) {
    throw new HttpError(400, "invalid_input", "Use a host name or IP address for the SMTP relay.");
  }
  const secret = mailSecretFate(saved, input);
  // The save would refuse it: say so before asking for an approval.
  if (relay && secret === "required") throw new HttpError(400, "invalid_input", t("mail.passwordAgain"));
  return (
    describe({
      provider: `Send instance email, including account recovery, through ${input.provider === "smtp" ? "SMTP" : "Resend"}.`,
      from: `Sender ${input.from}.`,
      smtp: relay
        ? describe({
            host: `Relay host ${relay.host}.`,
            port: `Port ${relay.port}.`,
            security: `Connection security ${relay.security}.`,
            user: `SMTP user ${relay.user || "(no authentication)"}.`,
            password: !relay.user
              ? "SMTP password removed."
              : secret === "given"
                ? "SMTP password replaced."
                : secret === "kept"
                  ? `SMTP password kept (sent to ${relay.host}).`
                  : "SMTP password kept (none saved).",
          } satisfies Fields<NonNullable<MailSettingsInput["smtp"]>>)
        : "",
      resendKey:
        input.provider === "resend"
          ? input.resendKey
            ? "Resend API key replaced."
            : saved?.provider === "resend" && saved.hasSecret
              ? "Resend API key kept (sent to api.resend.com)."
              : "Resend API key kept (none saved)."
          : saved?.provider === "resend" && saved.hasSecret
            ? "Resend API key removed."
            : "",
    } satisfies Fields<MailSettingsInput>) + (input.provider === "resend" && saved?.provider === "smtp" && saved.hasSecret ? " SMTP password removed." : "")
  );
}

export function ssoEffect(input: SsoSettingsInput, saved: SsoSettings | null) {
  const issuer = cleanOperatorUrl(input.issuer).replace(/\/+$/, "");
  const sameApp = saved?.issuer === issuer && saved.clientId === input.clientId;
  const deviceHours = input.deviceSessionHours === undefined && sameApp ? saved?.deviceSessionHours : input.deviceSessionHours;
  return (
    describe({
      issuer: `Set the sign-in provider to ${issuer}.`,
      label: `Sign-in button label ${input.label}.`,
      clientId: `Client ID ${input.clientId}.`,
      clientSecret: input.clientSecret
        ? "Client secret replaced."
        : sameApp && saved?.hasSecret
          ? `Client secret kept (sent to the token endpoint for ${issuer}).`
          : saved?.hasSecret
            ? "Client secret removed (a replacement is required for a different provider or application)."
            : "Client secret kept (none saved).",
      signup: `Sign-up policy ${input.signup === "domains" ? "allowed domains" : input.signup === "anyone" ? "anyone" : "invited accounts"}.`,
      signupRole: `Sign-up role ${input.signupRole}.`,
      domains: `Sign-up domains ${input.domains.join(", ") || "(none)"}.`,
      linkByEmail: `Email linking ${onOff(input.linkByEmail)}.`,
      trustProviderEmail: `Provider email trust ${onOff(input.trustProviderEmail)}.`,
      passwordLogin: `Member password sign-in ${onOff(input.passwordLogin)}.`,
      sessionHours: `Browser session length ${input.sessionHours} hours.`,
      deviceSessionHours: `Device session length ${deviceHours ?? input.sessionHours} hours${deviceHours == null ? " (inherits browser session length)" : ""}.`,
    } satisfies Fields<SsoSettingsInput>) +
    (saved && !sameApp
      ? " Changing the provider or application ends existing single sign-on device sessions and requires those browser sessions to sign in again."
      : "")
  );
}

function backupDestination(dest: BackupScheduleInput["destination"] | BackupSchedule["destination"], saved?: BackupSchedule["destination"]) {
  if (dest.type === "folder") {
    return (
      describe({
        type: "Server folder",
        path: `${dest.path}.`,
      } satisfies Fields<Extract<BackupScheduleInput["destination"], { type: "folder" }>>) +
      (saved?.type === "webdav" && saved.hasPassword ? " WebDAV password removed." : "")
    );
  }
  const url = cleanOperatorUrl(dest.url);
  // A run uses the saved destination as it is. The save would refuse a missing password: say so before asking for an approval.
  const password = "hasPassword" in dest ? (dest.hasPassword ? "kept" : "none") : backupPassword(saved, dest);
  return describe({
    type: "WebDAV folder",
    url: `${url}.`,
    username: `WebDAV username ${dest.username}.`,
    password:
      password === "given"
        ? "WebDAV password replaced."
        : password === "kept"
          ? `WebDAV password kept (sent to ${url}).`
          : "WebDAV password kept (none saved).",
  } satisfies Fields<Extract<BackupScheduleInput["destination"], { type: "webdav" }>>);
}

export function backupScheduleEffect(input: BackupScheduleInput, saved: BackupSchedule | null) {
  const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  return describe({
    enabled: `Save a ${input.enabled ? "running" : "paused"} backup schedule for archives containing private data and credentials.`,
    frequency: `Frequency ${input.frequency}.`,
    weekday: input.frequency === "weekly" ? `Weekday ${weekdays[input.weekday]}.` : "",
    time: `Time ${input.time}.`,
    timeZone: `Time zone ${input.timeZone}.`,
    destination: backupDestination(input.destination, saved?.destination),
    keep: `Keep ${input.keep} copies.`,
  } satisfies Fields<BackupScheduleInput>);
}

export function backupRunEffect(schedule: BackupSchedule) {
  return `Send a backup containing private data and credentials now. ${backupDestination(schedule.destination)} Time zone for the archive name ${schedule.timeZone}. Keep ${schedule.keep} copies.`;
}

const visibleValue = (value: string | number | boolean | null) => {
  if (typeof value !== "string") return String(value);
  const characters = Array.from(value);
  const limit = 500;
  if (characters.length <= limit) return `“${value}”`;
  return `“${characters.slice(0, limit).join("")}” …and ${characters.length - limit} more characters`;
};

export function pluginEffect(plugin: AdminPluginInfo, input: z.output<typeof updatePluginInput>) {
  const patches = input.values ?? {};
  const fields = plugin.settings.map((setting) => {
    const supplied = Object.hasOwn(patches, setting.key);
    const value = patches[setting.key];
    const current = plugin.values[setting.key];
    if (setting.type === "password") {
      const action = supplied ? (value === null ? "removed" : "replaced") : "kept";
      return `${setting.key} ${action}.`;
    }
    const fallback = setting.default ?? (setting.type === "boolean" ? false : null);
    const effective = supplied ? (value ?? fallback) : typeof current === "object" ? fallback : (current ?? fallback);
    return `${setting.key}: ${visibleValue(effective)}${supplied && value === null ? " (reset to default)" : ""}.`;
  });
  return `Save settings for the installed plugin ${plugin.id}. ${describe({
    enabled: `Plugin ${(input.enabled ?? plugin.enabled) ? "enabled" : "disabled"}${input.enabled === undefined ? " (kept)" : ""}.`,
    values: fields.join(" "),
  } satisfies Fields<typeof input>)}`;
}

export function coverEffect(input: z.output<typeof coverSearchSettingsInput>) {
  const key = (name: string, value: string | null | undefined) => `${name} key ${value === undefined ? "kept" : value === null ? "removed" : "replaced"}.`;
  return describe({
    openverse: `Set Openverse ${onOff(input.openverse)}.`,
    allowNonCommercial: `Non-commercial images ${onOff(input.allowNonCommercial)}.`,
    unsplashKey: key("Unsplash", input.unsplashKey),
    pexelsKey: key("Pexels", input.pexelsKey),
  } satisfies Fields<typeof input>);
}
