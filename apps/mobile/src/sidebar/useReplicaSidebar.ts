import { useEffect, useMemo, useState } from "react";
import { profileApi, type Profile } from "../account/profile/api";
import { connection, onConnectionPathChanged } from "../connection/runtime";
import type { AccountConnection } from "../connection/types";
import type { NotSent, PageTree, SyncEngine } from "../sync";
import { openAccountSync, retainCoverPreparation } from "../sync/native";
import { sidebarOffline } from "./connectivity";
import { SidebarEdits } from "./edits";
import { emptyTree } from "./model";
import { projectSidebarTree } from "./projection";

type ReplicaSidebar = {
  catalogReady: boolean;
  tree: PageTree;
  pending: Awaited<ReturnType<SyncEngine["readPendingPageCommands"]>>;
  held: NotSent[];
};

const empty: ReplicaSidebar = { catalogReady: false, tree: emptyTree, pending: [], held: [] };

export function useReplicaSidebar(account: AccountConnection) {
  const { identity } = account;
  const [engine, setEngine] = useState<SyncEngine>();
  const [replica, setReplica] = useState(empty);
  const [profile, setProfile] = useState<Profile>();
  const [avatar, setAvatar] = useState<string>();
  const [available, setAvailable] = useState(true);
  const [error, setError] = useState(false);
  const edits = useMemo(() => engine && new SidebarEdits(engine), [engine]);
  useEffect(() => {
    const listener = onConnectionPathChanged(setAvailable);
    return () => listener.remove();
  }, []);
  const offline = sidebarOffline(account.state, available);
  const canPrefetch = account.state === "online" && !offline;

  useEffect(() => {
    const releaseCover = retainCoverPreparation(identity);
    let current = true;
    let detach: (() => void) | undefined;
    void openAccountSync(identity).then(
      (opened) => {
        if (!current) return;
        setEngine(opened);
        let reading = false;
        let dirty = false;
        const update = () => {
          if (reading) {
            dirty = true;
            return;
          }
          reading = true;
          void Promise.all([opened.readSidebarSnapshot(), opened.readPendingPageCommands(), opened.readNotSent()])
            .then(
              ([{ catalogReady, tree }, pending, held]) => {
                if (current && !dirty) {
                  setError(false);
                  setReplica({ catalogReady, tree: projectSidebarTree(tree), pending, held });
                }
              },
              () => {
                if (current) setError(true);
              },
            )
            .finally(() => {
              reading = false;
              if (current && dirty) {
                dirty = false;
                update();
              }
            });
        };
        detach = opened.subscribeSidebar(update, true);
        update();
      },
      () => {
        if (current) setError(true);
      },
    );
    return () => {
      current = false;
      releaseCover();
      detach?.();
    };
  }, [identity]);

  useEffect(() => {
    if (!canPrefetch) return;
    const controller = new AbortController();
    const api = profileApi(connection.forAccount(identity), identity);
    void api
      .read(controller.signal)
      .then(async (person) => {
        if (controller.signal.aborted) return;
        setProfile(person);
        if (person.avatarUrl) {
          const image = await api.avatar(person.avatarUrl, controller.signal);
          if (!controller.signal.aborted) setAvatar(image);
        } else {
          setAvatar(undefined);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [identity, canPrefetch, account.displayName]);

  function send() {
    if (!offline) void engine?.sync();
  }

  return { ...replica, engine, edits, profile, avatar, offline, canPrefetch, error, send };
}
