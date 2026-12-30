import { OPTION_COLORS, STATUS_GROUPS, statusGroupOf, type MessageKey, type PropertyConfig, type SelectOption, type StatusGroup } from "../../reuse/database";
import { equalValue, type FieldValue } from "../../sync/editValues";

const same = (a: unknown, b: unknown) => equalValue(a as FieldValue | undefined, b as FieldValue | undefined);

/** A new option, with the next colour of the palette as on the web. */
export function newOption(name: string, options: readonly SelectOption[], id: string, group?: StatusGroup): SelectOption {
  return {
    id: id.replace(/-/g, "").slice(0, 8),
    name: name.trim().slice(0, 100),
    color: OPTION_COLORS[(options.length + 1) % OPTION_COLORS.length]!,
    ...(group && { group }),
  };
}

/** An option can arrive without its name, where a view names one this person may not see. */
export const optionName = ({ name }: { name?: string }, t: (key: MessageKey) => string) => name || t("option.hidden");

export type OptionGroup = { group?: StatusGroup; options: SelectOption[] };
/** The options as the editor lists them: a status's by category, in workflow order. */
export function optionGroups(status: boolean, options: readonly SelectOption[]): OptionGroup[] {
  return status ? STATUS_GROUPS.map((group) => ({ group, options: options.filter((option) => statusGroupOf(option) === group) })) : [{ options: [...options] }];
}

/** The options with one moved a place up or down among those of its category, or nothing at either end. */
export function movedOption(status: boolean, options: readonly SelectOption[], id: string, step: 1 | -1): SelectOption[] | undefined {
  const groups = optionGroups(status, options);
  const list = groups.find((entry) => entry.options.some((option) => option.id === id))!.options;
  const from = list.findIndex((option) => option.id === id);
  if (!list[from + step]) return;
  [list[from], list[from + step]] = [list[from + step]!, list[from]!];
  return groups.flatMap((entry) => entry.options);
}

function mergedOptions(base: readonly SelectOption[], mine: readonly SelectOption[], current: readonly SelectOption[]): SelectOption[] {
  const before = new Map(base.map((option) => [option.id, option]));
  const live = new Map(current.map((option) => [option.id, option]));
  const chosen = new Set(mine.map(({ id }) => id));
  const kept = mine.flatMap((option) => {
    const old = before.get(option.id);
    const now = live.get(option.id);
    if (!now) return old ? [] : [option];
    const own = Object.entries(option).filter(([key, value]) => value !== undefined && (!old || !same(value, old[key as keyof SelectOption])));
    return [{ ...now, ...Object.fromEntries(own) }];
  });
  return [...kept, ...current.filter(({ id }) => !chosen.has(id) && !before.has(id))];
}

/**
 * What a refused change of settings comes to on top of the present ones: only what the person changed is changed again.
 * Without `base`, the settings they started from, nothing counts as taken away: what they didn't have may be somebody else's.
 */
export function rebasedConfig(base: PropertyConfig | undefined, mine: PropertyConfig, current: PropertyConfig): PropertyConfig {
  const next: Record<string, unknown> = { ...current };
  const old: Record<string, unknown> = base ?? {};
  const own: Record<string, unknown> = mine;
  for (const key of new Set([...Object.keys(old), ...Object.keys(own)])) {
    if (key === "options" || same(old[key], own[key])) continue;
    if (own[key] === undefined) delete next[key];
    else next[key] = own[key];
  }
  if (mine.options) next.options = mergedOptions(base?.options ?? [], mine.options, current.options ?? []);
  return next as PropertyConfig;
}
