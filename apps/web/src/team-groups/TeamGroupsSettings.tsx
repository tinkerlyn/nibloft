import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { t, type PublicUser } from "@nibloft/shared";
import { Button, Field, Modal, Select } from "../components/ui";
import { useRetryWaiting } from "../components/useRetryWaiting";
import { ApiError, useOnline } from "../lib/api";
import { refreshGrantAccess } from "../lib/live";
import { authorizationGeneration } from "../lib/offline-authorization";
import { sessionChanging, sessionStamp } from "../lib/session-change";
import { teamLabel, type Team } from "../team-workspaces/client";
import { changeTeamGroup, readTeamGroups, teamGroupsKey, UnconfirmedGroupChange, type GroupChange, type TeamGroup } from "./client";

type DestructiveChange = Extract<GroupChange, { kind: "delete" | "remove" }>;
type Review = { change: DestructiveChange; etag: string; group: TeamGroup; memberName?: string };

export function TeamGroupsSettings({ accountId, teams, scope }: { accountId: string; teams: Team[]; scope: string }) {
  const [selected, setSelected] = useState("");
  const team = teams.find(({ id }) => id === selected) ?? teams[0];
  return (
    <section className="max-w-2xl space-y-4">
      <h2 className="text-lg font-semibold">{t("teamGroups.title")}</h2>
      <label className="block space-y-1 text-sm font-medium">
        <span>{t("teamGroups.team")}</span>
        <Select className="w-full" value={team?.id ?? ""} onChange={(event) => setSelected(event.target.value)}>
          {teams.map((choice) => (
            <option key={choice.id} value={choice.id}>
              {teamLabel(choice, teams)}
            </option>
          ))}
        </Select>
      </label>
      {team && <GroupManager key={JSON.stringify([scope, team.id, team.role])} accountId={accountId} teamId={team.id} scope={scope} />}
    </section>
  );
}

