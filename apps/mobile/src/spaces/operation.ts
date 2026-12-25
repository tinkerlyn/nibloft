import { ConnectionError, isTerminal } from "../connection/errors";
import { abortable, assertActive } from "../connection/http";
import type { SyncEngine } from "../sync";
import type { CommandContext } from "../sync/types";
import { includeTeamEntries, sameShareTeam } from "../teams/directory";
import { spaceWriteScope, type SpaceAdminClient, type SpaceAttempt, type SpaceChange } from "./admin";

type Services = {
  engine: Pick<SyncEngine, "spaceAdmin" | "refreshSpaceCatalog" | "removeConfirmedSpace" | "newSpaceAdminKey">;
  client: SpaceAdminClient;
  accountId: string;
  scope?: CommandContext;
  beforeReserve?: () => Promise<void>;
  onCreated?: (id: string) => void;
  guard: (change: SpaceChange) => void | Promise<void>;
};

const unavailableReceipts = ["expired", "mobile_generation_changed", "idempotency_key_reused", "clock_skew", "mobile_route_not_allowed"];

function definitiveRefusal(error: unknown): error is ConnectionError {
  if (!(error instanceof ConnectionError) || isTerminal(error)) return false;
  const { status } = error.details;
  return status !== undefined && status >= 400 && status < 500 && ![401, 408, 425, 429].includes(status);
}

export class SettledSpaceWrite extends ConnectionError {
  readonly outcomeUnknown: boolean;

  constructor(error: ConnectionError, replayingTeamCreation = false) {
    super(error.code, error.details);
    this.outcomeUnknown =
      !error.details.serverCode ||
      unavailableReceipts.includes(error.details.serverCode) ||
      (replayingTeamCreation && error.details.serverCode === "not_found");
  }
}

/** The server's receipt, and never an observed catalog change, settles a dispatched write. */
export async function writeSpace(
  { engine, client, accountId, guard, scope, beforeReserve, onCreated }: Services,
  change: SpaceChange | undefined,
  signal: AbortSignal,
  retryKey?: string,
) {
  const store = engine.spaceAdmin;
  if (store.sending) throw new ConnectionError("locked");
  store.sending = true;
  try {
    let attempt = change ? undefined : await store.pending(retryKey);
    assertActive(signal);
    if (change) {
      if ((await store.attempts()).some((saved) => spaceWriteScope(saved.change) === spaceWriteScope(change))) throw new ConnectionError("locked");
      await guard(change);
      const creatingInTeam = change.kind === "create" && change.teamId !== undefined;
      const catalog = await abortable(creatingInTeam ? engine.refreshSpaceCatalog(true) : engine.refreshSpaceCatalog(), signal);
      assertActive(signal);
      if (creatingInTeam && catalog.refreshDeferred) throw new ConnectionError("cancelled");
      if (scope && (catalog.session !== scope.session || catalog.generation !== scope.generation)) {
        throw new ConnectionError("cancelled", { serverCode: "mobile_generation_changed" });
      }
      const space = "space" in change && catalog.spaces.find(({ id }) => id === change.space);
      const selfLeave = change.kind === "member" && change.grant.id === accountId && change.grant.role === null;
      if (change.kind !== "create" && (!space || (!selfLeave && space.role !== "owner"))) {
        throw new ConnectionError("forbidden");
      }
      if ((change.kind === "member" || change.kind === "group") && change.pickerTeam) {
        const team = change.pickerTeam;
        await client.assertSession(catalog.session, signal);
        const membership = await client.read(change.space, signal);
        const unavailable = () => new ConnectionError("forbidden", { serverCode: "share_team_changed" });
        if (!sameShareTeam(team, membership.team) || !membership.members.some(({ userId, role }) => userId === accountId && role === "owner")) {
          throw unavailable();
        }
        const directory = await client.directory(team, signal);
        const entries =
          change.kind === "member" ? directory.members : team.grantsOnly ? directory.groups : includeTeamEntries(await client.groups(signal), directory.groups);
        if (!entries.some(({ id }) => id === change.grant.id)) throw unavailable();
      }
      await beforeReserve?.();
      assertActive(signal);
      await guard(change);
      assertActive(signal);
      attempt = { key: engine.newSpaceAdminKey(), generation: catalog.generation, change, spaceName: space ? space.name : undefined };
      await store.put(attempt);
    }
    if (!attempt) return;
    let created: string | undefined;
    while (true) {
      const current: SpaceAttempt = attempt;
      const beforeSend = async () => {
        assertActive(signal);
        store.assertAvailable();
        await guard(current.change);
        assertActive(signal);
      };
      await beforeSend();
      let creation: Awaited<ReturnType<SpaceAdminClient["send"]>>;
      try {
        creation = await client.send(current, signal, beforeSend);
      } catch (error) {
        if (!signal.aborted && definitiveRefusal(error)) {
          await store.clear(current.key);
          await engine.refreshSpaceCatalog(true).catch(() => undefined);
          throw new SettledSpaceWrite(error, !change && current.change.kind === "create" && current.change.teamId !== undefined);
        }
        throw error;
      }
      assertActive(signal);
      if (current.change.kind === "create" && creation && !creation.accessLost && current.change.icon) {
        // Record the second request atomically with settlement of the first receipt.
        created = creation.id;
        attempt = {
          key: engine.newSpaceAdminKey(),
          generation: current.generation,
          change: { kind: "identity", space: creation.id, icon: current.change.icon },
          spaceName: current.change.name,
        };
        await store.put(attempt, current.key);
        // Creation is settled even if the separate icon request loses its reply.
        onCreated?.(created);
        continue;
      }
      const completed = current.change;
      const leaving = completed.kind === "member" && completed.grant.id === accountId && completed.grant.role === null;
      if (completed.kind === "delete" || leaving) {
        await engine.removeConfirmedSpace(completed.space, current.generation, leaving ? "leave" : "delete");
      }
      await store.clear(current.key);
      assertActive(signal);
      const refreshed = await engine.refreshSpaceCatalog(leaving || completed.kind === "delete" || creation?.accessLost).then(
        (catalog) => !catalog.refreshDeferred,
        () => false,
      );
      return { created: creation?.accessLost ? undefined : (creation?.id ?? created), accessLost: creation?.accessLost, refreshed };
    }
  } finally {
    store.sending = false;
  }
}
