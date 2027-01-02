import { useContext, useEffect, useState } from "react";
import type { AccountConnection } from "../../../connection/types";
import type { PersonDirectory } from "../../model/people";
import { normalizeChoice } from "../../model/relationChoices";
import { AdvancedCellContext } from "./context";

type Account = Pick<AccountConnection, "identity" | "displayName"> | undefined;
export type PersonChoice = { id: string; name: string };

/** Without a server directory (older servers) the picker offers the signed-in account only, as it always did. */
export function personChoice(account: Account, people: Record<string, string>, selected: readonly string[], query: string) {
  // Person frames label cell values and can include accounts outside the browser's current directory.
  if (!account) return;
  const id = account.identity.userId;
  const name = account.displayName || people[id];
  if (!name || selected.includes(id) || !normalizeChoice(name).includes(normalizeChoice(query.trim()))) return;
  return { id, name };
}

/**
 * The people the picker offers besides those already chosen: the browser picker's list for this account (kept in
 * the replica, so it also works offline), in its order. A disabled or departed person isn't in it; a cell that already
 * names one keeps the name it was given (`people`).
 */
export function personChoices(
  directory: PersonDirectory,
  account: Account,
  people: Record<string, string>,
  selected: readonly string[],
  query: string,
): PersonChoice[] {
  if (directory === undefined) {
    const own = personChoice(account, people, selected, query);
    return own ? [own] : [];
  }
  if (!directory) return [];
  const terms = normalizeChoice(query.trim());
  return directory.users.filter(({ id, name }) => !selected.includes(id) && normalizeChoice(name).includes(terms)).map(({ id, name }) => ({ id, name }));
}

/** The name shown for a chosen person: the cell's label, then the directory, then the signed-in account. */
export function personName(id: string, account: Account, people: Record<string, string>, directory: PersonDirectory): string | undefined {
  return (id === account?.identity.userId && account?.displayName) || people[id] || directory?.users.find((user) => user.id === id)?.name || undefined;
}

/**
 * The picker's directory for the cell's database: the kept copy at once, then read again from the server when online.
 * `loading` is true until the kept copy has been read. `rowId`: the row the cell is in, in which not everybody may be named.
 */
export function usePersonDirectory(active = true, rowId?: string): { directory: PersonDirectory; loading: boolean } {
  const context = useContext(AdvancedCellContext);
  const model = active ? context?.model : undefined;
  const selection = context?.selection;
  const online = context?.online ?? false;
  const [state, setState] = useState<{ selection: typeof selection; directory: PersonDirectory }>();
  const [named, setNamed] = useState<{ rowId: string; users: readonly PersonChoice[] }>();
  useEffect(() => {
    if (!model || !selection || !rowId || !online) return;
    const abort = new AbortController();
    void model.people.ofRow(selection, rowId, abort.signal).then(
      (users) => !abort.signal.aborted && setNamed(users && { rowId, users }),
      () => undefined,
    );
    return () => abort.abort();
  }, [model, selection, rowId, online]);
  useEffect(() => {
    if (!model || !selection) return;
    let alive = true;
    let epoch = 0;
    const abort = new AbortController();
    const load = () => {
      const reading = ++epoch;
      void model.people.read(selection).then(
        (directory) => alive && reading === epoch && setState({ selection, directory }),
        () => alive && reading === epoch && setState({ selection, directory: null }),
      );
    };
    const stop = model.people.subscribe(load);
    load();
    if (online) void model.people.refresh(selection, abort.signal).then(load, load);
    return () => {
      alive = false;
      abort.abort();
      stop();
    };
  }, [model, selection, online]);
  if (!model || !selection) return { directory: undefined, loading: false };
  if (state?.selection !== selection) return { directory: model.people.supported() ? null : undefined, loading: true };
  // Without a connection all of them are offered. The server says why it doesn't take somebody.
  return { directory: state.directory && named && named.rowId === rowId ? named : state.directory, loading: false };
}
