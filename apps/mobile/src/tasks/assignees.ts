import type { MobileTaskAssigneeDirectory } from "../reuse/personal";
import type { TaskAssignees } from "./model";

export type AssigneeDirectory = MobileTaskAssigneeDirectory;
export type AssigneeChoice = { kind: "user" | "group"; id: string; name: string; selected: boolean };

/**
 * The device-readable @ directory of each task page, read once online and kept for this app session so the picker
 * still works offline afterwards. The server checks every new assignee again when the edit arrives.
 */
export function assigneeDirectories(read: (pageId: string, signal?: AbortSignal) => Promise<AssigneeDirectory>, limit = 64) {
  const cache = new Map<string, AssigneeDirectory>();
  return {
    cached: (pageId: string) => cache.get(pageId),
    async load(pageId: string, signal?: AbortSignal): Promise<AssigneeDirectory> {
      try {
        const directory = await read(pageId, signal);
        cache.delete(pageId);
        if (cache.size >= limit) cache.delete(cache.keys().next().value!);
        cache.set(pageId, directory);
        return directory;
      } catch (error) {
        const cached = cache.get(pageId);
        if (cached) return cached;
        throw error;
      }
    },
    clear: () => cache.clear(),
  };
}

/**
 * The picker's list: selected people and groups first, then the rest of the directory. Assignees the directory
 * doesn't name are counted, not listed, and stay on the task when the others change.
 */
export function assigneeChoices(directory: AssigneeDirectory, assigned: TaskAssignees, query = "") {
  const users = new Map(directory.users.map(({ id, name }) => [id, name]));
  const groups = new Map(directory.groups.map(({ id, name }) => [id, name]));
  const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();
  const terms = fold(query.trim());
  const matches = (name: string) => !terms || fold(name).includes(terms);
  const selected: AssigneeChoice[] = [
    ...assigned.userIds.flatMap((id) => (users.has(id) ? [{ kind: "user" as const, id, name: users.get(id)!, selected: true }] : [])),
    ...assigned.groupIds.flatMap((id) => (groups.has(id) ? [{ kind: "group" as const, id, name: groups.get(id)!, selected: true }] : [])),
  ];
  const others: AssigneeChoice[] = [
    ...directory.users.filter(({ id }) => !assigned.userIds.includes(id)).map(({ id, name }) => ({ kind: "user" as const, id, name, selected: false })),
    ...directory.groups.filter(({ id }) => !assigned.groupIds.includes(id)).map(({ id, name }) => ({ kind: "group" as const, id, name, selected: false })),
  ];
  const byName = (a: AssigneeChoice, b: AssigneeChoice) => a.name.localeCompare(b.name);
  return {
    selected: selected.filter(({ name }) => matches(name)).sort(byName),
    others: others.filter(({ name }) => matches(name)).sort(byName),
    unnamed: assigned.userIds.filter((id) => !users.has(id)).length + assigned.groupIds.filter((id) => !groups.has(id)).length,
  };
}

/** The replacement for one picker change. Assignees the directory doesn't name are kept as they are. */
export function toggleAssignee(assigned: TaskAssignees, choice: Pick<AssigneeChoice, "kind" | "id">, selected: boolean): TaskAssignees {
  const key = choice.kind === "user" ? "userIds" : "groupIds";
  const list = assigned[key].filter((id) => id !== choice.id);
  return { ...assigned, [key]: selected ? [...list, choice.id] : list };
}

/**
 * Replay a held assignee edit on the task as it is now: the people the edit added and removed relative to what it
 * saw, applied to the current assignees, so a change made elsewhere meanwhile is kept.
 */
export function rebaseAssignees(intended: TaskAssignees, base: TaskAssignees | undefined, current: TaskAssignees): TaskAssignees {
  if (!base) return intended;
  const apply = (key: keyof TaskAssignees) => {
    const added = intended[key].filter((id) => !base[key].includes(id));
    const removed = new Set(base[key].filter((id) => !intended[key].includes(id)));
    return [...new Set([...current[key], ...added])].filter((id) => !removed.has(id));
  };
  return { userIds: apply("userIds"), groupIds: apply("groupIds") };
}

/** The device's IANA time zone, which the server uses to schedule a reminder on the new date. */
export function deviceTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
