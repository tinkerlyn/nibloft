import type { WeekStart } from "./dates.js";

// The instance's own name and logo, set by administrators ("Administration › Branding").

/** The longest name administrators may give the app. */
export const APP_NAME_MAX = 40;

/** The largest logo accepted, in bytes. */
export const LOGO_MAX_BYTES = 1024 * 1024;

/** What every page (signed in or not) needs to show the instance's name and logo. */
export interface Branding {
  /** The name to show: the custom one, or "Nibloft". */
  name: string;
  /** Whether administrators changed the name. */
  customName: boolean;
  /** The custom logo (versioned, so browsers may keep it), or null for Nibloft's. */
  logoUrl: string | null;
  /** The day weeks start on (calendars, date pickers): shown to everyone, public pages too. Missing in older pages. */
  weekStart?: WeekStart;
  /** The PeerTube player origins trusted by this instance, including on public pages. */
  peertubeOrigins?: readonly string[];
}
