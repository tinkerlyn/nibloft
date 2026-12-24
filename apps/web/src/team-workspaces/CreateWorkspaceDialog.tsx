import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { t, type WorkspaceSummary } from "@nibloft/shared";
import { Button, CancelButton, ErrorText, Field, Modal, Select } from "../components/ui";
import { useRetryWaiting } from "../components/useRetryWaiting";
import { ApiError, useOnline } from "../lib/api";
import { keys } from "../lib/queries";
import { canCreateInTeam, createWorkspace, reconcileWorkspaceCreation, teamLabel, UnconfirmedWorkspaceCreation, type WorkspaceDestination } from "./client";
import { teamWorkspaceText as text } from "./messages";
import { teamWorkspacesKey, useTeamWorkspaces } from "./queries";

export type UnconfirmedWorkspace = { name: string; destination: WorkspaceDestination; matches?: WorkspaceSummary[] };

export function CreateWorkspaceDialog({
  accountId,
  onCreated,
  onClose,
  unconfirmed,
  setUnconfirmed,
}: {
  accountId: string;
  onCreated: (destination: WorkspaceDestination) => void;
  onClose: () => void;
  unconfirmed: UnconfirmedWorkspace | undefined;
  setUnconfirmed: (outcome: UnconfirmedWorkspace | undefined) => void;
}) {
  const { discovery } = useTeamWorkspaces();
  const teams = discovery.isSuccess ? (discovery.data ?? []) : [];
  const [choice, setChoice] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState<number>();
  const waiting = useRetryWaiting(retryAt);
  const request = useRef<AbortController | null>(null);
  const online = useOnline();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const explicit = !!discovery.data?.length || discovery.isError || choice !== "";
  const destination: WorkspaceDestination | undefined =
    choice === "personal" || (!explicit && !discovery.isPending) ? "personal" : teams.find((team) => choice === `team:${team.id}` && canCreateInTeam(team));
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: keys.workspaces }), qc.resetQueries({ queryKey: teamWorkspacesKey })]);

  useLayoutEffect(() => () => request.current?.abort(), []);

  function rememberError(err: unknown) {
    if (err instanceof ApiError && err.retryAt) setRetryAt(err.retryAt);
    setError(err instanceof ApiError && err.message && err.code !== "team_session_unavailable" ? err : text("createFailed"));
  }

  async function reconcile(unknown: UnconfirmedWorkspace, signal: AbortSignal) {
    try {
      const matches = await reconcileWorkspaceCreation(accountId, unknown.name, unknown.destination, signal);
      if (!signal.aborted) setUnconfirmed({ ...unknown, matches });
    } catch (err) {
      if (!signal.aborted && err instanceof ApiError && err.retryAt) setRetryAt(err.retryAt);
    } finally {
      if (!signal.aborted) await refresh();
    }
  }

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (!navigator.onLine || request.current || waiting) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      await work(controller.signal);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!destination || !name.trim() || unconfirmed) return;
    void run(async (signal) => {
      try {
        const workspace = await createWorkspace(accountId, destination, name, signal);
        if (signal.aborted) return;
        await refresh();
        if (signal.aborted) return;
        onCreated(destination);
        navigate(`/workspace/${workspace.id}`);
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof UnconfirmedWorkspaceCreation) {
          const outcome = { destination, name };
          setUnconfirmed(outcome);
          await reconcile(outcome, signal);
        } else {
          rememberError(err);
          await refresh();
        }
      }
    });
  }

  return (
    <Modal title={t("workspace.new")} onClose={onClose} locked={busy} trapFocus>
      {unconfirmed ? (
        <div className="space-y-4">
          <p role="status" className="text-sm">
            {text("unknown")}
          </p>
          {unconfirmed.matches &&
            (unconfirmed.matches.length ? (
              <div className="space-y-2 text-sm">
                <p>{text("matches")}</p>
                <ul className="list-inside list-disc break-all">
                  {unconfirmed.matches.map(({ id, name }) => (
                    <li key={id}>
                      <Link className="underline" to={`/workspace/${id}`} onClick={onClose}>
                        {unconfirmed.matches!.length > 1 ? `${name} (${id})` : name}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-sm">{text("noMatches")}</p>
            ))}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t("common.cancel")}
            </Button>
            {unconfirmed.matches ? (
              <Button
                onClick={() => {
                  setChoice("");
                  setName("");
                  setUnconfirmed(undefined);
                }}
                disabled={busy}
              >
                {text("back")}
              </Button>
            ) : (
              <Button onClick={() => void run((signal) => reconcile(unconfirmed, signal))} disabled={busy || waiting}>
                {text("refresh")}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={submit}>
          {explicit && (
            <label className="block text-sm">
              <span className="mb-1 block font-medium">{text("destination")}</span>
              <Select className="w-full" value={destination ? choice : ""} disabled={busy} onChange={(e) => setChoice(e.target.value)} required>
                <option value="">{text("choose")}</option>
                <option value="personal">{text("personal")}</option>
                {teams.filter(canCreateInTeam).map((team) => (
                  <option value={`team:${team.id}`} key={team.id}>
                    {text("team")} · {teamLabel(team, teams)}
                  </option>
                ))}
              </Select>
            </label>
          )}
          <Field
            label={t("workspace.name")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("workspace.namePlaceholder")}
            maxLength={100}
            disabled={busy}
            required
          />
          {destination === "personal" && <p className="text-sm text-neutral-500">{t("workspace.newHelp")}</p>}
          <ErrorText error={error} />
          <p role="status" className="text-sm text-neutral-500">
            {busy
              ? t("common.loading")
              : waiting
                ? t("policy.rateLimited")
                : !online
                  ? text("online")
                  : discovery.isPending
                    ? text("checking")
                    : discovery.isError
                      ? text("unavailable")
                      : null}
          </p>
          <div className="flex justify-end gap-2">
            {busy ? (
              <Button type="button" variant="ghost" disabled>
                {t("common.cancel")}
              </Button>
            ) : (
              <CancelButton onClose={onClose} />
            )}
            <Button type="submit" disabled={!online || busy || waiting || !destination || !name.trim()}>
              {t("common.create")}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
