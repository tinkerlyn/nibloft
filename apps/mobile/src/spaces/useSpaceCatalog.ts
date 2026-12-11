import { useEffect, useState } from "react";
import type { SpaceCatalog } from "../sync/types";
import type { SyncEngine } from "../sync";
import { visibleSpaceCatalog } from "./presentation";

export function useSpaceCatalog(engine: SyncEngine | undefined, enabled: boolean, account: string) {
  const [snapshot, setSnapshot] = useState<{ account: string; engine: SyncEngine; catalog?: SpaceCatalog }>();
  useEffect(() => {
    if (!engine || !enabled) return;
    let active = true;
    let revision = 0;
    const update = () => {
      const current = ++revision;
      void engine.readSpaceCatalog().then(
        (catalog) => {
          if (active && current === revision) setSnapshot({ account, engine, catalog });
        },
        () => {
          if (active && current === revision) setSnapshot({ account, engine });
        },
      );
    };
    const stop = engine.subscribeSidebar(update, true);
    update();
    return () => {
      active = false;
      stop();
    };
  }, [account, engine, enabled]);
  return visibleSpaceCatalog(enabled, account, engine, snapshot);
}
