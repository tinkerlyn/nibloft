import { useEffect, useState } from "react";
import type { SpaceCatalog } from "../sync/types";
import type { SyncEngine } from "../sync";
import { visibleSpaceCatalog } from "./presentation";

type Snapshot = { account: string; engine: SyncEngine; catalog?: SpaceCatalog; scope?: string; revision: number };

export function useSpaceCatalog(engine: SyncEngine | undefined, enabled: boolean, account: string) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    if (!engine || !enabled) return;
    let active = true;
    let revision = 0;
    const update = () => {
      const current = ++revision;
      void engine
        .readSpaceCatalog()
        .catch(() => undefined)
        .then((catalog) => {
          if (!active || current !== revision) return;
          setSnapshot((previous) => {
            // Loading the first snapshot or temporarily losing it must not remount the modal or drop a draft.
            const scope = catalog ? JSON.stringify([catalog.session, catalog.generation]) : previous?.scope;
            const replaced = previous && (previous.engine !== engine || (previous.scope && previous.scope !== scope));
            return { account, engine, catalog, scope, revision: (previous?.revision ?? 0) + (replaced ? 1 : 0) };
          });
        });
    };
    const stop = engine.subscribeSidebar(update, true);
    update();
    return () => {
      active = false;
      stop();
    };
  }, [account, engine, enabled]);
  return { catalog: visibleSpaceCatalog(enabled, account, engine, snapshot), revision: snapshot?.revision ?? 0 };
}
