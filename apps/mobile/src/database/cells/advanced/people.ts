import type { AccountConnection } from "../../../connection/types";
import { normalizeChoice } from "../../model/relationChoices";

export function personChoice(
  account: Pick<AccountConnection, "identity" | "displayName"> | undefined,
  people: Record<string, string>,
  selected: readonly string[],
  query: string,
) {
  // Person frames label cell values and can include accounts outside the browser's current directory.
  if (!account) return;
  const id = account.identity.userId;
  const name = account.displayName || people[id];
  if (!name || selected.includes(id) || !normalizeChoice(name).includes(normalizeChoice(query.trim()))) return;
  return { id, name };
}
