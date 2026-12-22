import {
  atLeast,
  GUEST_PAGE_ROLES,
  inviteGuestInput,
  PAGE_ROLES,
  type GroupSummary,
  type PageGroupShare,
  type PageRole,
  type PageShare,
  type PendingGuest,
} from "../reuse/sharing";
import type { DirectoryEntry, ShareTeam } from "../teams/directory";

export type ShareList = {
  team?: ShareTeam;
  shares: PageShare[];
  groupShares: PageGroupShare[];
  pendingGuests: PendingGuest[];
  guestsAllowed: boolean;
};

export type GroupChoice = DirectoryEntry & Partial<Pick<GroupSummary, "memberCount" | "mine">>;
export type SharingPermission = { role?: PageRole; guest: boolean; online: boolean };
export type ShareChange =
  | { kind: "person"; id: string; role: PageRole }
  | { kind: "removePerson"; id: string }
  | { kind: "group"; id: string; role: PageRole }
  | { kind: "removeGroup"; id: string }
  | { kind: "invite"; email: string; role: PageRole; replaceInvitationId?: string }
  | { kind: "withdraw"; id: string };

export const pageRoles = [...PAGE_ROLES].reverse();
export const guestRoles = [...GUEST_PAGE_ROLES].reverse();
export const guestRoleForMenu = (id: string) => guestRoles.find((role) => role === id);
export const emailAddress = inviteGuestInput.shape.email;
export const emailRoles = (lookup: boolean | undefined): readonly PageRole[] => (lookup ? pageRoles : guestRoles);

/** Labels match apps/web/src/lib/labels.ts. */
export const roleLabel = {
  full: "role.page.full",
  editor: "role.page.editor",
  commenter: "role.page.commenter",
  viewer: "role.page.viewer",
} as const;

export const supportsSharing = (operations: { sharing?: { grants?: boolean } } | undefined) => operations?.sharing?.grants === true;
export const canReadShares = (role: SharingPermission["role"]) => atLeast(role, "viewer");
export const canManageShares = ({ role, guest }: Pick<SharingPermission, "role" | "guest">) => role === "full" && !guest;

export function pageShareDestination(role: SharingPermission["role"], guest: boolean, grants: boolean) {
  if (!canReadShares(role)) return;
  return grants && canManageShares({ role, guest }) ? "private" : "link";
}

export function visibleShares(list: ShareList, permission: SharingPermission): ShareList {
  if (!canReadShares(permission.role)) return { shares: [], groupShares: [], pendingGuests: [], guestsAllowed: false };
  return {
    shares: list.shares,
    groupShares: permission.guest ? [] : list.groupShares,
    pendingGuests: canManageShares(permission) ? list.pendingGuests : [],
    guestsAllowed: list.guestsAllowed,
    ...(list.team && canManageShares(permission) && { team: list.team }),
  };
}

/** Matches the server's write permissions and the ShareDialog's closest-grant display. */
export function sharingModel(list: ShareList, groups: readonly GroupChoice[], permission: SharingPermission, emailLookup = false) {
  const visible = visibleShares(list, permission);
  const manage = canManageShares(permission);
  const writable = manage && permission.online;
  const directGroups = new Set(visible.groupShares.filter((grant) => !grant.inheritedFrom).map((grant) => grant.groupId));
  return {
    manage,
    writable,
    invite: manage && (visible.guestsAllowed || emailLookup),
    groups: visible.groupShares.map((grant) => ({ grant, editable: manage && !grant.inheritedFrom, roles: pageRoles })),
    people: visible.shares.map((grant) => ({ grant, editable: manage && !grant.inheritedFrom, roles: grant.guest ? guestRoles : pageRoles })),
    pending: visible.pendingGuests,
    candidates: manage ? groups.filter(({ id }) => !directGroups.has(id)) : [],
  };
}

