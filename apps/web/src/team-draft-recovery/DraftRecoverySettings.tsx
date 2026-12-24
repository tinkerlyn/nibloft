import { readTeams, teamLabel, type Team } from "../team-workspaces/client";
import { teamWorkspaceText } from "../team-workspaces/messages";
import { useTeamWorkspaces } from "../team-workspaces/queries";
import { dateTimeFormat, t } from "@nibloft/shared";
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button, Modal, Select } from "../components/ui";
import { useRetryWaiting } from "../components/useRetryWaiting";
import { ApiError, useOnline } from "../lib/api";
import { subscribeAuthorizationFence } from "../lib/offline-authorization";
import { subscribeToOfflinePause } from "../lib/offline";
import { subscribeToSignOut } from "../lib/session-actions";
import { sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { recoveryUnavailable, withRecoverySession, type Decision, type DraftBinding, type ReviewRequest } from "./client";
import { askAboutInk, listInkDrafts, recoverInk, subscribeInkDrafts } from "./ink-journal";
import { askAboutPdfInk, listPdfInkDrafts, recoverPdfInk, subscribePdfInkDrafts } from "../reader/annotation-recovery";

function useRecoveryAction(clear: () => void) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState<number>();
  const [error, setError] = useState(false);
  const online = useOnline();
  const waiting = useRetryWaiting(retryAt);
  const latestClear = useRef(clear);
  const resetAction = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    latestClear.current = clear;
  }, [clear]);

  useLayoutEffect(() => {
    const reset = () => {
      request.current?.abort();
      request.current = null;
      latestClear.current();
      setBusy(false);
      setError(false);
    };
    resetAction.current = reset;
    const visible = () => {
      if (document.visibilityState === "hidden") reset();
    };
    const stop = [subscribeToSessionChange(reset), subscribeToSignOut(reset), subscribeToOfflinePause(reset), subscribeAuthorizationFence(reset)];
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("offline", reset);
    window.addEventListener("pagehide", reset);
    return () => {
      request.current?.abort();
      request.current = null;
      resetAction.current = () => {};
      for (const unsubscribe of stop) unsubscribe();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("offline", reset);
      window.removeEventListener("pagehide", reset);
    };
  }, []);

  useLayoutEffect(() => {
    if (!online) resetAction.current();
  }, [online]);

  const run = async <T,>(work: (signal: AbortSignal) => Promise<T>, apply: (result: T) => void, fail?: () => void) => {
    if (request.current || waiting || !navigator.onLine) return;
    const controller = new AbortController();
    const stamp = sessionStamp();
    request.current = controller;
    setBusy(true);
    setError(false);
    const current = () => request.current === controller && sessionStamp() === stamp && !controller.signal.aborted;
    try {
      const result = await work(controller.signal);
      if (current()) apply(result);
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.retryAt) setRetryAt(error.retryAt);
      else setError(true);
      fail?.();
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  };

  const status = waiting ? t("policy.rateLimited") : error ? t("teamDraft.unavailable") : !online ? t("teamDraft.online") : busy ? t("common.loading") : null;
  return { run, disabled: busy || waiting || !online, status, busy };
}

export function DraftRecoverySettings({ accountId }: { accountId: string }) {
  return (
    <>
      <MyDrafts key={accountId} accountId={accountId} />
      <OwnerTeamReview accountId={accountId} />
    </>
  );
}

