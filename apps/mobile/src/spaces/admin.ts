import {
  GROUP_WORKSPACE_ROLES,
  WORKSPACE_ROLES,
  type GroupWorkspaceRole,
  type WorkspaceGroupMember,
  type WorkspaceMember,
  type WorkspaceRole,
} from "../reuse/spaces";
import type { RequestOptions, RequestResult } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import { validUserId } from "../connection/types";
import type { MobileDiscovery } from "../reuse/contracts";
import { assertDirectorySession, parseShareTeam, readTeamDirectory, type ShareTeam } from "../teams/directory";

export type Membership = { members: WorkspaceMember[]; groups: WorkspaceGroupMember[]; team?: ShareTeam };
export type MembershipSnapshot = Membership & { readAt: number };
export type Candidate = { id: string; name: string };
export type GrantChange<R> = { id: string; expectedRole: R | null; role: R | null };

export type SpaceChange =
  | { kind: "create"; name: string; icon: string | null; teamId?: undefined }
  | { kind: "create"; name: string; icon: null; teamId: string }
  | { kind: "identity"; space: string; name?: string; icon?: string | null }
  | { kind: "delete"; space: string }
  | { kind: "member"; space: string; grant: GrantChange<WorkspaceRole>; pickerTeam?: ShareTeam }
  | { kind: "group"; space: string; grant: GrantChange<GroupWorkspaceRole>; pickerTeam?: ShareTeam };

export type SpaceAttempt = {
  key: string;
  generation: string;
  change: SpaceChange;
  spaceName?: string;
};

export const spaceWriteScope = (change: SpaceChange) => (change.kind === "create" ? "create" : "space:" + change.space);

type Operations = MobileDiscovery["operations"];
export function spaceAdminCapabilities(operations: Operations | undefined) {
  const admin = operations?.spaceAdmin;
  return {
    spaces: admin?.writeReceipts === true && admin.spaces === true,
    readMembers: admin?.membership === true,
    writeMembers: admin?.membership === true && admin.writeReceipts === true && admin.expectedRoles === true,
    lookup: admin?.memberLookup === true,
    features: admin?.features === true,
  };
}

export function canWriteSpace(operations: Operations | undefined, change: SpaceChange) {
  const admin = spaceAdminCapabilities(operations);
  return change.kind === "member" || change.kind === "group" ? admin.writeMembers : admin.spaces;
}

export function assertSpaceWrite(operations: Operations | undefined, change: SpaceChange, online: boolean, guest: boolean) {
  if (!online) throw new ConnectionError("offline");
  if (guest) throw new ConnectionError("forbidden", { serverCode: "guest_forbidden" });
  if (!canWriteSpace(operations, change)) throw new ConnectionError("forbidden", { serverCode: "mobile_route_not_allowed" });
}

const malformed = () => new ConnectionError("malformed");
const workspacePath = (space: string) => "/api/workspaces/" + encodeURIComponent(space);

function list<T>(items: unknown, parse: (item: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(items)) throw malformed();
  return items.map((item) => parse(record(item)));
}

function person({ id, name }: Record<string, unknown>): Candidate {
  if (!validUserId(id) || typeof name !== "string") throw malformed();
  return { id, name };
}

export function parseMembership(value: unknown): Membership {
  const { members, groups, team } = record(value);
  const hint = parseShareTeam(team);
  return {
    ...(hint && { team: hint }),
    members: list(members, ({ userId, name, email, role }) => {
      if (!validUserId(userId) || typeof name !== "string" || typeof email !== "string" || !workspaceRole(role)) throw malformed();
      return { userId, name, email, role };
    }),
    groups: list(groups, ({ groupId, name, memberCount, role }) => {
      if (
        !validUserId(groupId) ||
        typeof name !== "string" ||
        typeof memberCount !== "number" ||
        !Number.isSafeInteger(memberCount) ||
        memberCount < 0 ||
        !groupRole(role)
      )
        throw malformed();
      return { groupId, name, memberCount, role };
    }),
  };
}

function workspaceRole(value: unknown): value is WorkspaceRole {
  return WORKSPACE_ROLES.some((role) => role === value);
}

function groupRole(value: unknown): value is GroupWorkspaceRole {
  return GROUP_WORKSPACE_ROLES.some((role) => role === value);
}

export function isLastOwner(membership: Membership | undefined, role: WorkspaceRole | null) {
  return role === "owner" && !!membership && membership.members.filter((member) => member.role === "owner").length <= 1;
}

function requestFor(change: SpaceChange): [path: string, method: RequestOptions["method"], body?: object] {
  if (change.kind === "create") {
    const path = change.teamId === undefined ? "/api/workspaces" : "/api/teams/" + encodeURIComponent(change.teamId) + "/workspaces";
    return [path, "POST", { name: change.name }];
  }
  const path = workspacePath(change.space);
  if (change.kind === "delete") return [path, "DELETE"];
  if (change.kind === "identity") return [path, "PATCH", { name: change.name, icon: change.icon }];
  const { id, role, expectedRole } = change.grant;
  const grants = path + (change.kind === "member" ? "/members" : "/groups");
  if (role === null) return [grants + "/" + encodeURIComponent(id), "DELETE", { expectedRole }];
  return [grants, "PUT", { [change.kind === "member" ? "userId" : "groupId"]: id, role, expectedRole }];
}

export function spaceAdminClient(request: <T>(path: string, options?: RequestOptions) => Promise<RequestResult<T>>) {
  async function json(path: string, options?: RequestOptions) {
    const response = await request(path, options);
    if (response.notModified) throw malformed();
    return response.data;
  }
  return {
    assertSession: (session: string, signal: AbortSignal) => assertDirectorySession(request, session, signal),
    async read(space: string, signal: AbortSignal) {
      return parseMembership(await json(workspacePath(space) + "/members", { signal }));
    },
    async groups(signal: AbortSignal) {
      return list(record(await json("/api/groups", { signal })).groups, person);
    },
    directory: (team: ShareTeam, signal: AbortSignal) => readTeamDirectory(request, team, signal),
    async lookup(space: string, email: string, signal: AbortSignal) {
      const result = await json(workspacePath(space) + "/member-lookup?email=" + encodeURIComponent(email), { signal, retryRead: false });
      const user = record(record(result).user);
      if (typeof user.email !== "string" || user.email.trim().toLowerCase() !== email.trim().toLowerCase()) throw malformed();
      return person(user);
    },
    async send(attempt: SpaceAttempt, signal: AbortSignal, beforeSend: RequestOptions["beforeSend"]) {
      const [path, method, body] = requestFor(attempt.change);
      const result = record(await json(path, { method, body, signal, beforeSend, idempotencyKey: attempt.key, generation: attempt.generation }));
      if (attempt.change.kind === "create") {
        const { id, kind, role, name, icon } = record(result.workspace);
        if (!validUserId(id)) throw malformed();
        if (attempt.change.teamId !== undefined && (result.teamId !== attempt.change.teamId || name !== attempt.change.name || icon !== null))
          throw malformed();
        if (result.accessLost === true) return { id, accessLost: true as const };
        if (kind !== "shared" || role !== "owner") throw malformed();
        return { id, accessLost: false as const };
      }
      if (result.ok !== true) throw malformed();
    },
  };
}

export type SpaceAdminClient = ReturnType<typeof spaceAdminClient>;