export function allowsChange(
  change: ShareChange,
  list: ShareList,
  groups: readonly GroupChoice[],
  permission: SharingPermission,
  emailLookup = false,
  members: readonly DirectoryEntry[] = [],
) {
  const model = sharingModel(list, groups, permission, emailLookup);
  if (!model.writable) return false;
  switch (change.kind) {
    case "person":
    case "removePerson": {
      const direct = model.people.find(({ grant, editable }) => editable && grant.userId === change.id);
      if (change.kind === "removePerson") return !!direct;
      return direct ? direct.roles.some((role) => role === change.role) : members.some(({ id }) => id === change.id);
    }
    case "group":
      return model.groups.some(({ grant, editable }) => editable && grant.groupId === change.id) || model.candidates.some(({ id }) => id === change.id);
    case "removeGroup":
      return model.groups.some(({ grant, editable }) => editable && grant.groupId === change.id);
    case "invite":
      return model.invite && emailRoles(emailLookup).includes(change.role);
    case "withdraw":
      return model.pending.some(({ id }) => id === change.id);
  }
}

export function directShareForEmail(list: ShareList, email: string) {
  const normalized = email.trim().toLowerCase();
  return list.shares.find((grant) => !grant.inheritedFrom && grant.email.toLowerCase() === normalized);
}

export function pendingInvitationForEmail(list: ShareList, email: string) {
  const normalized = email.trim().toLowerCase();
  return list.pendingGuests.find((grant) => grant.email.toLowerCase() === normalized);
}

export function shareRecipient(change: ShareChange, list: ShareList, groups: readonly GroupChoice[], members: readonly DirectoryEntry[] = []) {
  switch (change.kind) {
    case "invite":
      return change.email.trim();
    case "person":
    case "removePerson": {
      const person = list.shares.find(({ userId }) => userId === change.id);
      return person?.name || person?.email || members.find(({ id }) => id === change.id)?.name || change.id;
    }
    case "group":
    case "removeGroup":
      return list.groupShares.find(({ groupId }) => groupId === change.id)?.name || groups.find(({ id }) => id === change.id)?.name || change.id;
    case "withdraw":
      return list.pendingGuests.find(({ id }) => id === change.id)?.email || change.id;
  }
}

export function expectedDirectRole(change: ShareChange, list: ShareList): PageRole | null | undefined {
  switch (change.kind) {
    case "person":
    case "removePerson":
      return list.shares.find((grant) => !grant.inheritedFrom && grant.userId === change.id)?.role ?? null;
    case "group":
    case "removeGroup":
      return list.groupShares.find((grant) => !grant.inheritedFrom && grant.groupId === change.id)?.role ?? null;
    case "invite":
      return null;
  }
}

export function changesOwnShare(change: ShareChange, ownId: string, list: ShareList, groups: readonly GroupChoice[]) {
  if (change.kind === "person" || change.kind === "removePerson") {
    return (
      change.id === ownId &&
      list.shares.some((grant) => grant.userId === ownId && grant.role === "full") &&
      (change.kind === "removePerson" || change.role !== "full")
    );
  }
  if (change.kind === "group" || change.kind === "removeGroup") {
    const current = list.groupShares.find((grant) => grant.groupId === change.id && !grant.inheritedFrom);
    const mine = groups.find(({ id }) => id === change.id)?.mine;
    return current?.role === "full" && mine !== false && (change.kind === "removeGroup" || change.role !== "full");
  }
  return false;
}

export function needsShareConfirmation(change: ShareChange, ownId: string, list: ShareList, groups: readonly GroupChoice[] = []) {
  return change.kind === "removePerson" || change.kind === "removeGroup" || change.kind === "withdraw" || changesOwnShare(change, ownId, list, groups);
}

/** Compare a read after an interrupted write with what was visible before it was sent. */
export function changeTarget(change: ShareChange, list: ShareList): string | undefined {
  switch (change.kind) {
    case "invite": {
      const pending = pendingInvitationForEmail(list, change.email);
      const direct = directShareForEmail(list, change.email);
      return pending ? pending.id : direct?.role;
    }
    case "withdraw":
      return list.pendingGuests.find(({ id }) => id === change.id)?.id;
    case "person":
    case "removePerson":
    case "group":
    case "removeGroup":
      return expectedDirectRole(change, list) ?? undefined;
  }
}
