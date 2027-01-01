import { t } from "@nibloft/shared";
import type { GitHubOwnToken } from "@nibloft/shared/github";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { Button, ErrorText } from "./ui";

const KEY = ["github-tokens"];
const PATH = "/auth/me/github-tokens";
type Tokens = { tokens: GitHubOwnToken[] };

/** In somebody's account: the GitHub tokens they entered in their spaces, to take them back. Nothing for who has none. */
export function GitHubTokens() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: KEY, queryFn: () => api<Tokens>(PATH), refetchOnMount: "always" });
  const remove = useMutation({
    mutationFn: (id: string) => api<Tokens>(`${PATH}/${id}`, { method: "DELETE" }),
    onSuccess: (answer) => qc.setQueryData(KEY, answer),
    onError: () => qc.invalidateQueries({ queryKey: KEY }),
  });
  if (!data?.tokens.length && !remove.error) return null;
  return (
    <section data-github-tokens>
      <h2 className="mb-3 text-lg font-semibold">{t("github.own.title")}</h2>
      <div className="max-w-2xl">
        <p className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">{t("github.own.help")}</p>
        <ErrorText error={remove.error} />
        <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
          {data?.tokens.map(({ connectionId, repository, space }) => (
            <li key={connectionId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 basis-40">
                <span className="font-medium break-all">{repository}</span> <span className="text-neutral-500">{space}</span>
              </span>
              <Button
                type="button"
                variant="danger"
                disabled={remove.isPending}
                onClick={() => confirm(t("github.own.confirm", { repository, space })) && remove.mutate(connectionId)}
              >
                {t("github.own.delete")}
              </Button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
