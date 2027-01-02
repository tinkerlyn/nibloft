import { mergeDirectoryEntries, useGrantDirectory, useTeamSessionScope } from "../team-workspaces/queries";
import type { ShareTeam } from "../team-workspaces/client";
import { teamWorkspaceText } from "../team-workspaces/messages";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Globe, UserPlus, Users, X } from "lucide-react";
import {
  GUEST_PAGE_ROLES,
  intlLocale,
  PAGE_ROLES,
  type GuestPageRole,
  type PageDetail,
  type PageGroupShare,
  type PageRole,
  type PageShare,
  type PendingGuest,
  type DatabaseData,
  type PublicLinkInfo,
  type PublicLinkProtectionInput,
  atLeast,
} from "@nibloft/shared";
import type { ItemsShared, SharedThrough } from "@nibloft/shared/project-sharing";
import { dbKey, rememberedView } from "../database/hooks";
import { LinkProtection } from "./LinkProtection";
import { PublishedViews } from "./PublishedViews";
import { PersonChooser, pickedGroup } from "./PersonChooser";
import { canGive, canGiveItems, ItemsAlong, ManyProjects, ThroughProject } from "./ProjectSharing";
import { useWorkspacePolicy } from "../lib/client-policy";
import { api } from "../lib/api";
import { useGroups, useUserDirectory } from "../lib/queries";
import { useSession } from "../lib/session";
import { pageRoleLabel } from "../lib/labels";
import { Button, CancelButton, ErrorText, Field, Modal, Select } from "./ui";
import { t } from "@nibloft/shared";
import { copyText } from "../lib/browser";
import { captureContentAccess } from "../lib/content-access";

const ROLES_DESC = [...PAGE_ROLES].reverse();
/** A guest can't manage a page: no "Full access" for them. */
const GUEST_ROLES_DESC = [...GUEST_PAGE_ROLES].reverse();

interface SharesResponse {
  shares: PageShare[];
  groupShares: PageGroupShare[];
  /** Others have access through pages above that this person can't open. */
  othersAbove?: true;
  /** The items that come along with this project, or don't. */
  itemsShared?: ItemsShared[];
  /** Who has this item by its project. */
  through?: SharedThrough;
  /** Some may have it by its project, and this person can't open the projects. */
  others?: true;
  pendingGuests: PendingGuest[];
  guestsAllowed: boolean;
  team?: ShareTeam;
}

export function ShareDialog({ page, onClose }: { page: PageDetail; onClose: () => void }) {
  const scope = useTeamSessionScope();
  return <ScopedShareDialog key={JSON.stringify([scope, page.id, page.workspaceId])} page={page} onClose={onClose} scope={scope} />;
}

