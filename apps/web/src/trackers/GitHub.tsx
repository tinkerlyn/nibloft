import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, X } from "lucide-react";
import { dateTimeFormat, t } from "@nibloft/shared";
import {
  GITHUB_PROJECTS_MAX,
  GITHUB_TOKEN_WARNING_DAYS,
  gitHubRepository,
  needsSomebody,
  newGitHubTokenUrl,
  type GitHubConnection,
  type GitHubProject,
  type GitHubProjectChoice,
  type GitHubRule,
} from "@nibloft/shared/github";
import { Button, CancelButton, ErrorText, Field, Modal, Select, useModalClose } from "../components/ui";
import { api } from "../lib/api";
import { path } from "./api";

/**
 * The GitHub repositories of a space, in its settings under the feature "Product management", for its owners: each with whose token it
 * is, until when, and whether GitHub answers. A token goes to the server and never comes back.
 */

interface Connections {
  connections: GitHubConnection[];
}
const keyOf = (workspaceId: string) => ["github", workspaceId];
const WARNING = "text-amber-700 dark:text-amber-400";
const DAY = 24 * 60 * 60 * 1000;
const day = (iso: string) => dateTimeFormat({ dateStyle: "medium" }).format(new Date(iso));
const moment = (iso: string) => dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

/** Each change answers with all of them as they are then. */
function useChange<Input>(workspaceId: string, send: (input: Input) => Promise<Connections>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: send,
    // Forgotten at once: with a token in it, it would stay in the page's memory for minutes.
    gcTime: 0,
    onSuccess: (answer) => qc.setQueryData(keyOf(workspaceId), answer),
    onError: () => qc.invalidateQueries({ queryKey: keyOf(workspaceId) }),
  });
}

export function GitHub({ workspaceId }: { workspaceId: string }) {
  const { data, error } = useQuery({
    queryKey: keyOf(workspaceId),
    queryFn: () => api<Connections>(path(`/spaces/${workspaceId}/github`)),
    refetchOnMount: "always",
    // Only until GitHub has answered for the first time, which takes a few seconds.
    refetchInterval: ({ state }) => (state.data?.connections.some(({ details }) => details && !details.answeredAt && !details.problem) ? 3000 : false),
  });
  const [dialog, setDialog] = useState<"new" | GitHubConnection>();
  const close = () => setDialog(undefined);
  return (
    <div className="mt-3 space-y-3 border-t border-neutral-200 pt-3 text-sm dark:border-neutral-800" data-github>
      <h3 className="font-medium">{t("github.title")}</h3>
      <p className="text-neutral-500">{t("github.help")}</p>
      <ErrorText error={error} />
      {data && !data.connections.length && <p className="text-neutral-500">{t("github.empty")}</p>}
      {data?.connections.map((connection) => (
        <Connection key={connection.id} connection={connection} workspaceId={workspaceId} onToken={() => setDialog(connection)} />
      ))}
      {data && (
        <Button type="button" onClick={() => setDialog("new")}>
          {t("github.connect")}
        </Button>
      )}
      {dialog && (
        <Modal title={dialog === "new" ? t("github.connect") : dialog.repository} onClose={close} trapFocus>
          <TokenForm workspaceId={workspaceId} connection={dialog === "new" ? undefined : dialog} onClose={close} />
        </Modal>
      )}
    </div>
  );
}

