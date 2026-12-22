import { mobileApiPrefix, type RequestOptions, type RequestResult } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import { validUserId } from "../connection/types";

export type ShareTeam = { id: string; grantsOnly: boolean };
export type DirectoryEntry = { id: string; name: string };
export type TeamDirectory = { members: DirectoryEntry[]; groups: DirectoryEntry[] };

type Request = <T>(path: string, options?: RequestOptions) => Promise<RequestResult<T>>;
const malformed = () => new ConnectionError("malformed");

export function parseShareTeam(value: unknown): ShareTeam | undefined {
  if (value === undefined) return;
  const { id, grantsOnly } = record(value);
  if (!validUserId(id) || typeof grantsOnly !== "boolean") throw malformed();
  return { id, grantsOnly };
}

export function sameShareTeam(a: ShareTeam | undefined, b: ShareTeam | undefined) {
  return a?.id === b?.id && a?.grantsOnly === b?.grantsOnly;
}

export const directoryRefused = (error: unknown) =>
  error instanceof ConnectionError && (error.code === "signed_out" || [401, 403, 404].includes(error.details.status ?? 0));

export async function assertDirectorySession(request: Request, session: string, signal?: AbortSignal) {
  const response = await request(mobileApiPrefix + "/sessions/current", { signal, retryRead: false });
  if (response.notModified || response.status !== 200) throw malformed();
  const { id } = record(record(response.data).session);
  if (!validUserId(id)) throw malformed();
  if (id !== session) throw new ConnectionError("signed_out");
}

function entries(value: unknown): DirectoryEntry[] {
  if (!Array.isArray(value)) throw malformed();
  const ids = new Set<string>();
  return value.map((entry: unknown) => {
    const { id, name } = record(entry);
    if (!validUserId(id) || ids.has(id) || typeof name !== "string") throw malformed();
    ids.add(id);
    return { id, name };
  });
}

export async function readTeamDirectory(request: Request, team: ShareTeam, signal: AbortSignal): Promise<TeamDirectory> {
  const response = await request(mobileApiPrefix + "/teams/" + encodeURIComponent(team.id) + "/directory", { signal, retryRead: false });
  if (response.notModified || response.status !== 200) throw malformed();
  const { members, groups } = record(response.data);
  return { members: entries(members), groups: entries(groups) };
}

export function includeTeamEntries<T extends DirectoryEntry>(instance: T[], team: DirectoryEntry[]): (T | DirectoryEntry)[] {
  const ids = new Set(instance.map(({ id }) => id));
  return [...instance, ...team.filter(({ id }) => !ids.has(id))];
}
