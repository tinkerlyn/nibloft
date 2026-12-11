import { createInvitationInput, type GuestInfo, type InvitationInfo, type MemberRole, type PublicUser } from "../../reuse/admin";
import { ConnectionError } from "../../connection/errors";
import { pinnedUrl } from "../../connection/urls";
import { readSecurityJson, type AccountRequest } from "../../security/request";

export type OperatorUser = Pick<PublicUser, "id" | "name" | "email" | "role" | "disabled">;
export type OperatorGuest = OperatorUser & Pick<GuestInfo, "pages">;
export type MembershipChange = { role?: MemberRole; disabled?: boolean };
export type InvitationDraft = { email?: string; role: MemberRole };

const users = "/api/admin/users";
const invitations = "/api/admin/invitations";
const target = (path: string, id: string) => path + "/" + encodeURIComponent(id);

export function peopleApi(request: AccountRequest) {
  return {
    accounts: async (signal: AbortSignal) => {
      const result = await readSecurityJson<{ users: OperatorUser[] }>(request, users, { signal });
      return result.users.filter(({ role }) => role !== "guest");
    },
    guests: async (signal: AbortSignal) => {
      const result = await readSecurityJson<{ guests: OperatorGuest[] }>(request, "/api/admin/guests", { signal });
      return result.guests;
    },
    invitations: async (signal: AbortSignal) => {
      const result = await readSecurityJson<{ invitations: InvitationInfo[] }>(request, invitations, { signal });
      // Only the pending summaries belong in the resource cache.
      return result.invitations.map(({ id, email, role, page, expiresAt, usedAt, createdAt }) => ({ id, email, role, page, expiresAt, usedAt, createdAt }));
    },
    change: (id: string, { role, disabled }: MembershipChange, signal: AbortSignal, beforeSend: () => void) =>
      readSecurityJson<{ user: OperatorUser }>(request, target(users, id), { method: "PATCH", body: { role, disabled }, signal, beforeSend }),
    invite: async (draft: InvitationDraft, issuer: string, signal: AbortSignal, beforeSend: () => void) => {
      const result = await readSecurityJson<{ url: string; emailed: boolean }>(request, invitations, {
        method: "POST",
        body: createInvitationInput.parse(draft),
        signal,
        beforeSend,
      });
      try {
        const url = pinnedUrl(issuer, result.url, true);
        const prefix = new URL(issuer).pathname.replace(/\/$/, "") + "/invite/";
        if (!url.pathname.startsWith(prefix) || !/^[\w-]+$/.test(url.pathname.slice(prefix.length)) || url.search) throw new Error();
        return { url: url.href, emailed: result.emailed === true };
      } catch {
        throw new ConnectionError("malformed", { status: 200 });
      }
    },
    withdraw: (id: string, signal: AbortSignal, beforeSend: () => void) => request(target(invitations, id), { method: "DELETE", signal, beforeSend }),
  };
}

/** The server checks another active admin first, then the current account. Use the same order. */
export function membershipBlock(
  accounts: readonly OperatorUser[],
  account: OperatorUser,
  self: string,
  change: MembershipChange,
): "error.lastAdmin" | "error.selfDisable" | undefined {
  const losingAdmin = account.role === "admin" && (change.role === "member" || change.disabled === true);
  if (losingAdmin && !accounts.some(({ id, role, disabled }) => id !== account.id && role === "admin" && !disabled)) return "error.lastAdmin";
  if (account.id === self && change.disabled === true) return "error.selfDisable";
}

export function membershipObserved(accounts: readonly OperatorUser[], id: string, change: MembershipChange) {
  return accounts.some(
    (account) =>
      account.id === id &&
      (change.role === undefined || account.role === change.role) &&
      (change.disabled === undefined || account.disabled === change.disabled),
  );
}
