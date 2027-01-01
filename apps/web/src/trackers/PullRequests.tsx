import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { GitPullRequest } from "lucide-react";
import { filterText, t } from "@nibloft/shared";
import { pullsInShort, type PullChoice, type PullsOfItems } from "@nibloft/shared/github";
import { ErrorText } from "../components/ui";
import { TONES } from "../database/WebLinks";
import { api, ApiError } from "../lib/api";
import type { CardProps, PullFormProps } from "../lib/screens";
import { path } from "./api";

/** The pull requests of an item, on its card and in "Link item". Its own section "Links" shows each with its title and state. */

const pullsOf = async (databaseId: string): Promise<PullsOfItems> => {
  try {
    return await api<PullsOfItems>(path(`/databases/${databaseId}/pull-requests`));
  } catch (error) {
    // Switched off meanwhile, or no longer theirs: nothing of it stays.
    if (error instanceof ApiError && error.status === 404) return { pulls: {} };
    throw error;
  }
};

/** "#41 · open" on a card. All cards of a board ask once, and again when a link changes (lib/live.ts). */
export function CardPulls({ databaseId, rowId }: CardProps) {
  const pulls = useQuery({ queryKey: ["pull-requests", databaseId], queryFn: () => pullsOf(databaseId), select: (data) => data.pulls[rowId] }).data;
  const short = pulls && pullsInShort(pulls, t);
  if (!short) return null;
  const each = pulls.map(({ number, state }) => `#${number} · ${t(`github.state.${state}`)}`).join(", ");
  return (
    <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-neutral-500" title={each} data-card-pulls>
      <GitPullRequest size={12} role="img" aria-label={t("links.pull")} className="shrink-0" />
      <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${TONES[short.tone]}`} />
      <span className="truncate">{short.text}</span>
    </p>
  );
}

const isAddress = (text: string) => /^(https?:\/\/)?(www\.)?github\.com\/\S+\/\S+\/pull\/\d+/i.test(text);

/** One of the last pull requests of the space's repositories, found by its number or title, or the address of any. */
export function PullRequestForm({ pageId, onAdd, onClose }: PullFormProps) {
  const last = useQuery({
    queryKey: ["last-pull-requests", pageId],
    queryFn: async () => (await api<{ pulls: PullChoice[] }>(path(`/pages/${pageId}/pull-requests`))).pulls,
    refetchOnMount: "always",
    // Titles that are hidden meanwhile aren't kept.
    gcTime: 0,
  });
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const typed = text.trim();
  const pulls = last.data ?? [];
  const several = new Set(pulls.map(({ repository }) => repository)).size > 1;
  const found = pulls.filter(({ number, title, repository }) => filterText(`#${number} ${title ?? ""} ${repository}`).includes(filterText(typed)));
  const add = async (url: string) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await onAdd(url);
      onClose();
    } catch (refusal) {
      setError(refusal);
      setBusy(false);
    }
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (isAddress(typed)) void add(/^https?:/i.test(typed) ? typed : `https://${typed}`);
    else if (typed && found.length === 1) void add(found[0]!.url);
  };
  return (
    <form onSubmit={send} className="space-y-1" data-pull-request-form>
      <input
        autoFocus
        value={text}
        maxLength={2000}
        autoComplete="off"
        spellCheck={false}
        aria-label={t("github.choose.label")}
        placeholder={t("github.choose.label")}
        onChange={(event) => setText(event.target.value)}
        className="w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      <ErrorText error={error ?? last.error} />
      {isAddress(typed) ? (
        <button type="submit" disabled={busy} className={LINE}>
          <GitPullRequest size={14} aria-hidden className="shrink-0 text-neutral-500" />
          {t("github.choose.address")}
        </button>
      ) : (
        <ul aria-label={t("github.choose.last")} className="max-h-64 overflow-y-auto">
          {found.map((pull) => (
            <li key={pull.url}>
              <button type="button" disabled={busy} className={LINE} onClick={() => void add(pull.url)} data-pull={pull.number}>
                <span className="shrink-0 tabular-nums text-neutral-500">#{pull.number}</span>
                <span className="min-w-0 flex-1 truncate">{pull.title ?? pull.repository}</span>
                {several && pull.title !== null && <span className="max-w-[35%] shrink-0 truncate text-xs text-neutral-500">{pull.repository}</span>}
                <span className="shrink-0 text-xs text-neutral-500">{t(`github.state.${pull.state}`)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {last.data && !found.length && !isAddress(typed) && (
        <p className="px-2 py-1 text-neutral-500">{t(pulls.length ? "github.choose.none" : "github.choose.empty")}</p>
      )}
    </form>
  );
}

const LINE = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 disabled:opacity-50 touch:min-h-11 dark:hover:bg-neutral-800";