function Connection({
  connection: { id, repository, details },
  workspaceId,
  onToken,
}: {
  connection: GitHubConnection;
  workspaceId: string;
  onToken: () => void;
}) {
  const titles = useChange(workspaceId, (shown: boolean) => api(path(`/github/${id}`), { method: "PATCH", body: { titles: shown } }));
  const remove = useChange(workspaceId, () => api(path(`/github/${id}`), { method: "DELETE" }));
  if (!details) return null;
  const { token, problem, answeredAt, nextAt } = details;
  // They are read with somebody's token, and that person decides. Hiding them is for every owner.
  const isLocked = !details.titles && !token?.isOwn;
  const endsSoon = !problem && token?.expiresAt && Date.parse(token.expiresAt) - Date.now() < GITHUB_TOKEN_WARNING_DAYS * DAY;
  return (
    <section className="space-y-2 rounded-md bg-neutral-50 p-3 dark:bg-neutral-900" aria-label={repository} data-github-connection={id}>
      <h4 className="flex flex-wrap items-baseline gap-x-2">
        <a href={`https://github.com/${repository}`} target="_blank" rel="noopener noreferrer" className="font-semibold break-all underline">
          {repository}
        </a>
        {details.private && <span className="text-neutral-500">{t("github.private")}</span>}
      </h4>
      {token && (
        <p className="break-words">
          {token.expiresAt ? t("github.tokenUntil", { name: token.owner, date: day(token.expiresAt) }) : t("github.tokenOf", { name: token.owner })}
        </p>
      )}
      {endsSoon && <p className={WARNING}>{t("github.endsSoon")}</p>}
      {problem && (
        <p role="status" className={WARNING}>
          {t(`github.problem.${problem}`)} {needsSomebody(problem) && t("github.linksKeep")} {nextAt && t("github.next", { time: moment(nextAt) })}
        </p>
      )}
      <p className="text-neutral-500">{answeredAt ? t("github.answered", { time: moment(answeredAt) }) : !problem && t("github.first")}</p>
      <label className="flex items-start gap-2 touch:min-h-11">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={!(titles.isPending ? titles.variables : details.titles)}
          disabled={titles.isPending || isLocked}
          aria-describedby={isLocked ? `${id}-locked` : undefined}
          onChange={(e) => titles.mutate(!e.target.checked)}
        />
        <span>{t("github.numbersOnly")}</span>
      </label>
      {isLocked && (
        <p id={`${id}-locked`} className="text-xs text-neutral-500">
          {t("github.titlesLocked")}
        </p>
      )}
      {details.titles && (
        <p className="text-xs text-neutral-500">
          {t("github.visible")} {t("github.visibleEditors")}
        </p>
      )}
      <Projects id={id} workspaceId={workspaceId} projects={details.projects} />
      <ErrorText error={titles.error ?? remove.error} />
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant={needsSomebody(problem) ? "primary" : "ghost"} onClick={onToken}>
          {t("github.newToken")}
        </Button>
        <Button
          type="button"
          variant="danger"
          disabled={remove.isPending}
          onClick={() => confirm(t("github.confirmDisconnect", { repository })) && remove.mutate(undefined)}
        >
          {t("github.disconnect")}
        </Button>
      </div>
    </section>
  );
}

