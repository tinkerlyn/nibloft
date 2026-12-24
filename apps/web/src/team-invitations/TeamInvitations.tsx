import { teamDirectoryKey, teamWorkspacesKey } from "../team-workspaces/queries";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { intlLocale, t, type PublicUser } from "@nibloft/shared";
import { SsoMailbox } from "../components/SsoMailbox";
import { Button, Modal } from "../components/ui";
import { useRetryWaiting } from "../components/useRetryWaiting";
import { keys } from "../lib/queries";
import { sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { invitationClient, InvitationError, outcomeMessages, type InvitationInbox, type TeamInvitation } from "./client";
import { invitationText as text } from "./messages";

type Recipient = Pick<PublicUser, "id" | "email">;
type Outcome = "joined" | InvitationError;

export function TeamInvitations({ account }: { account: Recipient }) {
  const stamp = useSyncExternalStore(subscribeToSessionChange, sessionStamp, () => "");
  return <Inbox key={JSON.stringify([stamp, account.id, account.email])} id={account.id} email={account.email} />;
}

function Inbox({ id, email }: Recipient) {
  const client = useMemo(() => invitationClient({ id, email }), [id, email]);
  const qc = useQueryClient();
  const statusRef = useRef<HTMLDivElement>(null);
  const pending = useRef<{ controller: AbortController; joining: boolean } | null>(null);
  const uncertain = useRef(false);
  const retryAt = useRef(0);
  const [busy, setBusy] = useState<"reading" | "joining" | null>("reading");
  const [inbox, setInbox] = useState<InvitationInbox>();
  const [selected, setSelected] = useState<TeamInvitation>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [readError, setReadError] = useState<InvitationError>();
  const waiting = useRetryWaiting(Math.max(readError?.retryAt ?? 0, outcome instanceof InvitationError ? (outcome.retryAt ?? 0) : 0));
  const unknown = outcome instanceof InvitationError && outcome.problem === "unknown";

  const refreshAccess = useCallback(() => {
    const current = qc.getQueryData<PublicUser | null>(["me"]);
    if (!client.isCurrent() || current?.id !== id || current.email !== email) return;
    void qc.resetQueries({ queryKey: teamWorkspacesKey });
    void qc.resetQueries({ queryKey: teamDirectoryKey });
    // Membership is confirmed by the server only. Existing resource reads still decide access.
    for (const queryKey of [["me"], keys.workspaces, keys.shared, keys.galleryDestinations]) {
      void qc.invalidateQueries({ queryKey });
    }
  }, [client, email, id, qc]);

  const load = useCallback(
    async (invitation?: TeamInvitation, reconcile = false) => {
      if (pending.current || retryAt.current > Date.now()) return;
      const controller = new AbortController();
      const operation = { controller, joining: !!invitation };
      const active = () => pending.current === operation && client.isCurrent();
      pending.current = operation;
      setSelected(undefined);
      setInbox(undefined);
      setReadError(undefined);
      if (!reconcile) setOutcome(undefined);
      setBusy(invitation ? "joining" : "reading");
      const rememberWait = (error: InvitationError) => {
        retryAt.current = Math.max(retryAt.current, error.retryAt ?? 0);
      };
      try {
        if (invitation) {
          try {
            await client.accept(invitation, controller.signal);
            if (active()) setOutcome("joined");
            refreshAccess();
          } catch (error) {
            const refusal = error instanceof InvitationError ? error : new InvitationError("unknown");
            rememberWait(refusal);
            if (active()) setOutcome(refusal);
            if (refusal.problem === "unknown" || refusal.problem === "unavailable") {
              uncertain.current = true;
              refreshAccess();
            }
            if (["session", "rateLimit", "offline"].includes(refusal.problem)) return;
          }
        } else if (uncertain.current) {
          refreshAccess();
        }
        if (!active()) return;
        const updated = await client.read(controller.signal);
        if (active()) setInbox(updated);
      } catch (error) {
        const problem = error instanceof InvitationError ? error : new InvitationError("failed");
        rememberWait(problem);
        if (active()) setReadError(problem);
      } finally {
        if (pending.current === operation) {
          pending.current = null;
          setBusy(null);
        }
      }
    },
    [client, refreshAccess],
  );

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") void load(undefined, true);
    };
    const offline = () => {
      setInbox(undefined);
      setSelected(undefined);
      setReadError(new InvitationError("offline"));
    };
    void load();
    window.addEventListener("online", refresh);
    window.addEventListener("offline", offline);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", offline);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      const operation = pending.current;
      pending.current = null;
      // Let a submitted request resolve within its deadline and update access discovery if this is still the session.
      if (!operation?.joining) operation?.controller.abort();
    };
  }, [load]);

  function confirm() {
    if (!selected || pending.current || !client.isCurrent()) return;
    void load(selected);
  }

  useEffect(() => {
    if (busy === "joining") statusRef.current?.focus();
  }, [busy]);

  return (
    <section className="max-w-2xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{text("title")}</h2>
        <Button type="button" variant="ghost" disabled={!!busy || waiting} onClick={() => void load(undefined, unknown)}>
          {text("refresh")}
        </Button>
      </div>
      <div ref={statusRef} role="status" tabIndex={-1} className="space-y-2 text-sm text-neutral-600 dark:text-neutral-400">
        {busy && <p>{busy === "joining" ? text("joining") : t("common.loading")}</p>}
        {outcome && outcomeMessages(outcome, inbox).map((message) => <p key={message}>{message}</p>)}
        {readError && !(outcome instanceof InvitationError && outcome.problem === readError.problem) && <p>{text(readError.problem)}</p>}
        {inbox && (inbox.mailboxVerified ? !inbox.invitations.length && <p>{text("empty")}</p> : <p>{text("verify")}</p>)}
      </div>
      {inbox && !inbox.mailboxVerified && (
        <>
          <SsoMailbox userId={id} />
          <Link className="inline-block text-sm font-medium underline underline-offset-2" to="/account/profile?confirmMailbox=1">
            {text("settings")}
          </Link>
        </>
      )}
      {!!inbox?.invitations.length && (
        <ul className="space-y-2">
          {inbox.invitations.map((invitation) => (
            <InvitationRow key={invitation.id} invitation={invitation} disabled={waiting} review={() => setSelected(invitation)} />
          ))}
        </ul>
      )}
      {selected && (
        <Modal title={text("confirm")} trapFocus onClose={() => setSelected(undefined)}>
          <div className="space-y-4">
            <h3 className="break-words font-medium">
              <bdi>{selected.teamName}</bdi>
            </h3>
            <OfferDetails invitation={selected} />
            <p className="text-sm">{text("consent")}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setSelected(undefined)}>
                {t("common.cancel")}
              </Button>
              <Button type="button" onClick={confirm}>
                {text("join")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

function InvitationRow({ invitation, disabled, review }: { invitation: TeamInvitation; disabled: boolean; review: () => void }) {
  const teamLabel = useId();
  const reviewLabel = useId();
  return (
    <li className="space-y-2 rounded-md border border-neutral-200 p-3 dark:border-neutral-700">
      <h3 id={teamLabel} className="break-words font-medium">
        <bdi>{invitation.teamName}</bdi>
      </h3>
      <OfferDetails invitation={invitation} />
      <Button type="button" aria-labelledby={`${reviewLabel} ${teamLabel}`} disabled={disabled} onClick={review}>
        <span id={reviewLabel}>{text("review")}</span>
      </Button>
    </li>
  );
}

function OfferDetails({ invitation }: { invitation: TeamInvitation }) {
  const expiry = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "long", timeStyle: "long" }).format(new Date(invitation.expiresAt));
  return (
    <dl className="text-sm">
      <dt className="font-medium">{text("role")}</dt>
      <dd>{t(invitation.role === "admin" ? "admin.admin" : "admin.member")}</dd>
      <dt className="mt-1 font-medium">{text("expires")}</dt>
      <dd>
        <time dateTime={invitation.expiresAt}>{expiry}</time>
      </dd>
    </dl>
  );
}
