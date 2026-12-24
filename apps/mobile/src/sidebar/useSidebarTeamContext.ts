import { useMemo } from "react";
import type { AccountConnection } from "../connection/types";
import type { PageTree } from "../sync";
import { useTeamDiscovery } from "../teams/discovery";

type Replica = { authorization: number; sidebarGuest: boolean; catalogReady: boolean; offline: boolean; tree: PageTree };

/** Only the sidebar workspace sections use the selection. Navigation and access use the full catalog. */
export function useSidebarTeamContext(account: AccountConnection, replica: Replica) {
  const { identity } = account;
  const enabled = replica.catalogReady && !replica.sidebarGuest && !account.recoveryPending && !account.deletionIntent;
  const online = account.state === "online" && !replica.offline;
  const access = JSON.stringify([
    replica.authorization,
    replica.tree.grantsPending === true,
    replica.tree.spaces.map(({ space }) => JSON.stringify([space.id, space.role])).sort(),
  ]);
  const { context, teams } = useTeamDiscovery(identity, enabled, online, access);
  return useMemo(() => (context === "all" ? undefined : { context, teams }), [context, teams]);
}
