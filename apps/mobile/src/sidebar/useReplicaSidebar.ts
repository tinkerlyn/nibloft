import { useEffect, useMemo, useState } from "react";
import { profileApi } from "../account/profile/api";
import { isCurrentAccountProfile, lostSidebarMembership, useAccountProfile } from "../account/profile/current";
import { connection, onConnectionPathChanged } from "../connection/runtime";
import { accountKey, type AccountConnection } from "../connection/types";
import type { GallerySnapshot } from "../gallery/creation";
import type { NotSent, PageTree, SyncEngine } from "../sync";
import { openAccountSync, retainCoverPreparation, wakeAccountSync } from "../sync/native";
import { sidebarOffline } from "./connectivity";
import { SidebarEdits } from "./edits";
import { emptyTree, type SidebarTree } from "./model";
import { projectSidebarTree } from "./projection";
import { useSidebarTeamContext } from "./useSidebarTeamContext";

type ReplicaSidebar = {
  current(): boolean;
  catalogReady: boolean;
  tree: PageTree;
  gallerySnapshot?: GallerySnapshot;
  pending: Awaited<ReturnType<SyncEngine["readPendingPageCommands"]>>;
  held: NotSent[];
  /** Changes made here are locked: the person may not edit what they belong to now. */
  locked: boolean;
};

const empty: ReplicaSidebar = { current: () => false, catalogReady: false, tree: emptyTree, pending: [], held: [], locked: false };

export function useReplicaSidebar(account: AccountConnection, prefetchProfile = true) {
  const { identity } = account;
  const key = accountKey(identity);
  // A return to the same account starts a new subscription lifetime.
  const lifetime = useMemo(() => ({}), [key]);
  const [openedEngine, setEngine] = useState<{ lifetime: object; engine: SyncEngine }>();
  const engine = openedEngine?.lifetime === lifetime ? openedEngine.engine : undefined;
  const [snapshot, setReplica] = useState<ReplicaSidebar & { lifetime: object }>();
  const replica = snapshot?.lifetime === lifetime ? snapshot : empty;
  const signed = useAccountProfile(identity, connection);
  const { profile, authorization, requiresProfile } = signed;
  const [image, setImage] = useState<{ lifetime: object; url: string; data: string }>();
  const avatar = image?.lifetime === lifetime && image.url === profile?.avatarUrl ? image.data : undefined;
  const [available, setAvailable] = useState(true);
  const [error, setError] = useState(false);
  const edits = useMemo(() => engine && new SidebarEdits(engine), [engine]);
  useEffect(() => {
    const listener = onConnectionPathChanged(setAvailable);
    return () => listener.remove();
  }, []);
  const offline = sidebarOffline(account.state, available);
  const canPrefetch = prefetchProfile && account.state === "online" && !offline;

  useEffect(() => {
    const releaseCover = retainCoverPreparation(identity);
    let current = true;
    let detach: (() => void) | undefined;
    void openAccountSync(identity).then(
      (opened) => {
        if (!current) return;
        setEngine({ lifetime, engine: opened });
        let revision = 0;
        let hadSpaces = false;
        let reading = false;
        let dirty = false;
        const update = () => {
          if (!current) return;
          // Invalidate native events synchronously, including while a read is in flight.
          const version = ++revision;
          if (reading) {
            dirty = true;
            return;
          }
          reading = true;
          void Promise.all([opened.readSidebarSnapshot(), opened.readPendingPageCommands(), opened.readNotSent(), opened.readChangesLocked()])
            .then(
              ([{ catalogReady, tree, gallery }, pending, held, locked]) => {
                if (current && !dirty) {
                  if (hadSpaces && !tree.spaces.length) lostSidebarMembership(identity);
                  hadSpaces = tree.spaces.length > 0;
                  setError(false);
                  setReplica({
                    lifetime,
                    current: () => current && version === revision,
                    catalogReady,
                    gallerySnapshot: gallery,
                    tree: projectSidebarTree(tree),
                    pending,
                    held,
                    locked,
                  });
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
  }, [identity, lifetime]);

  const catalogGuest = replica.tree.sidebar && replica.tree.spaces.length === 0;
  // An offline catalog can establish membership only before a signed role
  // or an authorization change supersedes it.
  const signedGuest = profile ? profile.role === "guest" : requiresProfile;
  const guest = signedGuest ?? catalogGuest === true;
  const grantsCurrent = () => replica.current() && isCurrentAccountProfile(identity, signed);
  const sidebarGuest = guest || (!profile && !replica.tree.sidebar);
  const workspaceContext = useSidebarTeamContext(account, { ...replica, authorization, sidebarGuest, offline });
  const sidebarTree = useMemo<SidebarTree>(() => (workspaceContext ? { ...replica.tree, workspaceContext } : replica.tree), [replica.tree, workspaceContext]);
  const loaded = snapshot?.lifetime === lifetime || error;
  useEffect(() => {
    if (!canPrefetch || !loaded) return;
    const controller = new AbortController();
    const api = profileApi(connection.forAccount(identity), identity);
    void api.read(controller.signal).catch(() => undefined);
    return () => controller.abort();
  }, [identity, canPrefetch, loaded, account.displayName, authorization, catalogGuest]);

  const url = profile?.avatarUrl;
  useEffect(() => {
    if (!canPrefetch || !url) return;
    const controller = new AbortController();
    const api = profileApi(connection.forAccount(identity), identity);
    void api.avatar(url, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setImage({ lifetime, url, data });
      },
      () => {},
    );
    return () => controller.abort();
  }, [identity, lifetime, canPrefetch, url]);

  function send() {
    if (!offline) void engine?.sync();
    else if (account.state === "offline") wakeAccountSync(identity);
  }

  return {
    ...replica,
    tree: sidebarTree,
    engine,
    edits,
    profile,
    authorization,
    signed,
    signedGuest,
    grantsCurrent,
    guest,
    sidebarGuest,
    avatar,
    offline,
    canPrefetch,
    error,
    send,
  };
}
