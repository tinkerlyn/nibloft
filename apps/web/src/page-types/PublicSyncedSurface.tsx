import { useState, useSyncExternalStore, type ReactNode } from "react";
import { t } from "@nibloft/shared";
import { useSurfaceStatus } from "../surface/store";
import type { SyncedSurfaceStore } from "../surface/sync/engine";
import { useSurfaceStore } from "../surface/sync/useSurfaceStore";
import { Opening } from "./Opening";
import type { PublicSurfaceProps } from "./registry";
import { SurfaceStatus, UnsupportedSurface } from "./SurfaceStatus";

interface Props {
  type: "notebook" | "whiteboard";
  children: (store: SyncedSurfaceStore) => ReactNode;
}

/** A public Notebook or Whiteboard once it can be drawn, and before that nothing, that it is opening, or what is wrong. */
export function PublicSyncedSurface({ page, token, type, children }: Pick<PublicSurfaceProps, "page" | "token"> & Props) {
  const store = useSurfaceStore(page.id, { type, publicToken: token });
  return store ? (
    <Body store={store} type={type}>
      {children}
    </Body>
  ) : (
    <Opening type={type} />
  );
}

function Body({ store, type, children }: Props & { store: SyncedSurfaceStore }) {
  const status = useSurfaceStatus(store);
  // A whiteboard comes together with what is on it, as for someone signed in (SyncedSurface.tsx).
  const read = useSyncExternalStore(store.subscribe, () => store.getScopes().every((scope) => scope.deletedAt || store.isScopeLoaded(scope.id)));
  const [opened, setOpened] = useState(false);
  const ready = store.isReady() && (opened || read || type !== "whiteboard");
  if (ready && !opened) setOpened(true);
  if (status.error === "version") return <UnsupportedSurface />;
  const error =
    status.error === "access"
      ? t("public.unavailable")
      : status.error === "rate_limit"
        ? t("surfaceSync.rateLimited")
        : status.error === "server"
          ? t("surfaceSync.error")
          : status.disconnected
            ? t("offline.unavailable")
            : null;
  return (
    <Opening type={type} ready={ready || !!error}>
      {ready ? children(store) : <SurfaceStatus>{error}</SurfaceStatus>}
    </Opening>
  );
}
