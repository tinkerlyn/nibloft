import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import type { DatabaseProperty, MessageKey } from "../../reuse/database";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { PropertyEditError } from "./definition";
import type { PropertyAction } from "./writes";

export type Columns = NonNullable<Awaited<ReturnType<DatabaseModel["readColumns"]>>>;
/** Changes one column from what it is now. Resolves to whether that was saved. */
export type ChangeColumn = (change: (current: DatabaseProperty) => PropertyAction | undefined) => Promise<boolean>;

const problems = {
  unavailable: "mobileProperty.unavailable",
  changed: "mobileProperty.changed",
  base: "mobileProperty.refresh",
  waiting: "mobileProperty.waiting",
  limit: "mobileForm.limit",
} as const satisfies Record<PropertyEditError["reason"], MessageKey>;

/**
 * The columns for the editor, and their changes one after the other: each starts from what the one before left, as
 * people tap faster than the iPad stores. A change set off by closing the sheet still goes through.
 */
export function useColumns(model: DatabaseModel, selection: DatabaseSelection, send: () => void) {
  const { t } = useAccountPresentation();
  const [columns, setColumns] = useState<Columns | null>();
  const [problem, setProblem] = useState<MessageKey>();
  const open = useRef(false);
  const reading = useRef(0);
  const last = useRef<Promise<unknown>>(Promise.resolve());

  const load = useCallback(async () => {
    const version = ++reading.current;
    const next = await model.readColumns(selection).catch(() => undefined);
    if (open.current && version === reading.current) setColumns(next ?? null);
  }, [model, selection]);
  useEffect(() => {
    open.current = true;
    const stop = model.subscribeColumns(() => void load());
    void load();
    return () => {
      open.current = false;
      stop();
    };
  }, [load, model]);

  const run = (change: (columns: Columns) => Promise<unknown>): Promise<boolean> => {
    const release = model.protectViewing(selection);
    const attempt = async (left: number): Promise<void> => {
      const now = await model.readColumns(selection);
      if (!now) throw new PropertyEditError("unavailable", "This database does not permit property changes.");
      try {
        await change(now);
      } catch (error) {
        // An earlier change can be sent, or a download arrive, in the middle of this one.
        if (!left || !(error instanceof PropertyEditError) || error.reason !== "changed") throw error;
        await attempt(left - 1);
      }
    };
    const result = last.current
      .then(() => attempt(2))
      .then(
        async () => {
          send();
          if (open.current) setProblem(undefined);
          await load();
          return true;
        },
        (error: unknown) => {
          const key = error instanceof PropertyEditError ? problems[error.reason] : "mobileSidebar.editFailed";
          if (open.current) setProblem(key);
          else Alert.alert(t(key));
          return false;
        },
      )
      .finally(release);
    last.current = result;
    return result;
  };

  return {
    /** Null: they can't be changed here any more. */
    columns,
    problem,
    clearProblem: () => setProblem(undefined),
    create: (id: string, input: (columns: Columns) => unknown) => run((now) => model.createProperty(selection, id, input(now))),
    change: (id: string, make: Parameters<ChangeColumn>[0]) =>
      run(async ({ properties }) => {
        const current = properties.find((property) => property.id === id);
        const action = current && make(current);
        if (action) await model.changeProperty(selection, action);
      }),
    move: (id: string, step: 1 | -1) =>
      run(async ({ properties }) => {
        const order = properties.map((property) => property.id);
        const from = order.indexOf(id);
        if (from < 0 || !order[from + step]) return;
        [order[from], order[from + step]] = [order[from + step]!, order[from]!];
        await model.changeProperty(selection, { kind: "move", order });
      }),
  };
}
