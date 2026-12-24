import type { WorkspaceSummary } from "@nibloft/shared";
import { api, ApiError, apiWithSource } from "../lib/api";
import { authorizationGeneration, checkAuthorization } from "../lib/offline-authorization";
import { isOfflineDataPaused } from "../lib/offline";
import { hasPendingSignOut } from "../lib/session-actions";
import { sessionChanging, sessionStamp, stableSession } from "../lib/session-change";

export const teamWorkspacesKey = ["team-workspaces"] as const;
export const teamDirectoryKey = ["team-directory"] as const;

type TeamRole = "owner" | "admin" | "member";

export interface Team {
  id: string;
  name: string;
  role: TeamRole;
  workspaceIds: string[];
}

// null means a verified older server. A failed or cancelled read is never treated as that result.
export type TeamDiscovery = Team[] | null;

export const canCreateInTeam = ({ role }: Team) => role === "owner" || role === "admin";
export const teamForWorkspace = (teams: TeamDiscovery | undefined, id: string) => teams?.find((team) => team.workspaceIds.includes(id));

export function teamLabel(team: Team, teams: Team[]) {
  return teams.some((other) => other.id !== team.id && other.name === team.name) ? `${team.name} (${team.id})` : team.name;
}

export function groupWorkspaces(teams: Team[], spaces: WorkspaceSummary[]) {
  const ordinary = spaces.filter(({ id }) => !teamForWorkspace(teams, id));
  return [{ team: null, spaces: ordinary }, ...teams.map((team) => ({ team, spaces: spaces.filter(({ id }) => team.workspaceIds.includes(id)) }))];
}

const unavailable = () => new ApiError(403, "team_session_unavailable", "");
const invalid = () => new ApiError(502, "invalid_team_response", "");
export const isTeamResourceId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 64 && id !== "." && id !== "..";
const isId = isTeamResourceId;

export interface ShareTeam {
  id: string;
  grantsOnly: boolean;
}

export function grantDirectoryContext(
  hint: ShareTeam | undefined, teams: TeamDiscovery | undefined, workspaceId: string, knownWorkspace: boolean, guest: boolean,
) {
  if (hint !== undefined) {
    if (!isId(hint?.id) || typeof hint.grantsOnly !== "boolean" || guest) return { instance: false };
    return { team: hint, instance: !hint.grantsOnly };
  }
  const team = teamForWorkspace(teams, workspaceId);
  if (team && !guest) return { team: { id: team.id, grantsOnly: true }, instance: false };
  return { instance: guest || teams === null || (teams !== undefined && (!teams.length || knownWorkspace)) };
}