function downloadStroke(svg: string) {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "nibloft-recovered-stroke.svg";
  try {
    link.click();
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function MyDrafts({ accountId }: { accountId: string }) {
  const [drafts, setDrafts] = useState<{ binding: DraftBinding; pdf: boolean }[]>();
  const [unreadable, setUnreadable] = useState(false);
  const [result, setResult] = useState<{ ref: string; state: "requested" | "pending" | Decision | "saved" }>();
  const action = useRecoveryAction(() => setResult(undefined));

  useEffect(() => {
    let read = 0;
    const refresh = () => {
      const version = ++read;
      const stamp = sessionStamp();
      const current = () => version === read && stamp === sessionStamp();
      void Promise.allSettled([listInkDrafts(accountId), Promise.resolve().then(() => listPdfInkDrafts(accountId))]).then(([surface, pdf]) => {
        if (!current()) return;
        const entries = [
          ...(surface.status === "fulfilled" ? surface.value.map((binding) => ({ binding, pdf: false })) : []),
          ...(pdf.status === "fulfilled" ? pdf.value.map((binding) => ({ binding, pdf: true })) : []),
        ];
        const failed = surface.status === "rejected" || pdf.status === "rejected";
        setDrafts(failed && entries.length === 0 ? undefined : entries);
        setUnreadable(failed);
      });
    };
    const sessionChange = () => {
      setDrafts(undefined);
      read++;
    };
    refresh();
    const stop = [subscribeInkDrafts(refresh), subscribePdfInkDrafts(refresh), subscribeToSessionChange(sessionChange), subscribeToSignOut(sessionChange)];
    window.addEventListener("pageshow", refresh);
    return () => {
      read++;
      stop.forEach((unsubscribe) => unsubscribe());
      window.removeEventListener("pageshow", refresh);
    };
  }, [accountId]);

  function handle(draft: DraftBinding, pdf: boolean, kind: "request" | "check" | "save") {
    const recover = pdf ? recoverPdfInk : recoverInk;
    const ask = pdf ? askAboutPdfInk : askAboutInk;
    setResult(undefined);
    void action.run(
      (signal) => (kind === "save" ? recover(accountId, draft, signal, downloadStroke) : ask(accountId, draft, signal, kind)),
      (state) => setResult({ ref: draft.draftRef, state }),
    );
  }

  return (
    <section className="space-y-3">
      <h2 className="font-semibold">{t("teamDraft.title")}</h2>
      <p className="text-sm text-neutral-500">{t("teamDraft.help")}</p>
      {unreadable && (
        <p role="status" className="text-sm">
          {t("teamDraft.storage")}
        </p>
      )}
      {drafts?.length === 0 && <p className="text-sm">{t("teamDraft.empty")}</p>}
      <p role="status" className="text-sm">
        {action.status}
      </p>
      {!!drafts?.length && (
        <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
          {drafts.map(({ binding: draft, pdf }, index) => {
            const state = result?.ref === draft.draftRef ? result.state : undefined;
            const label = t(pdf ? "teamDraft.pdfStroke" : "teamDraft.stroke", { number: index + 1 });
            return (
              <li key={draft.draftRef} className="space-y-2 py-3" aria-label={label}>
                <p className="text-sm font-medium">{label}</p>
                {state && (
                  <p role="status" className="text-sm">
                    {t(`teamDraft.${state}`)}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button variant="ghost" disabled={action.disabled} onClick={() => handle(draft, pdf, "request")}>
                    {t("teamDraft.request")}
                  </Button>
                  <Button variant="ghost" disabled={action.disabled} onClick={() => handle(draft, pdf, "check")}>
                    {t("teamDraft.check")}
                  </Button>
                  {(state === "approved" || state === "saved") && (
                    <Button disabled={action.disabled} onClick={() => handle(draft, pdf, "save")}>
                      {t("teamDraft.save")}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function OwnerTeamReview({ accountId }: { accountId: string }) {
  const { discovery, scope } = useTeamWorkspaces();
  const teams = discovery.isSuccess ? discovery.data ?? [] : [];
  const owners = teams.filter(({ role }) => role === "owner");
  const online = useOnline();
  const [selected, setSelected] = useState<{ scope: string; id: string }>();
  const team = online && selected?.scope === scope ? owners.find(({ id }) => id === selected.id) : undefined;

  if (!owners.length && !discovery.isError) return null;
  return (
    <section className="space-y-3">
      <h2 className="font-semibold">{t("teamDraft.ownerTitle")}</h2>
      <p className="text-sm text-neutral-500">{teamWorkspaceText("ownerHelp")}</p>
      {discovery.isError && <p role="status" className="text-sm">{teamWorkspaceText("unavailable")}</p>}
      {!!owners.length && (
        <label className="block text-sm">
          <span className="mb-1 block font-medium">{teamWorkspaceText("team")}</span>
          <Select value={team?.id ?? ""} disabled={!online} onChange={(event) => setSelected({ scope, id: event.target.value })}>
            <option value="">{teamWorkspaceText("choose")}</option>
            {owners.map((owner) => <option key={owner.id} value={owner.id}>{teamLabel(owner, teams)}</option>)}
          </Select>
        </label>
      )}
      {team && <OwnerReview key={JSON.stringify([scope, team.id, team.name])} accountId={accountId} team={team} />}
    </section>
  );
}

function OwnerReview({ accountId, team }: { accountId: string; team: Team }) {
  const [review, setReview] = useState<{ teamId: string; rows: ReviewRequest[]; next: string | null }>();
  const [confirm, setConfirm] = useState<{ row: ReviewRequest; decision: Decision }>();
  const [decided, setDecided] = useState(false);
  const clear = () => {
    setReview(undefined);
    setConfirm(undefined);
    setDecided(false);
  };
  const action = useRecoveryAction(clear);

  async function verifyOwner(signal: AbortSignal) {
    const current = (await readTeams(accountId, signal))?.find(({ id }) => id === team.id);
    if (current?.role !== "owner" || current.name !== team.name) throw recoveryUnavailable();
  }

  function load(after?: string) {
    clear();
    void action.run(
      async (signal) => {
        await verifyOwner(signal);
        return withRecoverySession(accountId, signal, (session) => session.review(team.id, after));
      },
      (page) => setReview({ teamId: team.id, ...page }),
    );
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    load();
  }

  function decide() {
    if (!review || !confirm || review.teamId !== team.id) return;
    const { teamId } = review;
    const { row, decision } = confirm;
    void action.run(
      async (signal) => {
        await verifyOwner(signal);
        return withRecoverySession(accountId, signal, (session) => session.decide(teamId, row.requestId, decision));
      },
      () => {
        setConfirm(undefined);
        setReview({ ...review, rows: review.rows.filter(({ requestId }) => requestId !== row.requestId) });
        setDecided(true);
      },
      clear,
    );
  }

  return (
    <div className="space-y-3">
      <form onSubmit={submit}>
        <Button type="submit" disabled={action.disabled}>
          {t("teamDraft.load")}
        </Button>
      </form>
      <p role="status" className="text-sm">
        {action.status ?? (decided ? t("teamDraft.decided") : null)}
      </p>
      {review && !review.rows.length && <p className="text-sm">{t("teamDraft.noRequests")}</p>}
      {!!review?.rows.length && (
        <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
          {review.rows.map((row) => (
            <li className="flex flex-wrap items-center justify-between gap-2 py-3" key={row.requestId}>
              <div className="min-w-0 break-words text-sm">
                <p className="font-medium">{row.accountName}</p>
                <p>{row.workspaceName}</p>
                <time dateTime={row.createdAt}>{dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }).format(new Date(row.createdAt))}</time>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="ghost" disabled={action.disabled} onClick={() => setConfirm({ row, decision: "approved" })}>
                  {t("teamDraft.approve")}
                </Button>
                <Button variant="danger" disabled={action.disabled} onClick={() => setConfirm({ row, decision: "denied" })}>
                  {t("teamDraft.deny")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {review?.next && (
        <Button variant="ghost" disabled={action.disabled} onClick={() => load(review.next ?? undefined)}>
          {t("teamDraft.next")}
        </Button>
      )}
      {confirm && (
        <Modal
          title={t(confirm.decision === "approved" ? "teamDraft.confirmApprove" : "teamDraft.confirmDeny")}
          trapFocus
          locked={action.busy}
          onClose={() => setConfirm(undefined)}
        >
          <div className="space-y-4">
            <p className="break-words text-sm">{t("teamDraft.confirmFor", { account: confirm.row.accountName, workspace: confirm.row.workspaceName })}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" disabled={action.busy} onClick={() => setConfirm(undefined)}>
                {t("common.cancel")}
              </Button>
              <Button variant={confirm.decision === "denied" ? "danger" : "primary"} disabled={action.disabled} onClick={decide}>
                {t(confirm.decision === "approved" ? "teamDraft.approve" : "teamDraft.deny")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
