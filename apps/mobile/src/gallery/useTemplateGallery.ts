import { useMemo, useState } from "react";
import { accountKey, type AccountConnection, type ServerProfile } from "../connection/types";
import { canRestoreScene } from "../scenes/policy";
import type { useReplicaSidebar } from "../sidebar/useReplicaSidebar";
import { supportsGallery } from "./creation";

export function useTemplateGallery(account: AccountConnection, replica: ReturnType<typeof useReplicaSidebar>, server?: ServerProfile) {
  const key = accountKey(account.identity);
  const { guest, sidebarGuest, profile, catalogReady, authorization, error, gallerySnapshot, engine } = replica;
  // sidebarGuest already applies signed demotions and invalidation ahead of the offline catalog.
  const allowed = canRestoreScene(account) && !sidebarGuest && (!!profile || (catalogReady && !error));
  // A palette dismissal may finish after a switch, even A → B → A. Bind it and the
  // open sheet to this uninterrupted period of access, never to the next one.
  const scope = useMemo(() => (allowed ? { key, authorization } : undefined), [allowed, key, authorization]);
  const [opened, setOpened] = useState<typeof scope>();
  // An offline grant is enough to browse and review the queue. Creation also
  // needs a signed identity for this authorization and a matching discovery.
  const signed = profile?.id === account.identity.userId && (profile.role === "member" || profile.role === "admin");
  const enabled =
    signed &&
    // A background probe from offline retains the same signed authorization.
    (account.state === "online" || account.state === "offline" || account.state === "connecting") &&
    server?.issuer === account.identity.issuer &&
    server.instanceId === account.identity.instanceId &&
    supportsGallery(server.descriptor.operations.commands);
  const creation =
    allowed && !error && catalogReady && gallerySnapshot && engine && (enabled || gallerySnapshot.status)
      ? { snapshot: gallerySnapshot, engine, enabled, send: replica.send }
      : undefined;
  return {
    allowed,
    creation,
    role: profile?.role ?? (guest ? "guest" : allowed ? "member" : undefined),
    visible: !!scope && opened === scope,
    open: () => setOpened(scope),
    close: () => setOpened(undefined),
  } as const;
}
