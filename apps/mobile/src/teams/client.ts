import { mobileApiPrefix, type RequestOptions, type RequestResult } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import { validUserId } from "../connection/types";

type Request = <T>(path: string, options?: RequestOptions) => Promise<RequestResult<T>>;
export type TeamRole = "owner" | "admin" | "member";
export type Team = { id: string; name: string; role: TeamRole; workspaceIds: string[] };
export type TeamInvitation = {
  id: string;
  teamId: string;
  teamName: string;
  role: Exclude<TeamRole, "owner">;
  expiresAt: number;
  etag: string;
};
export type TeamInbox = { mailboxVerified: boolean; invitations: TeamInvitation[] };

const teamsPath = mobileApiPrefix + "/account/teams";
const inboxPath = mobileApiPrefix + "/account/team-invitations";
const malformed = () => new ConnectionError("malformed");
const teamRole = (role: unknown): role is TeamRole => role === "owner" || role === "admin" || role === "member";
export const canCreateInTeam = ({ role }: Team) => role === "owner" || role === "admin";

export function teamLabel(team: Team, teams: readonly Team[]) {
  return teams.some(({ id, name }) => id !== team.id && name === team.name) ? `${team.name} (${team.id})` : team.name;
}

export function teamRouteUnavailable(error: unknown) {
  return (
    error instanceof ConnectionError &&
    ((error.details.status === 403 && ["guest_forbidden", "mobile_route_not_allowed"].includes(error.details.serverCode ?? "")) ||
      (error.details.status === 404 && error.details.serverCode === "not_found"))
  );
}

export function parseTeams(value: unknown): Team[] {
  const { teams } = record(value);
  if (!Array.isArray(teams)) throw malformed();
  const seenTeams = new Set<string>();
  const seenSpaces = new Set<string>();
  return teams.map((entry: unknown) => {
    const { id, name, role, workspaceIds } = record(entry);
    if (!validUserId(id) || seenTeams.has(id) || typeof name !== "string" || !teamRole(role) || !Array.isArray(workspaceIds)) throw malformed();
    seenTeams.add(id);
    const ids = workspaceIds.map((workspace: unknown) => {
      if (!validUserId(workspace) || seenSpaces.has(workspace)) throw malformed();
      seenSpaces.add(workspace);
      return workspace;
    });
    return { id, name, role, workspaceIds: ids };
  });
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) throw malformed();
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw malformed();
  return time;
}

function parseInbox(value: unknown): TeamInbox {
  const { mailboxVerified, invitations } = record(value);
  if (typeof mailboxVerified !== "boolean" || !Array.isArray(invitations) || (!mailboxVerified && invitations.length)) throw malformed();
  const seen = new Set<string>();
  return {
    mailboxVerified,
    invitations: invitations.map((entry: unknown) => {
      const { id, teamId, teamName, role, expiresAt, etag } = record(entry);
      if (
        !validUserId(id) ||
        id.length > 64 ||
        seen.has(id) ||
        !validUserId(teamId) ||
        typeof teamName !== "string" ||
        (role !== "admin" && role !== "member") ||
        typeof etag !== "string" ||
        !/^"[\x21\x23-\x7e]{1,256}"$/.test(etag)
      )
        throw malformed();
      seen.add(id);
      return { id, teamId, teamName, role, expiresAt: timestamp(expiresAt), etag };
    }),
  };
}

export const invitationExpired = (offer: TeamInvitation, now = Date.now()) => offer.expiresAt <= now;

export function teamClient(request: Request) {
  async function read(path: string, signal: AbortSignal) {
    const response = await request(path, { signal, retryRead: false });
    if (response.notModified || response.status !== 200) throw malformed();
    return response.data;
  }
  return {
    async teams(signal: AbortSignal) {
      return parseTeams(await read(teamsPath, signal));
    },
    async inbox(signal: AbortSignal) {
      return parseInbox(await read(inboxPath, signal));
    },
    async accept(offer: TeamInvitation, signal: AbortSignal, check: () => void) {
      const beforeSend = () => {
        check();
        if (invitationExpired(offer)) throw new ConnectionError("gone", { delivery: "unsent", serverCode: "not_found" });
      };
      beforeSend();
      const response = await request(inboxPath + "/accept", {
        method: "POST",
        body: { invitationId: offer.id, consent: true },
        ifMatch: offer.etag,
        signal,
        singleAttempt: true,
        beforeSend: Object.assign(beforeSend, { checkAtDispatch: beforeSend }),
      });
      if (response.notModified || response.status !== 201) throw malformed();
      const { teamId, role, episodeId, joinedAt } = record(record(response.data).membership);
      if (teamId !== offer.teamId || role !== offer.role || !validUserId(episodeId)) throw malformed();
      timestamp(joinedAt);
    },
  };
}
