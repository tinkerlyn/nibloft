import { MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS, t } from "@nibloft/shared";
import { HttpError } from "../../http.js";

export const MAX_ROWS = 5_000;
export const MAX_PROPERTIES = 128;
export const MAX_VIEWS = 64;
export const MAX_DATABASES = 32;
export const MAX_RELATION_VALUES = 20_000;
export const MAX_BYTES = 8 * 1024 * 1024;
export const PAGE_BYTES = 500 * 1024;
/** Former projects a copy may owe keys to: the store keeps their ids to notice when one is no longer readable. */
export const MAX_FORMER_PROJECTS = 500;
// Saved-view membership: rows per view (a larger view is answered `too_large`).
export const MAX_MEMBERSHIP_ROWS = MOBILE_DATABASE_MEMBERSHIP_MAX_ROWS;
export const CHECKPOINT_TTL = 7 * 24 * 60 * 60_000;

export function tooLarge(): never {
  throw new HttpError(413, "database_projection_too_large", t("error.databaseProjectionTooLarge"));
}
