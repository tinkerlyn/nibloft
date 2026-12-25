import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { t, type AccountDeletionInfo, type DeleteUserInput, type PublicUser } from "@nibloft/shared";
import { api } from "../lib/api";
import { Button, CancelButton, ErrorText, Modal, Rich, Select } from "./ui";

type Person = Pick<PublicUser, "id" | "name" | "email" | "role">;
/** Per team: the next owner's id, or true to delete the team along with the account. */
export type TeamChoices = Record<string, string | true>;

const names = (list: { name: string }[]) => list.map(({ name }) => name).join(", ");

/** The decisions to send, or null while one is missing, no longer possible, or something keeps the account. */
export function teamDecisions({ blockingSpaces, teams }: AccountDeletionInfo, choices: TeamChoices): NonNullable<DeleteUserInput["teams"]> | null {
  const decisions = teams.map(({ id, nextOwners, keptBecause }) => {
    const choice = choices[id];
    if (nextOwners.length) return nextOwners.some((person) => person.id === choice) ? { teamId: id, nextOwnerId: choice as string } : null;
    return choice === true && !keptBecause ? { teamId: id, deleteTeam: true as const } : null;
  });
  return blockingSpaces.length || decisions.includes(null) ? null : decisions.filter((decision) => decision !== null);
}

/** What goes, what stays and what has to be decided about the person's teams. */
export function AccountDeletionDetails({
  user,
  info,
  choices,
  choose,
  disabled,
}: {
  user: Person;
  info: AccountDeletionInfo;
  choices: TeamChoices;
  choose: (teamId: string, choice: string | true | undefined) => void;
  disabled?: boolean;
}) {
  const warning = "rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200";
  return (
    <>
      <div className="text-sm">
        <p>{t("admin.deleteGoes")}</p>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>{t("admin.deleteGoesAccount", { name: user.name })}</li>
          {info.spaceCount > 0 && <li>{t("admin.deleteGoesSpaces", { count: info.spaceCount })}</li>}
          <li>{t("admin.deleteGoesWork")}</li>
          {user.role === "admin" && <li>{t("admin.deleteGoesKeys")}</li>}
        </ul>
      </div>
      <p className="text-sm text-neutral-500">{t("admin.deleteStays")}</p>
      {info.blockingSpaces.length > 0 && <p className={warning}>{t("error.deleteSoleOwner", { name: user.name, names: names(info.blockingSpaces) })}</p>}
      {info.teams.map(({ id, name: team, needsOwner, spaces, nextOwners, keptBecause }) => {
        const help = `delete-team-${id}`;
        if (nextOwners.length) {
          return (
            <div key={id} className="text-sm">
              <label className="block">
                <span className="mb-1 block font-medium">{t(needsOwner ? "admin.deleteNextOwner" : "admin.deleteNextSpaceOwner", { team })}</span>
                <Select
                  className="w-full py-2"
                  value={choices[id] === true ? "" : (choices[id] ?? "")}
                  onChange={(e) => choose(id, e.target.value || undefined)}
                  aria-describedby={spaces.length ? help : undefined}
                  disabled={disabled}
                  required
                >
                  <option value="">{t("admin.deleteChooseOwner")}</option>
                  {nextOwners.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name} ({person.email})
                    </option>
                  ))}
                </Select>
              </label>
              {spaces.length > 0 && (
                <p id={help} className="mt-1 text-neutral-500">
                  {t("admin.deleteNextOwnerSpaces", { names: names(spaces) })}
                </p>
              )}
            </div>
          );
        }
        if (keptBecause) {
          return (
            <p key={id} className={warning}>
              {t(keptBecause === "members" ? "error.deleteTeamMembers" : "error.deleteTeamShared", { team })}
            </p>
          );
        }
        return (
          <div key={id} className="flex items-start gap-2 text-sm">
            <input
              id={`${help}-choice`}
              type="checkbox"
              className="mt-0.5"
              checked={choices[id] === true}
              onChange={(e) => choose(id, e.target.checked || undefined)}
              aria-describedby={help}
              disabled={disabled}
            />
            <div className="min-w-0">
              <label htmlFor={`${help}-choice`} className="block font-medium">
                {t("admin.deleteTeam", { team })}
              </label>
              <p id={help} className="text-neutral-500">
                {spaces.length ? t("admin.deleteTeamSpaces", { names: names(spaces) }) : t("admin.deleteTeamHelp")}
              </p>
            </div>
          </div>
        );
      })}
    </>
  );
}

/** Deletes someone's account for good, after a confirmation that says what goes with it. */
export function AdminUserDeletion({ user }: { user: Person }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="danger" aria-label={`${t("admin.deleteAccount")}: ${user.name}`} onClick={() => setOpen(true)} data-delete-account>
        {t("admin.deleteAccount")}
      </Button>
      {open && <DeletionDialog user={user} onClose={() => setOpen(false)} />}
    </>
  );
}

function DeletionDialog({ user, onClose }: { user: Person; onClose: () => void }) {
  const qc = useQueryClient();
  const info = useQuery({
    // Outside "admin", which is read again after the deletion.
    queryKey: ["account-deletion", user.id],
    queryFn: async () => (await api<{ deletion: AccountDeletionInfo }>(`/admin/users/${user.id}/deletion`)).deletion,
    staleTime: 0,
    gcTime: 0,
  });
  const [choices, setChoices] = useState<TeamChoices>({});
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const teams = info.data && teamDecisions(info.data, choices);
  const ready = !!teams && !busy && typed.trim().toLowerCase() === user.email.toLowerCase();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/admin/users/${user.id}`, { method: "DELETE", body: { email: typed, teams } satisfies DeleteUserInput });
    } catch (err) {
      setError(err);
      setBusy(false);
      // A refusal means that something changed since the dialog opened.
      await info.refetch();
      return;
    }
    onClose();
    await Promise.all([qc.invalidateQueries({ queryKey: ["admin"] }), qc.invalidateQueries({ queryKey: ["users"] })]);
  }

  return (
    <Modal title={t("admin.deleteTitle", { name: user.name })} onClose={onClose} locked={busy} trapFocus>
      <form onSubmit={submit} className="space-y-4">
        {info.data ? (
          <>
            <AccountDeletionDetails
              user={user}
              info={info.data}
              choices={choices}
              choose={(teamId, choice) => setChoices(({ [teamId]: _, ...others }) => (choice === undefined ? others : { ...others, [teamId]: choice }))}
              disabled={busy}
            />
            <label className="block text-sm">
              <span className="mb-1 block break-words">
                <Rich text={t("account.emptySpaceConfirm", { name: user.email })} />
              </span>
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                inputMode="email"
                disabled={busy}
                className="w-full rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm dark:border-neutral-700"
              />
            </label>
          </>
        ) : (
          !info.error && (
            <p role="status" className="text-sm text-neutral-500">
              {t("common.loading")}
            </p>
          )
        )}
        <div role="alert">
          <ErrorText error={error ?? info.error} />
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <CancelButton onClose={onClose} />
          <Button type="submit" variant="danger" disabled={!ready}>
            {t("admin.deleteAccount")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
