import { z } from "zod";

/** Who gets an account the first time they sign in with SSO. */
export const SSO_SIGNUPS = ["invited", "domains", "anyone"] as const;
export type SsoSignup = (typeof SSO_SIGNUPS)[number];
export const MAX_SSO_DEVICE_SESSION_HOURS = 90 * 24;
export const SSO_SIGNUP_ROLES = ["member", "guest"] as const;

/** Single sign-on with an OpenID Connect provider (Microsoft Entra ID, Google, Keycloak…), set by administrators. */
export const ssoSettingsInput = z.object({
  /** Shown on the button: "Sign in with Microsoft". */
  label: z.string().trim().min(1).max(60),
  /** E.g. https://login.microsoftonline.com/<tenant id>/v2.0 */
  issuer: z.string().trim().url().max(300),
  clientId: z.string().trim().min(1).max(300),
  /** Left out: the saved one is kept. */
  clientSecret: z.string().max(1000).optional(),
  signup: z.enum(SSO_SIGNUPS).default("invited"),
  /** What people who sign in for the first time without an invitation become ("domains" and "anyone"). */
  signupRole: z.enum(SSO_SIGNUP_ROLES).default("member"),
  /** For "domains": e.g. ["example.com"]. */
  domains: z
    .array(z.string().trim().toLowerCase().min(3).max(200))
    .max(50)
    .default([]),
  /**
   * On: someone signing in for the first time can link an existing account whose address has been verified.
   */
  linkByEmail: z.boolean().default(true),
  /** Trust this provider to assign or verify addresses when its tokens omit a verification claim. */
  trustProviderEmail: z.boolean().default(false),
  /** Off: only administrators can still sign in with a password. */
  passwordLogin: z.boolean().default(true),
  /** Sessions opened with SSO end after this, so that people removed at the provider lose access. */
  sessionHours: z.number().int().min(1).max(720).default(12),
  /** Null inherits the browser session length. Omission preserves an existing explicit choice. */
  deviceSessionHours: z.number().int().min(1).max(MAX_SSO_DEVICE_SESSION_HOURS).nullable().optional(),
});
export type SsoSettingsInput = z.infer<typeof ssoSettingsInput>;

/** The settings as shown to administrators: secrets are never sent back. */
export interface SsoSettings extends Omit<SsoSettingsInput, "clientSecret"> {
  deviceSessionHours: number | null;
  hasSecret: boolean;
  /** The address to give the provider (the "redirect URI"). */
  redirectUri: string;
  /** SCIM, for the provider to create and disable accounts. */
  scim: { url: string; enabled: boolean };
}

/** What the sign-in page needs. */
export interface SsoInfo {
  label: string;
  passwordLogin: boolean;
}

/** The current provider and any pending proof for this browser's own local account. */
export interface SsoLinkStatus {
  provider: { label: string; issuer: string; revision: string };
  linked: boolean;
  localSession: boolean;
  twoFactor: boolean;
  review: { confirmation: string; issuer: string; subject: string; email: string | null; expiresAt: number } | null;
}

/** How the signed-in account, which has an SSO identity, can prove that it reads the mailbox of its current address. */
export interface SsoMailboxStatus {
  provider: SsoLinkStatus["provider"];
  email: string;
  verified: boolean;
  mailEnabled: boolean;
  /** A link was sent to the address and still works. */
  linkSent: boolean;
}
