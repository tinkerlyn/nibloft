import type { MobileCommandTarget } from "../../reuse/contracts";
import { GROUP_SETTINGS } from "../../reuse/database";
import { equalValue, type FieldValue } from "../../sync/editValues";
import type { Entry } from "../../sync/outbox";
import { isViewCommand } from "./command";

type Edit = Pick<Entry, "command" | "effect" | "base_values">;

const orders = Object.values(GROUP_SETTINGS).map(({ order }) => "config:" + order);
const folds = Object.values(GROUP_SETTINGS).map(({ collapsed }) => "config:" + collapsed);

/** The ids in a stored list of groups. A view without the setting has none. */
function listed(value: FieldValue | undefined): string[] | undefined {
  if (value === null) return [];
  const list = value && typeof value === "object" && !Array.isArray(value) && "value" in value ? value.value : undefined;
  return Array.isArray(list) && list.every((id) => typeof id === "string") ? list : undefined;
}

const sameOrder = (list: readonly string[], within: readonly string[]) => {
  const known = new Set(within);
  return list.every((id) => known.has(id)) && within.filter((id) => list.includes(id)).every((id, index) => id === list[index]);
};

/**
 * A new order of a board's columns, or columns folded, that lost to a list which only no longer names some of them: a sprint
 * went to the trash, or can't be read any more, since this iPad read the view. That is no other person's change to choose
 * between: the edit goes out again on what the server has now, without those columns. Anything else stays a conflict.
 */
export function withoutGoneGroups(edit: Edit, current: MobileCommandTarget): Edit | undefined {
  const { command, effect, base_values: original } = edit;
  if (!isViewCommand(command) || command.type !== "view.update") return;
  const lost = Object.entries(current.fields);
  if (!lost.length) return;
  const config: Record<string, unknown> = { ...command.payload.config };
  const base = { ...command.base };
  const now = { ...original };
  let lostGroups = false;
  for (const [field, { value, revision }] of lost) {
    // The answer is about another state of the view than one of these lists.
    if (!Object.hasOwn(base, field) || !Object.hasOwn(original, field) || base[field] === revision) return;
    // The same as before to this person: what changed is kept from them. That is somebody's doing too.
    const ordered = orders.includes(field);
    if (!ordered && !folds.includes(field)) return;
    const setting = field.slice("config:".length);
    const [before, after, wanted] = [listed(original[field]), listed(value as FieldValue), config[setting]];
    if (!equalValue(original[field], value as FieldValue)) {
      if (!before || !after || !Array.isArray(wanted)) return;
      if (!sameOrder(after, before)) return;
      // Somebody put the columns back in their own order: that is another person's change.
      if (ordered && !after.length && before.length > 1) return;
      const gone = new Set(before.filter((id) => !after.includes(id)));
      config[setting] = wanted.filter((id: string) => !gone.has(id));
      lostGroups = true;
    }
    base[field] = revision;
    now[field] = value as FieldValue;
  }
  if (!lostGroups) return;
  return {
    command: { ...command, base, payload: { ...command.payload, config } } as Entry["command"],
    effect: { ...effect, sentAnew: true },
    base_values: now,
  };
}
