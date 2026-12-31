import { z } from "zod";
import { passwordSchema } from "./auth.js";

/** How the server sends e-mail, set by administrators. */
export const MAIL_PROVIDERS = ["smtp", "resend"] as const;
export type MailProvider = (typeof MAIL_PROVIDERS)[number];

export const mailSettingsInput = z.object({
  provider: z.enum(MAIL_PROVIDERS),
  /** The sender, e.g. "Nibloft <nibloft@example.com>". */
  from: z.string().trim().min(3).max(200),
  smtp: z
    .object({
      host: z.string().trim().min(1).max(200),
      port: z.number().int().min(1).max(65535).default(587),
      /** "tls": encrypted from the start (port 465). "starttls": upgraded (587). "none": plain (tests, local relays). */
      security: z.enum(["tls", "starttls", "none"]).default("starttls"),
      user: z.string().max(200).default(""),
      /** Left out: the saved one is kept for the same host, port, security and user, see `mailSecretFate`. */
      password: z.string().max(500).optional(),
    })
    .optional(),
  /** Resend's API key; left out: the saved one is kept. */
  resendKey: z.string().max(500).optional(),
});
export type MailSettingsInput = z.infer<typeof mailSettingsInput>;

/** The settings as shown to administrators: secrets are never sent back. */
export interface MailSettings {
  provider: MailProvider;
  from: string;
  smtp: { host: string; port: number; security: "tls" | "starttls" | "none"; user: string } | null;
  hasSecret: boolean;
}

/**
 * What saving `input` over `saved` does with the password or key. A saved SMTP password is kept only for the exact
 * connection it was given for, so that it is never sent to another server or as another user, or less protected.
 * "required": the save is refused until the secret is given. "none": the settings end up without one.
 */
export function mailSecretFate(saved: MailSettings | null, input: MailSettingsInput): "given" | "kept" | "required" | "none" {
  const old = saved?.hasSecret && saved.provider === input.provider ? saved : null;
  if (input.provider === "resend") return input.resendKey ? "given" : old ? "kept" : "required";
  const smtp = input.smtp;
  if (!smtp?.user) return "none";
  if (smtp.password) return "given";
  if (!old) return "none";
  return (["host", "port", "security", "user"] as const).every((k) => old.smtp?.[k] === smtp[k]) ? "kept" : "required";
}

/** Kinds of e-mail that people had before watching. The iPad's settings show only these of a server from then. */
export const EMAIL_KINDS = ["reminders", "mentions", "replies"] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];
const kinds = <K extends string>(names: readonly K[]) => z.object(Object.fromEntries(names.map((k) => [k, z.boolean()])) as Record<K, z.ZodBoolean>).partial();

/** Every kind of e-mail that people choose for themselves, in the order of the settings. */
export const ACCOUNT_EMAIL_KINDS = ["assigned", "mentions", "replies", "watched", "reminders"] as const;
export type AccountEmailKind = (typeof ACCOUNT_EMAIL_KINDS)[number];
export type EmailPrefs = Record<AccountEmailKind, boolean>;
/** For whoever never chose. */
export const EMAIL_DEFAULTS: EmailPrefs = { assigned: true, mentions: true, replies: true, watched: false, reminders: true };
export const accountEmailInput = kinds(ACCOUNT_EMAIL_KINDS);

/** The same kinds as push notifications, chosen for each iPad on which somebody switched them on (`/api/account/push`). */
export const accountPushInput = accountEmailInput;
export interface PushDevice {
  /** Of its session, as in the list of devices. */
  id: string;
  name: string;
  prefs: EmailPrefs;
}
export interface PushDevices {
  devices: PushDevice[];
  /** False: the push service of this server doesn't take the newer kinds yet, those about assigned items and about watching. */
  complete: boolean;
}

export const forgotPasswordInput = z.object({ email: z.string().trim().email().max(320) });
export const resetPasswordInput = z.object({ token: z.string().min(10).max(200), password: passwordSchema });