async function discover(signal: AbortSignal): Promise<TeamDiscovery> {
  let response;
  try {
    response = await apiWithSource<{ teams: Team[] }>("/auth/me/teams?offline-access=1", signal);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
  const { data, fromOffline } = response;
  if (fromOffline) throw unavailable();
  if (!Array.isArray(data?.teams)) throw invalid();
  const ids = new Set<string>();
  const workspaces = new Set<string>();
  for (const team of data.teams) {
    if (!isId(team?.id) || typeof team.name !== "string" || !["owner", "admin", "member"].includes(team.role) || !Array.isArray(team.workspaceIds))
      throw invalid();
    if (ids.has(team.id)) throw invalid();
    ids.add(team.id);
    for (const id of team.workspaceIds) {
      if (!isId(id) || workspaces.has(id)) throw invalid();
      workspaces.add(id);
    }
  }
  return data.teams;
}

async function liveWorkspaceList(signal: AbortSignal) {
  const { data, fromOffline } = await apiWithSource<{ workspaces: WorkspaceSummary[] }>("/workspaces?offline-access=1", signal);
  if (fromOffline || !Array.isArray(data?.workspaces)) throw unavailable();
  return data.workspaces;
}

export async function withTeamSession<T>(accountId: string, abort: AbortSignal, work: (signal: AbortSignal, verify: () => Promise<void>) => Promise<T>): Promise<T> {
  checkAuthorization();
  const stamp = sessionStamp();
  const generation = authorizationGeneration();
  const origin = location.origin;
  const signal = AbortSignal.any([abort, AbortSignal.timeout(10_000)]);
  function assertCurrent() {
    checkAuthorization();
    signal.throwIfAborted();
    if (
      !navigator.onLine ||
      hasPendingSignOut() ||
      isOfflineDataPaused() ||
      sessionChanging() ||
      stamp !== sessionStamp() ||
      generation !== authorizationGeneration() ||
      origin !== location.origin
    )
      throw unavailable();
  }
  async function verify() {
    assertCurrent();
    const { data, fromOffline } = await apiWithSource<{ user?: { id: string; role: string } }>("/auth/me?offline-access=1", signal);
    assertCurrent();
    if (fromOffline || data?.user?.id !== accountId || !["member", "admin"].includes(data.user.role)) throw unavailable();
  }
  let result!: T;
  await stableSession(async () => {
    await verify();
    result = await work(signal, verify);
    await verify();
  }, signal);
  return result;
}

export function readTeams(accountId: string, signal: AbortSignal) {
  return withTeamSession(accountId, signal, discover);
}

export type WorkspaceDestination = "personal" | Team;

export class UnconfirmedWorkspaceCreation extends Error {}

export async function createWorkspace(accountId: string, destination: WorkspaceDestination, name: string, signal: AbortSignal) {
  let submitted = false;
  let received = false;
  const personal = destination === "personal";
  try {
    return await withTeamSession(accountId, signal, async (requestSignal, verify) => {
      await liveWorkspaceList(requestSignal);
      if (!personal) {
        const current = (await discover(requestSignal))?.find((team) => team.id === destination.id);
        if (!current || !canCreateInTeam(current) || current.name !== destination.name) throw unavailable();
      }
      await verify();
      const path = personal ? "/workspaces" : `/teams/${encodeURIComponent(destination.id)}/workspaces`;
      submitted = true;
      const result = await api<{ teamId?: string; workspace: WorkspaceSummary }>(path, {
        method: "POST",
        body: { name: name.trim() },
        signal: requestSignal,
      });
      received = true;
      const workspace = result?.workspace;
      if (
        !isId(workspace?.id) ||
        workspace.kind !== "shared" ||
        workspace.role !== "owner" ||
        workspace.name !== name.trim() ||
        (!personal && result.teamId !== destination.id)
      )
        throw invalid();
      return result.workspace;
    });
  } catch (error) {
    if (
      submitted &&
      (received ||
        !(error instanceof ApiError) ||
        error.status === 0 ||
        error.status >= 500 ||
        error.code === "offline_access_locked" ||
        error.code === "team_session_unavailable")
    )
      throw new UnconfirmedWorkspaceCreation();
    throw error;
  }
}

export function reconcileWorkspaceCreation(accountId: string, name: string, destination: WorkspaceDestination, signal: AbortSignal) {
  return withTeamSession(accountId, signal, async (requestSignal) => {
    const spaces = await liveWorkspaceList(requestSignal);
    const teams = await discover(requestSignal);
    if (destination !== "personal" && teams === null) throw unavailable();
    return spaces.filter((space) => {
      const team = teamForWorkspace(teams, space.id);
      return space.name === name.trim() && (destination === "personal" ? !team : team?.id === destination.id);
    });
  });
}

export interface DirectoryEntry {
  id: string;
  name: string;
}

export async function fetchTeamDirectory(teamId: string, signal: AbortSignal) {
  const { data, fromOffline } = await apiWithSource<{ members: DirectoryEntry[]; groups: DirectoryEntry[] }>(
    `/teams/${encodeURIComponent(teamId)}/directory?offline-access=1`,
    signal,
  );
  const valid = (entries: DirectoryEntry[]) => Array.isArray(entries) && entries.every((entry) => isId(entry?.id) && typeof entry.name === "string");
  if (fromOffline || !data || !valid(data.members) || !valid(data.groups)) throw invalid();
  return data;
}

export function readTeamDirectory(accountId: string, teamId: string, signal: AbortSignal) {
  return withTeamSession(accountId, signal, (requestSignal) => fetchTeamDirectory(teamId, requestSignal));
}