/** The projects whose keys are recognised in the pull requests of a repository, and what those do to the status of their items. */
function Projects({ id, workspaceId, projects }: { id: string; workspaceId: string; projects: GitHubProject[] }) {
  const { data: choices, error } = useQuery({
    queryKey: ["github-projects", workspaceId],
    queryFn: async () => (await api<{ projects: GitHubProjectChoice[] }>(path(`/spaces/${workspaceId}/github/projects`))).projects,
    refetchOnMount: "always",
  });
  const at = (projectId: string) => path(`/github/${id}/projects/${projectId}`);
  const save = useChange(workspaceId, ({ projectId, opened, merged }: GitHubRule & { projectId: string }) =>
    api(at(projectId), { method: "PUT", body: { opened, merged } }),
  );
  const remove = useChange(workspaceId, (projectId: string) => api(at(projectId), { method: "DELETE" }));
  const isBusy = save.isPending || remove.isPending;
  const others = choices?.filter((choice) => !projects.some((project) => project.id === choice.id)) ?? [];
  return (
    <div role="group" aria-labelledby={`${id}-projects`} className="space-y-2 border-t border-neutral-200 pt-2 dark:border-neutral-800" data-github-projects>
      <h5 id={`${id}-projects`} className="font-medium">
        {t("github.projects")}
      </h5>
      <p className="text-xs text-neutral-500">{t("github.projects.help")}</p>
      {!!projects.length && <p className="text-xs text-neutral-500">{t("github.projects.status")}</p>}
      {choices && !projects.length && <p className="text-neutral-500">{t(choices.length ? "github.projects.none" : "github.projects.missing")}</p>}
      {choices && !!projects.length && (
        <ul className="space-y-3">
          {projects.map((project) => {
            const statuses = choices.find((choice) => choice.id === project.id)?.statuses ?? [];
            const name = project.title || t("common.untitled");
            return (
              <li key={project.id} className="space-y-1" data-github-project={project.id}>
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 font-medium break-words">
                    {name} {project.key && <span className="font-normal text-neutral-500">{project.key}</span>}
                  </span>
                  <button
                    type="button"
                    disabled={isBusy}
                    aria-label={t("github.projects.remove", { name })}
                    title={t("github.projects.remove", { name })}
                    onClick={() => remove.mutate(project.id)}
                    className="flex shrink-0 items-center justify-center rounded p-1 text-neutral-500 hover:bg-neutral-200 disabled:opacity-50 touch:h-11 touch:w-11 dark:hover:bg-neutral-800"
                  >
                    <X size={14} aria-hidden />
                  </button>
                </div>
                {!project.key && <p className={`text-xs ${WARNING}`}>{t("github.projects.noKey")}</p>}
                <div className="grid gap-2 sm:grid-cols-2">
                  {(["opened", "merged"] as const).map((event) => (
                    <label key={event} className="block min-w-0">
                      <span className="text-xs text-neutral-500">{t(`github.${event}`)}</span>
                      <Select
                        className="w-full touch:min-h-11"
                        value={project[event] ?? ""}
                        disabled={isBusy}
                        onChange={(e) =>
                          save.mutate({ projectId: project.id, opened: project.opened, merged: project.merged, [event]: e.target.value || null })
                        }
                      >
                        <option value="">{t("github.statusKeep")}</option>
                        {project[event] && !statuses.some((status) => status.id === project[event]) && (
                          <option value={project[event]}>{t("github.statusGone")}</option>
                        )}
                        {statuses.map((status) => (
                          <option key={status.id} value={status.id}>
                            {status.name}
                          </option>
                        ))}
                      </Select>
                    </label>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!!others.length && projects.length < GITHUB_PROJECTS_MAX && (
        <Select
          className="w-full touch:min-h-11"
          aria-label={t("github.projects.add")}
          value=""
          disabled={isBusy}
          onChange={(e) => e.target.value && save.mutate({ projectId: e.target.value, opened: null, merged: null })}
        >
          <option value="">{t("github.projects.add")}</option>
          {others.map((choice) => (
            <option key={choice.id} value={choice.id}>
              {[choice.title || t("common.untitled"), choice.key].filter(Boolean).join(" · ")}
            </option>
          ))}
        </Select>
      )}
      <ErrorText error={error ?? save.error ?? remove.error} />
    </div>
  );
}

/** Connects a repository, or gives one that is connected another token. */
function TokenForm({ workspaceId, connection, onClose }: { workspaceId: string; connection?: GitHubConnection; onClose: () => void }) {
  const close = useModalClose(onClose);
  const [repository, setRepository] = useState("");
  const [token, setToken] = useState("");
  const [numbersOnly, setNumbersOnly] = useState(false);
  const save = useChange(workspaceId, () =>
    connection
      ? api(path(`/github/${connection.id}`), { method: "PATCH", body: { token } })
      : api(path(`/spaces/${workspaceId}/github`), { method: "POST", body: { repository, token, titles: !numbersOnly } }),
  );
  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(undefined, { onSuccess: close });
      }}
    >
      {!connection && (
        <div>
          <Field
            label={t("github.repository")}
            value={repository}
            maxLength={500}
            required
            autoFocus
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setRepository(e.target.value)}
          />
          <p className="mt-1 text-xs text-neutral-500">{t("github.repositoryHint")}</p>
        </div>
      )}
      <div className="space-y-1">
        <Field
          label={t("github.token")}
          type="password"
          value={token}
          maxLength={500}
          required
          autoFocus={!!connection}
          autoComplete="off"
          placeholder="github_pat_…"
          onChange={(e) => setToken(e.target.value)}
        />
        <p className="text-xs text-neutral-500">{t("github.tokenHelp")}</p>
        <p className="text-xs text-neutral-500">{t("github.tokenStored")}</p>
        <a
          href={newGitHubTokenUrl(connection?.repository ?? gitHubRepository(repository))}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-blue-600 hover:underline touch:min-h-11 dark:text-blue-400"
        >
          {t("github.tokenMake")} <ExternalLink size={13} aria-hidden />
        </a>
      </div>
      {!connection && (
        <div className="space-y-2 rounded-md bg-amber-50 p-3 dark:bg-amber-950/40">
          <p>
            {t("github.visible")} {t("github.visibleEditors")}
          </p>
          <label className="flex items-start gap-2 touch:min-h-11">
            <input type="checkbox" className="mt-0.5" checked={numbersOnly} onChange={(e) => setNumbersOnly(e.target.checked)} />
            <span>{t("github.numbersOnly")}</span>
          </label>
        </div>
      )}
      <ErrorText error={save.error} />
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        <CancelButton onClose={onClose} />
        <Button type="submit" disabled={save.isPending || !token.trim() || (!connection && !repository.trim())}>
          {t(connection ? "common.save" : "github.connectButton")}
        </Button>
      </div>
    </form>
  );
}
