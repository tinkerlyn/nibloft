import { z } from "zod";
import type { WeekStart } from "./dates.js";

// The instance's own name and logo, set by administrators ("Administration › Branding").

/** The longest name administrators may give the app. */
export const APP_NAME_MAX = 40;

/** The largest logo accepted, in bytes. */
export const LOGO_MAX_BYTES = 1024 * 1024;

/** Maximum sign-in message length in UTF-16 code units, after trimming. */
export const SIGN_IN_MESSAGE_MAX = 240;

export const accentColorInput = z
  .string()
  .regex(/^#[0-9a-f]{6}$/i)
  .transform((color) => color.toLowerCase());

export const signInMessageInput = z
  .string()
  .refine((value) => !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value))
  .trim()
  .max(SIGN_IN_MESSAGE_MAX);

/** Unrecognized or invalid optional presentation data must not prevent clients from connecting. */
export const signInBrandingFields = {
  accentColor: accentColorInput.optional().catch(undefined),
  signInMessage: signInMessageInput.optional().catch(undefined),
};

/** What every page (signed in or not) needs to show the instance's name and logo. */
export interface Branding {
  /** The name to show: the custom one, or "Nibloft". */
  name: string;
  /** Whether administrators changed the name. */
  customName: boolean;
  /** The custom logo (versioned, so browsers may keep it), or null for Nibloft's. */
  logoUrl: string | null;
  /** Optional sign-in accent, expressed as a six-digit sRGB hex colour. */
  accentColor?: string;
  /** Optional single-line sign-in text. Render literally. */
  signInMessage?: string;
  /** The day weeks start on (calendars, date pickers): shown to everyone, public pages too. Missing in older pages. */
  weekStart?: WeekStart;
  /** The PeerTube player origins trusted by this instance, including on public pages. */
  peertubeOrigins?: readonly string[];
}
