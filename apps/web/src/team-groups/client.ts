import { ApiError, apiWithTag } from "../lib/api";
import { fetchTeamDirectory, isTeamResourceId, withTeamSession } from "../team-workspaces/client";

export const teamGroupsKey = ["team-groups"] as const;

export interface TeamGroup {
  id: string;
  name: string;
  memberIds: string[];
}

export type GroupChange =
  | { kind: "create"; name: string }
  | { kind: "rename"; groupId: string; name: string }
  | { kind: "delete"; groupId: string }
  | { kind: "add"; groupId: string; memberId: string }
  | { kind: "remove"; groupId: string; memberId: string };

export class UnconfirmedGroupChange extends Error {}

const validTag = (tag: string | null): tag is string => typeof tag === "string" && /^"team-[a-f0-9]{32}"$/.test(tag);
const invalid = () => new ApiError(502, "invalid_team_response", "");

function groupsPath(teamId: string) {
  if (!isTeamResourceId(teamId)) throw invalid();
  return `/teams/${encodeURIComponent(teamId)}/groups`;
}

export function readTeamGroups(accountId: string, teamId: string, signal: AbortSignal) {
  return withTeamSession(accountId, signal, async (requestSignal) => {
    const { data, fromOffline, etag } = await apiWithTag<{ groups: TeamGroup[] }>(`${groupsPath(teamId)}?offline-access=1`, { signal: requestSignal });
    if (fromOffline || !validTag(etag) || !Array.isArray(data?.groups)) throw invalid();
    for (const group of data.groups) {
      if (!isTeamResourceId(group?.id) || typeof group.name !== "string" || !Array.isArray(group.memberIds) || !group.memberIds.every(isTeamResourceId)) {
        throw invalid();
      }
    }
    const { members } = await fetchTeamDirectory(teamId, requestSignal);
    return { groups: data.groups, etag, members };
  });
}

export async function changeTeamGroup(accountId: string, teamId: string, etag: string, change: GroupChange, signal: AbortSignal) {
  if (!validTag(etag)) throw invalid();
  let path = groupsPath(teamId);
  let method = "POST";
  let body: { name: string } | undefined;
  if (change.kind !== "create") {
    if (!isTeamResourceId(change.groupId)) throw invalid();
    path += `/${encodeURIComponent(change.groupId)}`;
  }
  switch (change.kind) {
    case "create":
    case "rename":
      body = { name: change.name.trim() };
      method = change.kind === "create" ? "POST" : "PATCH";
      break;
    case "delete":
      method = "DELETE";
      break;
    case "add":
    case "remove":
      if (!isTeamResourceId(change.memberId)) throw invalid();
      path += `/members/${encodeURIComponent(change.memberId)}`;
      method = change.kind === "add" ? "PUT" : "DELETE";
  }

  let submitted = false;
  let received = false;
  try {
    await withTeamSession(accountId, signal, async (requestSignal) => {
      submitted = true;
      const response = await apiWithTag<{ group?: { id: string; name: string } }>(path, {
        method,
        body,
        ifMatch: etag,
        signal: requestSignal,
      });
      received = true;
      if (response.fromOffline || !validTag(response.etag)) throw invalid();
      if (
        body &&
        (!isTeamResourceId(response.data?.group?.id) ||
          response.data.group.name !== body.name ||
          (change.kind === "rename" && response.data.group.id !== change.groupId))
      )
        throw invalid();
    });
  } catch (error) {
    if (
      submitted &&
      (received ||
        !(error instanceof ApiError) ||
        error.status === 0 ||
        error.status >= 500 ||
        ["team_session_unavailable", "offline_access_locked"].includes(error.code))
    )
      throw new UnconfirmedGroupChange();
    throw error;
  }
}
