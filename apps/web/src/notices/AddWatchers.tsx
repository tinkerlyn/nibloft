import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { UserPlus } from "lucide-react";
import { t, type AddableWatcher, type WatchInfo } from "@nibloft/shared";
import { Avatar } from "../components/Avatar";
import { toastError } from "../components/Toasts";
import { ErrorText } from "../components/ui";
import { api } from "../lib/api";
import { useAddableWatchers, watchKey } from "./queries";

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase();

/** Adds others to those who watch a page. */
export function AddWatchers({ pageId }: { pageId: string }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState("");
  return (
    <div className="mt-2">
      {open ? (
        <People pageId={pageId} onAdded={setDone} />
      ) : (
        <button
          type="button"
          className="-mx-1 flex w-full items-center gap-2 rounded px-1 py-1 text-left text-neutral-600 hover:bg-neutral-100 touch:min-h-11 dark:text-neutral-300 dark:hover:bg-neutral-800"
          onClick={() => setOpen(true)}
          data-add-watchers
        >
          <UserPlus size={16} aria-hidden /> {t("watch.add")}
        </button>
      )}
      <p role="status" className="text-xs text-neutral-600 dark:text-neutral-400">
        {done}
      </p>
    </div>
  );
}

function People({ pageId, onAdded }: { pageId: string; onAdded: (text: string) => void }) {
  const qc = useQueryClient();
  const { data: people, error } = useAddableWatchers(pageId);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const ready = !!people;
  useEffect(() => {
    if (ready) input.current?.focus({ preventScroll: true });
  }, [ready]);
  if (!people) return error ? <ErrorText error={error} /> : <p className="text-neutral-500">{t("common.loading")}</p>;

  async function add({ id, name }: AddableWatcher) {
    if (busy) return;
    setBusy(true);
    try {
      const now = await api<WatchInfo>(`/pages/${pageId}/watch/people`, { method: "POST", body: { userIds: [id] } });
      await qc.cancelQueries({ queryKey: watchKey(pageId) });
      qc.setQueryData(watchKey(pageId), now);
      qc.setQueryData<AddableWatcher[]>([...watchKey(pageId), "people"], (old) => old?.filter((one) => one.id !== id));
      setText("");
      onAdded(t("watch.added", { name }));
      // The button that was pressed is gone.
      input.current?.focus({ preventScroll: true });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  if (!people.length) return <p className="text-xs text-neutral-600 dark:text-neutral-400">{t("watch.addNobody")}</p>;
  const wanted = plain(text.trim());
  const found = people.filter(({ name }) => plain(name).includes(wanted));
  return (
    <div className="space-y-2">
      <input
        ref={input}
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={t("watch.findPerson")}
        aria-label={t("watch.findPerson")}
        className="w-full rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 outline-none focus:border-blue-500 touch:min-h-11 dark:border-neutral-700"
      />
      {found.length ? (
        <ul className="max-h-48 overflow-y-auto" data-addable>
          {found.map((person) => (
            <li key={person.id}>
              <button
                type="button"
                className="flex w-full min-w-0 items-center gap-2 rounded px-1 py-1 text-left hover:bg-neutral-100 touch:min-h-11 dark:hover:bg-neutral-800"
                onClick={() => void add(person)}
                aria-label={t("watch.addPerson", { name: person.name })}
              >
                <Avatar name={person.name} url={person.avatarUrl} size={20} />
                <span className="truncate">{person.name}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-neutral-600 dark:text-neutral-400">{t("watch.addNoMatch")}</p>
      )}
      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t("watch.addHelp")}</p>
    </div>
  );
}
