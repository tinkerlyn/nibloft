import type { RequestOptions, RequestResult } from "../connection/client";
import { ConnectionError, record } from "../connection/errors";
import { inviteGuestInput, sharePageGroupInput, sharePageInput, type PageRole, type PendingGuest } from "../reuse/sharing";
import { assertDirectorySession, parseShareTeam, readTeamDirectory, type ShareTeam } from "../teams/directory";
import type { GroupChoice, ShareChange, ShareList } from "./model";

type AccountRequest = <T>(path: string, options?: RequestOptions) => Promise<RequestResult<T>>;
export type ShareWriteOptions = { key?: string; generation?: string; expectedRole?: PageRole | null };
export type InvitationResult = { shared: true } | { shared: false; invitation: PendingGuest; url: string; emailed: boolean };

function malformed(): never {
  throw new ConnectionError("malformed");
}

function string(value: unknown): string {
  return typeof value === "string" ? value : malformed();
}

function boolean(value: unknown): boolean {
  return typeof value === "boolean" ? value : malformed();
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : malformed();
}

function array<T>(value: unknown, read: (item: Record<string, unknown>) => T): T[] {
  return Array.isArray(value) ? value.map((item) => read(record(item))) : malformed();
}

function ancestor(value: unknown) {
  if (value === null) return null;
  const { id, title } = record(value);
  return { id: string(id), title: string(title) };
}

function pendingGuest({ id, email, role, expiresAt }: Record<string, unknown>): PendingGuest {
  if (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt))) return malformed();
  return { id: string(id), email: string(email), role: replyField(inviteGuestInput.shape.role.unwrap().safeParse(role)), expiresAt };
}

export function parseShareList(value: unknown): ShareList {
  const { shares, groupShares, pendingGuests, guestsAllowed, team } = record(value);
  const hint = parseShareTeam(team);
  return {
    ...(hint && { team: hint }),
    shares: array(shares, ({ userId, name, email, role, guest, inheritedFrom }) => ({
      userId: string(userId),
      name: string(name),
      email: string(email),
      role: replyField(sharePageInput.shape.role.safeParse(role)),
      guest: boolean(guest),
      inheritedFrom: ancestor(inheritedFrom),
    })),
    groupShares: array(groupShares, ({ groupId, name, memberCount, role, inheritedFrom }) => ({
      groupId: string(groupId),
      name: string(name),
      memberCount: count(memberCount),
      role: replyField(sharePageGroupInput.shape.role.safeParse(role)),
      inheritedFrom: ancestor(inheritedFrom),
    })),
    pendingGuests: array(pendingGuests, pendingGuest),
    guestsAllowed: boolean(guestsAllowed),
  };
}

function invitationResult(value: unknown): InvitationResult {
  const { shared, invitation, url, emailed } = record(value);
  if (shared === true) return { shared };
  if (shared !== false) return malformed();
  return { shared, invitation: pendingGuest(record(invitation)), url: string(url), emailed: boolean(emailed) };
}

function replyField<T>(value: { success: true; data: T } | { success: false }): T {
  return value.success ? value.data : malformed();
}

function input<T>(value: { success: true; data: T } | { success: false }): T {
  if (!value.success) throw new ConnectionError("invalid_request");
  return value.data;
}

export function sharingClient(request: AccountRequest) {
  async function json(path: string, options?: RequestOptions) {
    const response = await request<unknown>(path, options);
    // The operation-specific decoder rejects a missing body, including a 304.
    return "data" in response ? response.data : undefined;
  }

  async function write(path: string, options: RequestOptions) {
    if (record(await json(path, options)).ok !== true) return malformed();
  }

  return {
    async lookup(email: string, signal?: AbortSignal): Promise<{ id: string; name?: string } | undefined> {
      try {
        const { user } = record(await json(`/api/users/lookup?email=${encodeURIComponent(email)}`, { signal }));
        const { id, name } = record(user);
        if (typeof id !== "string" || !id) return malformed();
        return { id, name: typeof name === "string" ? name : undefined };
      } catch (error) {
        if (error instanceof ConnectionError && error.details.status === 404 && error.details.serverCode === "unknown_person") return;
        throw error;
      }
    },
    async read(pageId: string, signal?: AbortSignal) {
      return parseShareList(await json(`/api/pages/${encodeURIComponent(pageId)}/shares`, { signal }));
    },
    directory: (team: ShareTeam, signal: AbortSignal) => readTeamDirectory(request, team, signal),
    async groups(signal?: AbortSignal): Promise<GroupChoice[]> {
      const { groups } = record(await json("/api/groups", { signal }));
      return array(groups, ({ id, name, memberCount, mine }) => ({
        id: string(id),
        name: string(name),
        memberCount: count(memberCount),
        ...(typeof mine === "boolean" && { mine }),
      }));
    },
    async change(pageId: string, change: ShareChange, attempt?: ShareWriteOptions, signal?: AbortSignal): Promise<InvitationResult | undefined> {
      const page = `/api/pages/${encodeURIComponent(pageId)}`;
      const options = { signal, idempotencyKey: attempt?.key, generation: attempt?.generation };
      const expectation = attempt?.expectedRole === undefined ? undefined : { expectedRole: attempt.expectedRole };
      switch (change.kind) {
        case "person":
          await write(page + "/shares", {
            ...options,
            method: "PUT",
            body: { ...input(sharePageInput.safeParse({ userId: change.id, role: change.role })), ...expectation },
          });
          return;
        case "group":
          await write(page + "/group-shares", {
            ...options,
            method: "PUT",
            body: { ...input(sharePageGroupInput.safeParse({ groupId: change.id, role: change.role })), ...expectation },
          });
          return;
        case "invite":
          return invitationResult(
            await json(page + "/guests", { ...options, method: "POST", body: { ...input(inviteGuestInput.safeParse(change)), ...expectation } }),
          );
        case "removePerson":
          await write(page + "/shares/" + encodeURIComponent(change.id), { ...options, method: "DELETE", body: expectation });
          return;
        case "removeGroup":
          await write(page + "/group-shares/" + encodeURIComponent(change.id), { ...options, method: "DELETE", body: expectation });
          return;
        case "withdraw":
          await write(page + "/guests/" + encodeURIComponent(change.id), { ...options, method: "DELETE" });
      }
    },
  };
}

export type SharingClient = ReturnType<typeof sharingClient>;

/** Use the same authorization for the session check and the write. */
export async function sharingClientForSession(request: AccountRequest, sessionId: string, signal: AbortSignal) {
  await assertDirectorySession(request, sessionId, signal);
  return sharingClient(request);
}
