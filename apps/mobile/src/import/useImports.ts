import { useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";
import { accountKey, type AccountConnection, type ServerProfile } from "../connection/types";
import type { PageTree, SyncEngine } from "../sync";
import { openAccountDatabaseModel } from "../sync/native";
import { importOptions, sameDestination, type Destination } from "./destinations";
import { openImports } from "./native";

export function useImports(
  account: AccountConnection,
  server: ServerProfile | undefined,
  replica: {
    tree: PageTree;
    profile?: { role: string };
    engine?: SyncEngine;
    offline: boolean;
  },
) {
  const capability = server?.descriptor.operations.contentAdmin?.import === true;
  const { tree, profile, engine, offline } = replica;
  // A guest is never in a space. Keep the disabled entry available when the
  // first launch after a restart is offline.
  const role = profile?.role ?? (tree.spaces.length ? "member" : undefined);
  const options = useMemo(() => importOptions(tree, role, capability), [tree, role, capability]);
  const enabled = options.files.length > 0;
  const online = !offline && account.state === "online";
  const key = accountKey(account.identity);
  const [opened, setOpened] = useState<{ key: string; engine: SyncEngine; runtime: Awaited<ReturnType<typeof openImports>> }>();
  const runtime = opened?.key === key && opened.engine === engine ? opened.runtime : undefined;
  useEffect(() => {
    let current = true;
    if (capability && engine) {
      const { identity } = account;
      void openImports(identity, engine, async (databaseId) => (await openAccountDatabaseModel(identity)).refreshForViewing({ databaseId }))
        .then((runtime) => {
          if (current) setOpened({ key, engine, runtime });
        })
        .catch(() => undefined);
    }
    return () => {
      current = false;
    };
  }, [account.identity, engine, capability, key]);
  useEffect(() => {
    if (!runtime || !capability) return;
    const update = () => {
      runtime.jobs.connected(online && AppState.currentState !== "background");
      void runtime.jobs.tick().catch(() => undefined);
    };
    update();
    const listener = AppState.addEventListener("change", update);
    const timer = setInterval(update, 1_500);
    return () => {
      listener.remove();
      clearInterval(timer);
    };
  }, [runtime, online, capability]);
  async function canWrite(destination: Destination) {
    if (!engine) return false;
    const committed = await engine.readPageTree();
    const available = importOptions(committed, role, capability);
    return (destination.databaseId ? available.csv : available.files).some((option) => sameDestination(option, destination));
  }
  return { ...options, online, runtime: enabled ? runtime : undefined, projection: server?.descriptor.operations.database?.projection === true, itemKeys: server?.descriptor.operations.database?.itemKeys === true, canWrite };
}
