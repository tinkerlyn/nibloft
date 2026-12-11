import { searchFiltersSchema, type SavedSearch } from "@nibloft/shared";
import type { savedSearches } from "./db/schema.js";

export const MAX_SAVED_SEARCHES = 100;

export function toSavedSearch(row: typeof savedSearches.$inferSelect): SavedSearch {
  return {
    id: row.id,
    name: row.name,
    query: row.query,
    filters: searchFiltersSchema.catch({}).parse(row.filters),
    createdAt: row.createdAt.toISOString(),
  };
}