function ScopedShareDialog({ page, onClose, scope }: { page: PageDetail; onClose: () => void; scope: string }) {
  const { user: me } = useSession();
  const allowed = captureContentAccess(page.id, page.workspaceId);
  const qc = useQueryClient();
  const sharing = useQuery({
    queryKey: ["shares", page.id, scope],
    queryFn: ({ signal }) => api<SharesResponse>(`/pages/${page.id}/shares`, { signal }),
    enabled: !!me,
    refetchOnMount: "always",
    retry: false,
    gcTime: 0,
  });
  const shareData = sharing.isSuccess ? sharing.data : undefined;
  const canShare = page.role === "full" && !!shareData;
  const grant = useGrantDirectory(page.workspaceId, "shares", page.id, shareData?.team, canShare);
  const grantScope = JSON.stringify([grant.team, grant.instance, grant.directoryVersion, sharing.dataUpdatedAt]);
  const directory = useUserDirectory(grant.instance);
  const groups = useGroups(grant.instance && me?.role !== "guest");
  const policy = useWorkspacePolicy(page.workspaceId);
  const linksOff = policy?.features.publicLinks === false;
  const guestsOff = policy?.features.guests === false || shareData?.guestsAllowed === false;
  const shares = shareData?.shares;
  const linkKey = ["public-link", page.id, scope] as const;
  const link = useQuery({
    queryKey: linkKey,
    queryFn: async ({ signal }) => (await api<{ link: PublicLinkInfo | null }>(`/pages/${page.id}/public-link`, { signal })).link,
    enabled: !!me,
    refetchOnMount: "always",
    gcTime: 0,
  });
  // What was read stays while it is read again; a refusal takes it away.
  const linkData = link.isSuccess ? link.data : null;
  /** The link as a change to it answered, which a read still on its way must not undo. */
  const showLink = async (next: PublicLinkInfo | null) => {
    await qc.cancelQueries({ queryKey: linkKey });
    qc.setQueryData(linkKey, next);
  };
  const [picked, setPicked] = useState<{ scope: string; userId: string }>();
  const newUser = picked?.scope === grantScope ? picked.userId : "";
  const setNewUser = (userId: string) => setPicked({ scope: grantScope, userId });
  const [newRole, setNewRole] = useState<PageRole>("viewer");
  const [copied, setCopied] = useState(false);

  const invalidate = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ["shares", page.id] }),
      // Someone new to them can be mentioned from now on.
      qc.invalidateQueries({ queryKey: ["users"] }),
    ]);

  const setShare = useMutation({
    // "group:<id>" picked: the page is shared with the group.
    mutationFn: (v: { userId: string; role: PageRole }) => {
      const groupId = pickedGroup(v.userId);
      return groupId
        ? api(`/pages/${page.id}/group-shares`, { method: "PUT", body: { groupId, role: v.role } })
        : api(`/pages/${page.id}/shares`, { method: "PUT", body: v });
    },
    onSuccess: () => {
      setNewUser("");
      return invalidate();
    },
  });
  const removeShare = useMutation({
    mutationFn: (userId: string) => api(`/pages/${page.id}/shares/${userId}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });
  const setGroupShare = useMutation({
    mutationFn: (v: { groupId: string; role: PageRole }) => api(`/pages/${page.id}/group-shares`, { method: "PUT", body: v }),
    onSuccess: invalidate,
  });
  const removeGroupShare = useMutation({
    mutationFn: (groupId: string) => api(`/pages/${page.id}/group-shares/${groupId}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });
  const setLink = useMutation({
    mutationFn: (includeSubpages: boolean) =>
      api<{ link: PublicLinkInfo }>(`/pages/${page.id}/public-link`, { method: "PUT", body: { includeSubpages, ...(!linkData && viewOnScreen()) } }),
    onSuccess: (res) => Promise.all([showLink(res.link), refreshBadges()]),
  });
  /** A database is first published as the view being looked at. */
  const viewOnScreen = () => {
    const views = qc.getQueryData<DatabaseData>(dbKey(page.id))?.views;
    const shown = views?.find((v) => v.id === rememberedView(page.id)) ?? views?.[0];
    return shown && { views: { [page.id]: [shown.id] } };
  };
  // The databases say which of their views are public.
  const refreshBadges = () => qc.invalidateQueries({ queryKey: ["database"] });
  const publish = useMutation({
    mutationFn: (body: { wholeDatabases?: boolean; views?: Record<string, string[]> }) =>
      api<{ link: PublicLinkInfo }>(`/pages/${page.id}/public-link`, { method: "PUT", body }),
    onSuccess: (res) => Promise.all([showLink(res.link), refreshBadges()]),
  });
  const protect = async (input: PublicLinkProtectionInput) => {
    const res = await api<{ link: PublicLinkInfo }>(`/pages/${page.id}/public-link`, { method: "PUT", body: input });
    await showLink(res.link);
  };
  const removeGuest = useMutation({
    mutationFn: (invitationId: string) => api(`/pages/${page.id}/guests/${invitationId}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });
  const removeLink = useMutation({ mutationFn: () => api(`/pages/${page.id}/public-link`, { method: "DELETE" }), onSuccess: () => Promise.all([showLink(null), refreshBadges()]) });

  const sharedIds = new Set(shares?.filter((s) => !s.inheritedFrom).map((s) => s.userId));
  const candidates = mergeDirectoryEntries(grant.instance ? directory.data ?? [] : [], grant.directory?.members)
    .filter((u) => u.id !== me?.id && !sharedIds.has(u.id));
  const sharedGroups = new Set(shareData?.groupShares.filter((g) => !g.inheritedFrom).map((g) => g.groupId));
  const groupCandidates = mergeDirectoryEntries(grant.instance ? groups.data ?? [] : [], grant.directory?.groups).filter((g) => !sharedGroups.has(g.id));
  const groupShares = shareData?.groupShares ?? [];
  const items = shareData?.itemsShared ?? [];
  /** The roles this person can give here, and those below one that is given already. */
  const rolesToGive = <R extends PageRole>(roles: R[], had?: PageRole) => roles.filter((role) => canGive(items, role) || atLeast(had, role));
  const pickerReady = grant.instance || !!grant.directory;

  return (
    <Modal title={t("share.title")} onClose={onClose} wide>
      <section className="space-y-3">
        {canShare && items.length > 0 && <ItemsAlong pageId={page.id} items={items} />}
        {!canGiveItems(items) ? null : pickerReady ? <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (newUser && !setShare.isPending && !sharing.isFetching) setShare.mutate({ userId: newUser, role: newRole });
          }}
        >
          <PersonChooser key={grantScope} lookup={grant.instance ? undefined : null} candidates={candidates} groups={groupCandidates} value={newUser} onChange={setNewUser} placeholder={t("share.choosePerson")} />
          <Select value={newRole} onChange={(e) => setNewRole(e.target.value as PageRole)} aria-label={t("share.access")}>
            {rolesToGive(ROLES_DESC).map((r) => (
              <option key={r} value={r}>
                {pageRoleLabel(r)}
              </option>
            ))}
          </Select>
          <Button type="submit" disabled={!newUser || setShare.isPending || sharing.isFetching}>
            {t("share.invite")}
          </Button>
        </form> : <p role="status" className="text-sm text-neutral-500">
          {sharing.isFetching || grant.loading ? t("common.loading") : teamWorkspaceText("pageLookupUnavailable")}
        </p>}
        <ErrorText error={sharing.error ?? setShare.error ?? removeShare.error ?? setGroupShare.error ?? removeGroupShare.error} />

        <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
          {groupShares.map((g) => (
            <li key={`group:${g.groupId}`} className="flex items-center justify-between gap-2 py-2 text-sm" data-group-share={g.name}>
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
                  <Users size={15} />
                </span>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 truncate font-medium">
                    {g.name}
                    <GroupBadge />
                  </div>
                  <div className="truncate text-xs text-neutral-500">
                    {t("group.memberCount", { count: g.memberCount })}
                    {g.inheritedFrom && <> · {t("share.inheritedFrom", { title: g.inheritedFrom.title || t("common.untitled") })}</>}
                  </div>
                </div>
              </div>
              {g.inheritedFrom || !canShare ? (
                <span className="text-neutral-500">{pageRoleLabel(g.role)}</span>
              ) : (
                <div className="flex items-center gap-1">
                  <Select
                    value={g.role}
                    onChange={(e) => setGroupShare.mutate({ groupId: g.groupId, role: e.target.value as PageRole })}
                    aria-label={t("share.groupAccessOf", { name: g.name })}
                  >
                    {rolesToGive(ROLES_DESC, g.role).map((r) => (
                      <option key={r} value={r}>
                        {pageRoleLabel(r)}
                      </option>
                    ))}
                  </Select>
                  <Button variant="ghost" onClick={() => removeGroupShare.mutate(g.groupId)} title={t("share.removeAccess")}>
                    <X size={16} />
                  </Button>
                </div>
              )}
            </li>
          ))}
          {shares?.map((s) => (
            <li key={s.userId} className="flex items-center justify-between gap-2 py-2 text-sm">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 truncate font-medium">
                  {s.name}
                  {s.guest && <GuestBadge />}
                </div>
                <div className="truncate text-xs text-neutral-500">
                  {s.email}
                  {s.inheritedFrom && <> · {t("share.inheritedFrom", { title: s.inheritedFrom.title || t("common.untitled") })}</>}
                </div>
              </div>
              {s.inheritedFrom || !canShare ? (
                <span className="text-neutral-500">{pageRoleLabel(s.role)}</span>
              ) : (
                <div className="flex items-center gap-1">
                  <Select value={s.role} disabled={s.guest && guestsOff} onChange={(e) => setShare.mutate({ userId: s.userId, role: e.target.value as PageRole })} aria-label={t("share.accessOf", { name: s.name })}>
                    {rolesToGive(s.guest ? GUEST_ROLES_DESC : ROLES_DESC, s.role).map((r) => (
                      <option key={r} value={r}>
                        {pageRoleLabel(r)}
                      </option>
                    ))}
                  </Select>
                  <Button variant="ghost" onClick={() => removeShare.mutate(s.userId)} title={t("share.removeAccess")}>
                    <X size={16} />
                  </Button>
                </div>
              )}
            </li>
          ))}
          {shareData?.pendingGuests.map((g) => (
            <li key={g.id} className="flex items-center justify-between gap-2 py-2 text-sm" data-pending-guest>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 truncate font-medium">
                  {g.email}
                  <GuestBadge />
                </div>
                <div className="truncate text-xs text-neutral-500">
                  {t("guest.pending", { date: new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium" }).format(new Date(g.expiresAt)) })}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <span className="text-neutral-500">{pageRoleLabel(g.role)}</span>
                {canShare && <Button variant="ghost" onClick={() => removeGuest.mutate(g.id)} title={t("guest.cancelInvitation")} aria-label={t("guest.cancelInvitation")}>
                  <X size={16} />
                </Button>}
              </div>
            </li>
          ))}
          {shareData?.through && <ThroughProject through={shareData.through} badges={{ group: <GroupBadge />, guest: <GuestBadge /> }} onClose={onClose} />}
          {shareData?.others && <li className="py-2 text-sm text-neutral-500">{t("projectShare.othersMay")}</li>}
          {shareData?.othersAbove && <li className="py-2 text-sm text-neutral-500">{t("share.othersAbove")}</li>}
          {shares?.length === 0 && !groupShares.length && !shareData?.pendingGuests.length && !shareData?.othersAbove && !shareData?.through && !shareData?.others && <li className="py-2 text-sm text-neutral-500">{t("share.nobody")}</li>}
        </ul>
        <ManyProjects names={[...groupShares, ...(shares ?? [])].filter((s) => s.manyProjects).map((s) => s.name)} />
        {canShare && me?.role !== "guest" && canGiveItems(items) && (
          <>
            {guestsOff && <p className="text-sm text-neutral-500">{t("policy.guestsOff")}</p>}
            <InviteGuest withItems={items.some(({ follows }) => follows)} roles={rolesToGive(GUEST_ROLES_DESC)} pageId={page.id} blocked={guestsOff} allowed={allowed} onInvited={invalidate} />
          </>
        )}
      </section>

      <section className="mt-5 border-t border-neutral-200 pt-4 dark:border-neutral-800">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Globe size={16} /> {t("share.publicLink")}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" aria-label={t("share.enableLink")} checked={!!linkData} disabled={!link.isSuccess || link.isFetching || setLink.isPending || removeLink.isPending || (!linkData && linksOff)} onChange={(e) => (e.target.checked ? setLink.mutate(true) : removeLink.mutate())} />
            {!linkData ? t("plugins.disabled") : linksOff ? t("share.paused") : t("plugins.enabled")}
          </label>
        </div>
        {linksOff ? (
          <div className="mt-1 space-y-1 text-sm text-neutral-500">
            <p>{t("policy.publicLinksOff")}</p>
            {linkData && <p>{t("share.linkPaused")}</p>}
          </div>
        ) : (
          <ErrorText error={setLink.error} />
        )}
        <ErrorText error={removeLink.error} />
        {linkData && !linksOff && (
          <div className="mt-3 space-y-2">
            <div
              className={`flex items-center gap-2 rounded-md bg-neutral-100 p-2 text-sm dark:bg-neutral-800 ${linkData.expired ? "opacity-50" : ""}`}
              data-public-link-url
            >
              <code className={`flex-1 break-all ${linkData.expired ? "line-through" : ""}`}>{linkData.url}</code>
              <Button
                variant="ghost"
                onClick={async () => {
                  setCopied(await copyText(linkData.url, allowed));
                }}
                title={t("common.copy")}
              >
                <Copy size={16} /> {copied ? t("common.copied") : ""}
              </Button>
            </div>
            <label className="flex items-center gap-2 text-sm text-neutral-600 dark:text-neutral-400">
              <input type="checkbox" checked={linkData.includeSubpages} onChange={(e) => setLink.mutate(e.target.checked)} />
              {t("share.includeSubpages")}
            </label>
            {linkData.databases.length > 0 && <PublishedViews link={linkData} pending={publish.isPending} onChange={(change) => publish.mutate(change)} />}
            <ErrorText error={publish.error} />
            <LinkProtection value={linkData} onChange={protect} />
            <p className="text-xs text-neutral-500">{t("share.publicHelp")}</p>
          </div>
        )}
      </section>

      <div className="mt-5 flex justify-end">
        <CancelButton onClose={onClose} label={t("common.close")} />
      </div>
    </Modal>
  );
}

function GroupBadge() {
  return (
    <span className="shrink-0 rounded bg-blue-100 px-1.5 py-0.5 text-[11px] font-medium text-blue-800 dark:bg-blue-900/40 dark:text-blue-300" data-group-badge>
      {t("group.badge")}
    </span>
  );
}

function GuestBadge() {
  return (
    <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300" data-guest-badge>
      {t("guest.badge")}
    </span>
  );
}

/** "Invite a guest": someone from outside, by e-mail, who will only see this page (and its subpages), and the items of a project. */
function InviteGuest({ withItems, roles, pageId, blocked, allowed, onInvited }: { withItems: boolean; roles: GuestPageRole[]; pageId: string; blocked: boolean; allowed: () => boolean; onInvited: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<GuestPageRole>("viewer");
  const [result, setResult] = useState<{ email: string; shared: boolean; emailed: boolean; url?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const invite = useMutation({
    mutationFn: () => api<{ shared: boolean; emailed?: boolean; url?: string }>(`/pages/${pageId}/guests`, { method: "POST", body: { email, role } }),
    onSuccess: (res) => {
      setResult({ email, shared: res.shared, emailed: !!res.emailed, url: res.url });
      setEmail("");
      setCopied(false);
      return onInvited();
    },
  });

  if (!open) {
    if (blocked) return null;
    return (
      <Button variant="ghost" onClick={() => setOpen(true)} data-invite-guest>
        <UserPlus size={16} /> {t("guest.invite")}
      </Button>
    );
  }
  return (
    <div className="space-y-2 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800" data-invite-guest-form>
      <div className="flex items-center gap-2 text-sm font-medium">
        <UserPlus size={16} /> {t("guest.invite")}
      </div>
      <p className="text-xs text-neutral-500">{t(withItems ? "guest.inviteHelpProject" : "guest.inviteHelp")}</p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!blocked && allowed()) invite.mutate();
        }}
      >
        <div className="min-w-48 flex-1">
          <Field label={t("auth.email")} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t("guest.emailPlaceholder")} required autoFocus />
        </div>
        <Select value={role} onChange={(e) => setRole(e.target.value as GuestPageRole)} aria-label={t("share.access")}>
          {roles.map((r) => (
            <option key={r} value={r}>
              {pageRoleLabel(r)}
            </option>
          ))}
        </Select>
        <Button type="submit" disabled={blocked || invite.isPending || !email}>
          {t("guest.send")}
        </Button>
      </form>
      <ErrorText error={invite.error} />
      {result && (
        <div className="space-y-2 text-sm" data-guest-result>
          <p className="text-green-700 dark:text-green-400">
            ✓ {result.shared ? t("guest.alreadyMember", { email: result.email }) : result.emailed ? t("guest.emailed", { email: result.email }) : t("guest.linkReady")}
          </p>
          {result.url && (
            <div className="flex items-center gap-2 rounded-md bg-neutral-100 p-2 dark:bg-neutral-800">
              <code className="flex-1 break-all text-xs">{result.url}</code>
              <Button variant="ghost" onClick={async () => setCopied(await copyText(result.url!, allowed))} title={t("common.copy")}>
                <Copy size={16} /> {copied ? t("common.copied") : ""}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
