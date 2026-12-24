import { useEffect, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, useOnline } from "../lib/api";
import { authorizationGeneration, authorizationVersion, subscribeAuthorization } from "../lib/offline-authorization";
import { sessionChanging, sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { useSession } from "../lib/session";
import { useWorkspaces } from "../lib/queries";
import { grantDirectoryContext, readTeamDirectory, readTeams, teamDirectoryKey, teamWorkspacesKey, type ShareTeam } from "./client";

export { teamDirectoryKey, teamWorkspacesKey } from "./client";

export function useTeamSessionScope() {
  const { user } = useSession();
  const stamp = useSyncExternalStore(subscribeToSessionChange, sessionStamp, () => "");
  useSyncExternalStore(subscribeAuthorization, authorizationVersion, () => 0);
  return JSON.stringify([globalThis.location?.origin, user?.id, stamp, authorizationGeneration()]);
}

export function useTeamWorkspaces(enabled = true) {
  const { user } = useSession();
  const scope = useTeamSessionScope();
  const discovery = useQuery({
    queryKey: [...teamWorkspacesKey, scope],
    queryFn: ({ signal }) => readTeams(user!.id, signal),
    enabled: enabled && !!user && user.role !== "guest" && !sessionChanging(),
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    networkMode: "always",
    retry: false,
    gcTime: 0,
  });
  return { discovery, scope };
}

export function useGrantDirectory(
  workspaceId: string, kind: "shares" | "members", id: string, hint: ShareTeam | undefined, enabled: boolean,
) {
  const { user } = useSession();
  const online = useOnline();
  const qc = useQueryClient();
  const { discovery, scope } = useTeamWorkspaces(enabled && hint === undefined);
  const workspaces = useWorkspaces();
  const resource = JSON.stringify([kind, id, scope, workspaceId]);
  const current = discovery.isSuccess && !discovery.isFetching ? discovery.data : undefined;
  const { team, instance } = grantDirectoryContext(
    hint, current, workspaceId, !!workspaces.data?.some(({ id }) => id === workspaceId), user?.role === "guest",
  );
  // Keep the restriction when a later read omits the hint or stops listing the workspace.
  const [restriction, setRestriction] = useState<{ resource: string; fromHint: boolean }>();
  const knownRestriction = restriction?.resource === resource ? restriction : undefined;
  if (enabled && team?.grantsOnly && (!knownRestriction || (hint !== undefined && !knownRestriction.fromHint))) {
    setRestriction({ resource, fromHint: hint !== undefined });
  }
  const missingRestrictedHint = hint === undefined && knownRestriction?.fromHint;
  const available = !!user && enabled && online && !sessionChanging() && !missingRestrictedHint;
  const directory = useQuery({
    queryKey: [...teamDirectoryKey, scope, team?.id],
    queryFn: ({ signal }) => readTeamDirectory(user!.id, team!.id, signal),
    enabled: available && !!team,
    networkMode: "always",
    refetchOnMount: "always",
    refetchOnReconnect: "always",
    retry: false,
    gcTime: 0,
  });
  const refusal = directory.error instanceof ApiError && [401, 403, 404].includes(directory.error.status) ? directory.error : null;
  useEffect(() => {
    if (refusal) void qc.invalidateQueries({ queryKey: [kind, id, scope], exact: true });
  }, [qc, refusal, kind, id, scope]);
  const data = available && team && directory.isSuccess && !directory.isFetching ? directory.data : undefined;
  const loading = available && (team ? directory.isFetching : !instance && hint === undefined && discovery.isFetching);
  return {
    team: available ? team : undefined,
    instance: available && instance && (hint !== undefined || !knownRestriction),
    directory: data,
    directoryVersion: data ? directory.dataUpdatedAt : 0,
    loading,
  };
}

export function mergeDirectoryEntries<T extends { id: string; name: string }>(instance: readonly T[], team: readonly { id: string; name: string }[] = []) {
  const ids = new Set(instance.map(({ id }) => id));
  return [...instance, ...team.filter(({ id }) => !ids.has(id))];
}
