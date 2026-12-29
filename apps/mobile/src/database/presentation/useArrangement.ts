import { useEffect, useState } from "react";
import type { PresentationDocument, PresentationPreview } from "../../reuse/presentation";
import type { DatabaseModel } from "../model";
import type { Arrangement } from "./arrangement";
import { newConditions } from "./editor";

/**
 * The arrangement as this iPad has it, kept up to date while the editor is open. Undefined: not read yet. Null: there is no
 * copy of the database. One that goes away stays as it was last seen, and can't be changed.
 */
export function useArrangement(model: DatabaseModel, databaseId: string, heldId?: string): Arrangement | null | undefined {
  const [arrangement, setArrangement] = useState<Arrangement | null>();
  useEffect(() => {
    let open = true;
    let reading = false;
    let again = false;
    const load = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      do {
        again = false;
        const next = await model.readArrangement(databaseId, heldId).catch(() => undefined);
        if (open && !again) setArrangement((last) => next ?? (last ? { ...last, editable: false } : null));
      } while (open && again);
      reading = false;
    };
    const stop = model.subscribeArrangement(() => void load());
    void load();
    return () => {
      open = false;
      stop();
    };
  }, [model, databaseId, heldId]);
  return arrangement;
}

const pause = 300;

/** What the new conditions do to the views. "later": the server can't be asked now. Undefined: nothing to say, or not known yet. */
export function useViewEffects(
  model: DatabaseModel,
  databaseId: string,
  draft: PresentationDocument,
  first: PresentationDocument,
  online: boolean,
): PresentationPreview | "later" | undefined {
  const changed = newConditions(draft, first);
  // Only the conditions matter: a change of the order asks nothing.
  const key = changed.length && changed.every(([, { isAnyOf }]) => isAnyOf.length) ? JSON.stringify({ ...draft, layouts: [] }) : "";
  const [answer, setAnswer] = useState<{ key: string; preview: PresentationPreview | "later" }>();
  useEffect(() => {
    if (!key || !online) return;
    const abort = new AbortController();
    const timer = setTimeout(
      () =>
        void model.arrangementPreview.ask(databaseId, JSON.parse(key) as PresentationDocument, abort.signal).then(
          (preview) => !abort.signal.aborted && setAnswer({ key, preview }),
          () => !abort.signal.aborted && setAnswer({ key, preview: "later" }),
        ),
      pause,
    );
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [model, databaseId, key, online]);
  if (!key) return;
  if (!online) return "later";
  return answer?.key === key ? answer.preview : undefined;
}
