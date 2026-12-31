import { ConnectionError } from "../connection/errors";
import { forgetDirectories, keepDirectory, readKeptDirectory } from "../people/store";
import type { MobileTaskAssigneeDirectory } from "../reuse/personal";
import type { Replica } from "../storage";
import type { TaskAssignees } from "./model";

export type AssigneeDirectory = MobileTaskAssigneeDirectory;
export type AssigneeChoice = { kind: "user" | "group"; id: string; name: string; selected: boolean };

/** The replica's copy of each task page's directory (people/store.ts, kind `task`), for use offline after a relaunch. */
export type KeptAssignees = {
  read(pageId: string): Promise<AssigneeDirectory | undefined>;
  keep(pageId: string, directory: AssigneeDirectory): Promise<void>;
  forget(pageId: string): Promise<void>;
};

export function keptAssignees(replica: () => Pick<Replica, "readSnapshot" | "write">, people = false): KeptAssignees {
  return {
    async read(pageId) {
      const kept = await replica().readSnapshot((tx) => readKeptDirectory(tx, "task", pageId));
      return kept && { revision: kept.revision, users: kept.users, groups: kept.groups };
    },
    async keep(pageId, directory) {
      await replica().write(function* (tx) {
        const groups = people ? ((yield* readKeptDirectory(tx, "task", pageId))?.groups ?? []) : directory.groups;
        yield* keepDirectory(tx, "task", pageId, { ...directory, groups }, Date.now());
      });
    },
    async forget(pageId) {
      await replica().write((tx) => forgetDirectories(tx, pageId, "task"));
    },
  };
}

/**
 * The device-readable @ directory of each task page, read online and kept for this app session so the picker still
 * works offline afterwards; with `replica`, also in the account's replica (people/store.ts), so it works offline after
 * a relaunch and goes with the page's purge and the replica at sign-out. The server checks every new assignee again
 * when the edit arrives, and a refusal of the page removes the kept copy.
 */
export function assigneeDirectories(
  read: (pageId: string, signal?: AbortSignal) => Promise<AssigneeDirectory>,
  limit = 64,
  replica?: () => Pick<Replica, "readSnapshot" | "write">,
  /** Those of comments have no groups: the groups that are kept for the page's tasks stay. */
  people = false,
) {
  // A getter: the sync engine passes its replica before its constructor has finished.
  const kept = replica && keptAssignees(replica, people);
  const cache = new Map<string, AssigneeDirectory>();
  const remember = (pageId: string, directory: AssigneeDirectory) => {
    cache.delete(pageId);
    if (cache.size >= limit) cache.delete(cache.keys().next().value!);
    cache.set(pageId, directory);
  };
  return {
    cached: (pageId: string) => cache.get(pageId),
    async load(pageId: string, signal?: AbortSignal): Promise<AssigneeDirectory> {
      try {
        const directory = await read(pageId, signal);
        remember(pageId, directory);
        await kept?.keep(pageId, directory).catch(() => undefined);
        return directory;
      } catch (error) {
        if (error instanceof ConnectionError && (error.details.status === 403 || error.details.status === 404)) {
          cache.delete(pageId);
          await kept?.forget(pageId).catch(() => undefined);
          throw error;
        }
        const cached = cache.get(pageId) ?? (await kept?.read(pageId).catch(() => undefined));
        if (cached) {
          remember(pageId, cached);
          return cached;
        }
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
