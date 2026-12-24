import { z } from "zod";
import { accentColorInput, APP_NAME_MAX, signInMessageInput } from "./branding.js";
import { WEEK_STARTS } from "./dates.js";
import { DEFAULT_PEERTUBE_ORIGINS } from "./video.js";

import { pageTypeSettings } from "./page-types.js";

const peertubeOrigin = z
  .string()
  .trim()
  .max(2048)
  .regex(/^https:\/\/[^/?#\\\s@*]+\/?$/i)
  .pipe(z.url())
  .transform((value) => new URL(value).origin);

/** Choices administrators make for the whole server ("Administration › Security"). */
export const instanceSettingsInput = z.object({
  /** Which optional page types may be created. Existing bodies remain readable. */
  pageTypes: pageTypeSettings.prefault({}),
  /** Lets button webhooks call addresses of the server's own network (Home Assistant, n8n at home…). */
  webhookPrivateNetworks: z.boolean().default(false),
  /** Exact HTTPS origins allowed to supply PeerTube players. */
  peertubeOrigins: z
    .array(peertubeOrigin)
    .max(50)
    .default([...DEFAULT_PEERTUBE_ORIGINS]),
  /** People outside the team can be invited on a page as guests. Off: no new guests, and guests can't sign in. */
  allowGuests: z.boolean().default(true),
  /** How many days the activity log keeps its lines; 0 keeps them for ever. */
  auditRetentionDays: z.number().int().min(0).max(3650).default(365),
  /** The first administrator hasn't finished (or skipped) the setup assistant yet: Administration offers to resume it. */
  setupPending: z.boolean().default(false),
  /** The name shown instead of "Nibloft" (sidebar, sign-in page, browser tab, e-mails); empty keeps "Nibloft". */
  appName: z.string().trim().max(APP_NAME_MAX).default(""),
  accentColor: accentColorInput.nullable().default(null),
  signInMessage: signInMessageInput
    .transform((message) => message || null)
    .nullable()
    .default(null),
  /** The day calendars and date pickers start their weeks on. */
  weekStart: z.enum(WEEK_STARTS).default("monday"),
  /** The custom logo's file, in the data folder's "branding" directory; null keeps Nibloft's. Set by its own routes. */
  logo: z
    .string()
    .regex(/^logo-[a-f0-9]+\.(png|jpg|webp|gif|svg)$/)
    .nullable()
    .default(null),
});
export type InstanceSettings = z.infer<typeof instanceSettingsInput>;

export const DEFAULT_INSTANCE_SETTINGS: InstanceSettings = instanceSettingsInput.parse({});