function GroupManager({ accountId, teamId, scope }: { accountId: string; teamId: string; scope: string }) {
  const qc = useQueryClient();
  const online = useOnline();
  const pending = useRef<AbortController | null>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<"saved" | Error>();
  const [draft, setDraft] = useState("");
  const [groupId, setGroupId] = useState("");
  const [review, setReview] = useState<Review>();
  const query = useQuery({
    queryKey: [...teamGroupsKey, scope, teamId],
    queryFn: ({ signal }) => readTeamGroups(accountId, teamId, signal),
    enabled: !sessionChanging(),
    networkMode: "always",
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    retry: false,
    gcTime: 0,
  });
  const snapshot = online && !sessionChanging() && query.isSuccess ? query.data : undefined;
  const group = snapshot?.groups.find(({ id }) => id === groupId) ?? snapshot?.groups[0];
  const waiting = useRetryWaiting(
    Math.max(query.error instanceof ApiError ? (query.error.retryAt ?? 0) : 0, outcome instanceof ApiError ? (outcome.retryAt ?? 0) : 0),
  );
  const ready = !!snapshot && !query.isFetching && !saving && !waiting;
  const staleReview = !!review && review.etag !== snapshot?.etag;

  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    [],
  );

  useEffect(() => {
    if (outcome) statusRef.current?.focus();
  }, [outcome]);

  async function save(change: GroupChange, etag = snapshot?.etag) {
    if (!ready || !etag || etag !== snapshot?.etag || pending.current || sessionChanging()) return;
    const controller = new AbortController();
    const stamp = sessionStamp();
    const generation = authorizationGeneration();
    const origin = location.origin;
    const stillCurrent = () =>
      stamp === sessionStamp() &&
      generation === authorizationGeneration() &&
      origin === location.origin &&
      !sessionChanging() &&
      qc.getQueryData<PublicUser | null>(["me"])?.id === accountId;
    pending.current = controller;
    setSaving(true);
    setOutcome(undefined);
    setReview(undefined);
    const active = () => pending.current === controller && stillCurrent();
    try {
      await changeTeamGroup(accountId, teamId, etag, change, controller.signal);
      if (active()) {
        setOutcome("saved");
        if (change.kind === "create") setDraft("");
      }
      if (stillCurrent()) await refreshGrantAccess(qc);
    } catch (error) {
      const problem = error instanceof Error ? error : new Error();
      if (active()) setOutcome(problem);
      if (stillCurrent() && needsRefresh(problem)) await refreshGrantAccess(qc);
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setSaving(false);
      }
    }
  }

  return (
    <>
      <Button type="button" variant="ghost" disabled={query.isFetching || saving || waiting} onClick={() => void query.refetch()}>
        {t("teamGroups.refresh")}
      </Button>
      <div role="status" ref={statusRef} tabIndex={-1} className="space-y-1 text-sm text-neutral-600 dark:text-neutral-400">
        {!online && <p>{t("offline.unavailable")}</p>}
        {query.isFetching && <p>{t("common.loading")}</p>}
        {outcome && <p>{outcome === "saved" ? t("common.saved") : groupErrorMessage(outcome)}</p>}
        {query.error && online && <p>{groupErrorMessage(query.error)}</p>}
      </div>
      {snapshot && (
        <>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.trim()) void save({ kind: "create", name: draft });
            }}
          >
            <div className="min-w-40 flex-1">
              <Field label={t("group.name")} value={draft} maxLength={100} required onChange={(event) => setDraft(event.target.value)} />
            </div>
            <Button type="submit" disabled={!ready || !draft.trim()}>
              {t("group.create")}
            </Button>
          </form>
          {group ? (
            <div className="space-y-3 border-t border-neutral-200 pt-4 dark:border-neutral-700">
              <label className="block space-y-1 text-sm font-medium">
                <span>{t("teamGroups.group")}</span>
                <Select className="w-full" value={group.id} onChange={(event) => setGroupId(event.target.value)}>
                  {snapshot.groups.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </Select>
              </label>
              <GroupEditor
                key={JSON.stringify([group.id, snapshot.etag])}
                group={group}
                members={snapshot.members}
                ready={ready}
                save={(change) => void save(change)}
                review={(change, memberName) => setReview({ change, memberName, etag: snapshot.etag, group })}
              />
            </div>
          ) : (
            <p className="text-sm">{t("group.empty")}</p>
          )}
        </>
      )}
      {review && snapshot && (
        <Modal title={t("teamGroups.review")} trapFocus onClose={() => setReview(undefined)}>
          <div className="space-y-3 text-sm">
            <p>
              {review.change.kind === "delete"
                ? t("teamGroups.deleteHelp", { name: review.group.name })
                : t("teamGroups.removeHelp", { name: review.memberName ?? "", group: review.group.name })}
            </p>
            {review.change.kind === "delete" && <p>{t("group.memberCount", { count: review.group.memberIds.length })}</p>}
            {staleReview && <p role="status">{t("teamGroups.stale")}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setReview(undefined)}>
                {t("common.cancel")}
              </Button>
              <Button type="button" variant="danger" disabled={!ready || staleReview} onClick={() => void save(review.change, review.etag)}>
                {t(review.change.kind === "delete" ? "group.delete" : "group.removeMember")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

function GroupEditor({
  group,
  members,
  ready,
  save,
  review,
}: {
  group: TeamGroup;
  members: { id: string; name: string }[];
  ready: boolean;
  save: (change: GroupChange) => void;
  review: (change: DestructiveChange, memberName?: string) => void;
}) {
  const [name, setName] = useState(group.name);
  const [memberId, setMemberId] = useState("");
  const eligible = members.filter(({ id }) => !group.memberIds.includes(id));
  const recipient = eligible.find(({ id }) => id === memberId);
  const nameCounts = new Map<string, number>();
  for (const { name } of members) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  const memberNames = new Map(members.map(({ id, name }) => [id, nameCounts.get(name)! > 1 ? `${name} (${id})` : name]));
  return (
    <>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim() && name.trim() !== group.name) save({ kind: "rename", groupId: group.id, name });
        }}
      >
        <div className="min-w-40 flex-1">
          <Field label={t("group.name")} value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required />
        </div>
        <Button type="submit" disabled={!ready || !name.trim() || name.trim() === group.name}>
          {t("group.rename")}
        </Button>
      </form>
      <h3 className="font-medium">{t("group.memberCount", { count: group.memberIds.length })}</h3>
      {group.memberIds.length ? (
        <ul className="space-y-2">
          {group.memberIds.map((id) => {
            const memberName = memberNames.get(id) ?? t("teamGroups.unlistedMember", { id });
            return (
              <li key={id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <bdi className="break-all">{memberName}</bdi>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={!ready}
                  aria-label={t("teamGroups.reviewRemoval", { name: memberName })}
                  onClick={() => review({ kind: "remove", groupId: group.id, memberId: id }, memberName)}
                >
                  {t("group.removeMember")}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-sm">{t("group.noMembers")}</p>
      )}
      {!!eligible.length && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (recipient) save({ kind: "add", groupId: group.id, memberId: recipient.id });
          }}
        >
          <Select aria-label={t("group.addMember")} value={recipient?.id ?? ""} onChange={(event) => setMemberId(event.target.value)}>
            <option value="">{t("group.addMember")}</option>
            {eligible.map(({ id }) => (
              <option key={id} value={id}>
                {memberNames.get(id)}
              </option>
            ))}
          </Select>
          <Button type="submit" disabled={!ready || !recipient}>
            {t("common.add")}
          </Button>
        </form>
      )}
      <Button type="button" variant="danger" disabled={!ready} onClick={() => review({ kind: "delete", groupId: group.id })}>
        {t("group.delete")}
      </Button>
    </>
  );
}

function needsRefresh(error: Error) {
  return error instanceof UnconfirmedGroupChange || (error instanceof ApiError && [401, 403, 404, 412, 428].includes(error.status));
}

function groupErrorMessage(error: Error) {
  if (error instanceof UnconfirmedGroupChange) return t("teamGroups.unknown");
  if (error instanceof ApiError) {
    if ([412, 428].includes(error.status)) return t("teamGroups.stale");
    if ([401, 403, 404, 405, 501].includes(error.status)) return t("teamGroups.unavailable");
    if (error.code === "group_name_taken") return t("error.groupNameTaken");
    if (error.status === 429) return t("policy.rateLimited");
  }
  return t("teamGroups.failed");
}
