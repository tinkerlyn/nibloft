import { readTimer, saveTimer } from "../core/store";
import { trackerInputSchema, trackerSchema, trackerColumnsValid, type DatabaseProperty, type TimerTracker, type TrackerFields } from "../../../reuse/timer";
import { mobileApiPrefix, type ConnectionClient, type RequestOptions } from "../../../connection/client";
import { ConnectionError } from "../../../connection/errors";
import { accountKey, type AccountIdentity, type ServerProfile } from "../../../connection/types";
import type { ReadTransaction, Replica } from "../../../storage";
import { workspacePolicyChange } from "../../../policy/file-access";
import { pendingAccessChange, visibleCommand } from "../../../policy/pending";
import { readCatalogState } from "../../../sync/catalog";
import { recoveryLocked } from "../../../sync/outbox";
import type { SyncEngine } from "../../../sync";
import type { CommandContext } from "../../../sync/types";
import { historyKey, listKey, readTrackingCache, trackingCacheTable, writeTrackingCache, type TrackerHistory, type TrackerList } from "./cache";
import { readTrackerAccess, requeueTrackerLogs, trackingWorkspace, trackingWorkspaceError, trackerRefreshChange, type TrackerAccess } from "./journal";
import { localTimerTime } from "./model";

export function hasTimerTracking(profile: ServerProfile | undefined) {
  const personal = profile?.descriptor.operations.personal;
  return personal?.timerSync === true && personal.timerTracking === true;
}

type Cached<T> = { fetchedAt: number; value: T };
type TrackerSpace = { id: string; name: string };
const spacesKey = "template-spaces";
type TrackingTarget = { tracker: string } | { database: string } | { workspace: string };
type TrackingView = {
  supported: boolean;
  online: boolean;
  renewal?: boolean;
  reuseNotice?: boolean;
  list?: Cached<TrackerList>;
  history?: Cached<TrackerHistory>;
  workspaces?: TrackerSpace[];
  policyBlocked?: boolean;
  access?: TrackerAccess;
  permitted?: { edit: string[]; history: string[] };
};
type Option = { id: string; title: string; fills?: Record<string, string[]> };
type Options = { options: Option[]; invalidSelection?: string[]; canCreate?: boolean };
const segment = encodeURIComponent;
const trackerPath = (id: string) => "/trackers/" + segment(id);

export class TrackingRemote {
  private loadingList?: Promise<void>;
  private disposed = false;

  constructor(
    private readonly replica: Replica,
    private readonly connection: ConnectionClient,
    private readonly identity: AccountIdentity,
    private readonly engine: Pick<SyncEngine, "onlineWriteContext" | "refreshSpaceCatalog" | "sync">,
  ) {}

  dispose() {
    this.disposed = true;
  }

  private connectionState() {
    const { accounts, profiles } = this.connection.getSnapshot();
    const account = accounts.find(({ identity }) => accountKey(identity) === accountKey(this.identity));
    const profile = profiles.find(({ profile }) => profile.issuer === this.identity.issuer && profile.instanceId === this.identity.instanceId);
    return {
      supported: !this.disposed && hasTimerTracking(profile?.profile),
      online: account?.state === "online" && !account.recoveryPending,
      renewal: profile?.profile.descriptor.operations.personal?.timerLogRenewal === true,
      reuseNotice: profile?.profile.descriptor.operations.personal?.timerLogReuseNotice === true,
    };
  }

  canRenew = () => this.connectionState().renewal;

  subscribe = (listener: () => void) => {
    const detach = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => [trackingCacheTable, "sync_catalog", "sync_frames", "sync_recovery", workspacePolicyChange].includes(table))) listener();
      if (changes.some(({ table }) => table === workspacePolicyChange) && this.connectionState().online) {
        void this.refresh().catch(() => undefined);
        void this.workspaces().catch(() => undefined);
      }
    });
    const connection = this.connection.subscribe(listener);
    return () => {
      detach();
      connection();
    };
  };

  read = async (id?: string): Promise<TrackingView> => {
    const { supported, online, renewal, reuseNotice } = this.connectionState();
    const context = supported && (await this.engine.onlineWriteContext());
    if (!context) return { supported, online };
    const replica = this.replica;
    return replica.readSnapshot(function* (tx) {
      if (yield* recoveryLocked(tx)) return { supported, online };
      const catalog = yield* readCatalogState(tx);
      if (catalog?.session !== context.session || catalog.reset || catalog.watermark.incarnation !== context.generation) return { supported, online };
      const list = yield* readTrackingCache<TrackerList>(tx, context, listKey);
      const trackers: TimerTracker[] = [];
      const databases: TrackerList["databases"] = [];
      let policyBlocked = false;
      const permitted: { edit: string[]; history: string[] } = { edit: [], history: [] };
      for (const tracker of list?.value.trackers ?? []) {
        const access = yield* readTrackerAccess(tx, replica, context, tracker.id);
        policyBlocked ||= access.reason === "plugins_off";
        if (access.reason) continue;
        trackers.push(tracker);
        permitted.edit.push(tracker.id);
        permitted.history.push(tracker.id);
      }
      for (const database of list?.value.databases ?? []) {
        const workspace = yield* trackingWorkspace(tx, database.id);
        if (workspace && !(yield* trackingWorkspaceError(tx, replica, context, workspace))) databases.push(database);
      }
      const spaces = yield* readTrackingCache<TrackerSpace[]>(tx, context, spacesKey);
      const workspaces: TrackerSpace[] = [];
      for (const space of spaces?.value ?? []) {
        if (!(yield* trackingTargetError(tx, replica, context, { workspace: space.id }))) workspaces.push(space);
      }
      const access = id ? yield* readTrackerAccess(tx, replica, context, id) : undefined;
      const history = id && access?.tracker && !access.reason ? yield* readTrackingCache<TrackerHistory>(tx, context, historyKey(id)) : undefined;
      return {
        supported, online, renewal, reuseNotice, list: list && { ...list, value: { trackers, databases } },
        history, access, permitted, workspaces, policyBlocked,
      };
    });
  };

  private async request<T>(path: string, context: CommandContext, options?: RequestOptions, ...targets: TrackingTarget[]): Promise<T> {
    const replica = this.replica;
    const beforeSend = async () => {
      const current = await this.engine.onlineWriteContext();
      const { supported, online } = this.connectionState();
      if (!supported || current?.session !== context.session || current.generation !== context.generation) throw new ConnectionError("cancelled");
      if (!online) throw new ConnectionError("offline");
      if (targets.length) await replica.readSnapshot(function* (tx) {
        for (const target of targets) {
          const reason = yield* trackingTargetError(tx, replica, context, target);
          if (reason) throw new ConnectionError("forbidden", { status: 403, serverCode: reason });
        }
      });
    };
    await beforeSend();
    const result = await this.connection.forAccount(this.identity).request<T>(mobileApiPrefix + "/personal/timer" + path, { ...options, beforeSend });
    if (result.notModified || result.data === undefined) throw new ConnectionError("malformed");
    await beforeSend();
    return result.data;
  }

  private async online() {
    const { supported, online } = this.connectionState();
    if (!supported) throw new ConnectionError("cancelled");
    if (!online) throw new ConnectionError("offline");
    const context = await this.engine.onlineWriteContext();
    if (!context) throw new ConnectionError("cancelled");
    return context;
  }

  private persist(context: CommandContext, key: string, data: unknown, beforeFetch = 0) {
    const allowed = () => this.connectionState().supported;
    return this.replica.write(function* (tx) {
      const catalog = yield* readCatalogState(tx);
      if (
        !allowed() ||
        (yield* recoveryLocked(tx)) ||
        catalog?.session !== context.session ||
        catalog.reset ||
        catalog.watermark.incarnation !== context.generation
      )
        return;
      yield* writeTrackingCache(tx, context, key, data, Date.now());
      if (key === listKey) {
        const { queued, shortLog } = yield* requeueTrackerLogs(tx, context, beforeFetch);
        if (shortLog) yield* saveTimer(tx, { ...(yield* readTimer(tx)), shortLog });
        return queued;
      }
    });
  }

  refresh = () => {
    this.loadingList ??= this.fetchList().finally(() => {
      this.loadingList = undefined;
    });
    return this.loadingList;
  };

  watchPendingLogs() {
    const refresh = () => void this.refreshPendingLogs().catch(() => undefined);
    const detach = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table, key }) => (table === "sync_outbox" && key === trackerRefreshChange) || table === pendingAccessChange)) refresh();
    });
    refresh();
    return detach;
  }

  private async refreshPendingLogs() {
    // An in-flight fetch may have started before this observation was recorded.
    await this.loadingList?.catch(() => undefined);
    const context = await this.online();
    const [pending] = await this.replica.read(
      `SELECT 1 FROM sync_outbox WHERE generation = ? AND state = 'not_sent'
       AND reason IN ('timer_tracker_needs_refresh', 'target_deleted', 'timer_log_expired')
       AND ${visibleCommand} AND json_extract(effect, '$.timer.log.candidate') IS NOT NULL LIMIT 1`,
      [context.generation],
    );
    if (pending) await this.refresh();
  }

  private async fetchList() {
    const context = await this.online();
    const [before] = await this.replica.read<{ sequence: number }>("SELECT coalesce(max(sequence), 0) AS sequence FROM sync_outbox");
    const [list, databases] = await Promise.all([
      this.request<{ trackers: unknown[] }>("/trackers", context),
      this.request<Pick<TrackerList, "databases">>("/databases", context),
    ]);
    const requeued = await this.persist(
      context,
      listKey,
      {
        trackers: list.trackers.map((tracker) => trackerSchema.parse(tracker)),
        databases: databases.databases,
      },
      before!.sequence,
    );
    if (requeued) void this.engine.sync().catch(() => undefined);
  }

  async columns(id: string) {
    return this.request<{ properties: DatabaseProperty[] }>("/databases/" + segment(id) + "/columns", await this.online(), undefined, { database: id });
  }

  private async pickerContext(id: string) {
    const { supported, online } = this.connectionState();
    const context = supported && (await this.engine.onlineWriteContext());
    if (!context) throw new ConnectionError("cancelled");
    const access = await this.replica.readSnapshot((tx) => readTrackerAccess(tx, this.replica, context, id));
    if (!access.tracker || access.reason) throw new ConnectionError("forbidden", { status: 403, serverCode: access.reason });
    return { context, online, tracker: access.tracker };
  }

  async pickerColumns(id: string, refresh: boolean) {
    const { context, online, tracker } = await this.pickerContext(id);
    const key = "columns:" + id;
    if (online && refresh) {
      try {
        const data = await this.columns(tracker.databaseId);
        await this.persist(context, key, { databaseId: tracker.databaseId, properties: data.properties });
        return data;
      } catch (error) {
        if (!(error instanceof ConnectionError) || !["offline", "timeout"].includes(error.code)) throw error;
      }
    }
    const cached = await this.replica.readSnapshot((tx) => readTrackingCache<{ databaseId: string; properties: DatabaseProperty[] }>(tx, context, key));
    if (cached?.value.databaseId !== tracker.databaseId) throw new ConnectionError("offline");
    return cached.value;
  }

  async addColumns(tracker: TimerTracker) {
    const { durationUnit, whenProperty, durationProperty } = tracker;
    return this.request<Pick<TimerTracker, "whenProperty" | "durationProperty">>(
      "/databases/" + segment(tracker.databaseId) + "/columns",
      await this.online(),
      { method: "POST", body: { durationUnit, whenProperty: whenProperty || null, durationProperty } },
      { database: tracker.databaseId },
    );
  }

  async save(tracker: TimerTracker) {
    const context = await this.online();
    const body = trackerInputSchema.parse(tracker);
    const { properties } = await this.columns(body.databaseId);
    if (!trackerColumnsValid({ ...body, id: tracker.id }, properties)) throw new ConnectionError("api_error", { serverCode: "timer_columns" });
    const list = await this.replica.readSnapshot((tx) => readTrackingCache<TrackerList>(tx, context, listKey));
    const existing = list?.value.trackers.some(({ id }) => id === tracker.id);
    await this.request(trackerPath(tracker.id), context, { method: "PUT", body }, { database: body.databaseId }, ...(existing ? [{ tracker: tracker.id }] : []));
    await this.fetchList();
  }

  async remove(id: string) {
    await this.request(trackerPath(id), await this.online(), { method: "DELETE" }, { tracker: id });
    await this.fetchList();
  }

  async workspaces() {
    const context = await this.online();
    const { workspaces } = await this.request<{ workspaces: TrackerSpace[] }>("/template-spaces", context);
    await this.persist(context, spacesKey, workspaces);
    return (await this.read()).workspaces ?? [];
  }

  async template(kind: "study" | "work", workspaceId: string) {
    const context = await this.online();
    const { workspaces } = await this.request<{ workspaces: { id: string }[] }>("/template-spaces", context);
    if (!workspaces.some(({ id }) => id === workspaceId)) throw new ConnectionError("forbidden");
    await this.request("/templates/" + kind, context, { method: "POST", body: { workspaceId } }, { workspace: workspaceId });
    await this.engine.refreshSpaceCatalog(true);
    await this.fetchList();
  }

  async history(id: string) {
    const context = await this.online();
    try {
      const [totals, history] = await Promise.all([
        this.request<Pick<TrackerHistory, "today" | "week">>(trackerPath(id) + "/totals?now=" + segment(localTimerTime(Date.now())), context, undefined, { tracker: id }),
        this.request<Pick<TrackerHistory, "entries">>(trackerPath(id) + "/history", context, undefined, { tracker: id }),
      ]);
      await this.persist(context, historyKey(id), { ...totals, ...history });
    } catch (error) {
      if (error instanceof ConnectionError && (error.details.status === 403 || error.details.status === 404)) {
        await this.replica.write(function* (tx) {
          yield* tx.run({ table: trackingCacheTable }, "DELETE FROM timer_tracking_cache WHERE key = ? AND session = ? AND generation = ?", [
            historyKey(id),
            context.session,
            context.generation,
          ]);
        });
      }
      throw error;
    }
  }

  async removeEntry(id: string, rowId: string) {
    await this.request("/log/" + segment(rowId) + "?trackerId=" + segment(id), await this.online(), { method: "DELETE" }, { tracker: id });
    await this.history(id);
  }

  async options(id: string, propertyId: string, query: string, fields: TrackerFields) {
    const selection = fields[propertyId];
    const search = new URLSearchParams({
      q: query,
      selected: Array.isArray(selection) ? selection.join(",") : String(selection ?? ""),
      filter: JSON.stringify(fields),
    });
    return this.request<Options>(trackerPath(id) + "/options/" + segment(propertyId) + "?" + search, await this.online(), undefined, { tracker: id });
  }

  async createOption(id: string, propertyId: string, title: string, fields: TrackerFields) {
    return (
      await this.request<{ option: Option }>(trackerPath(id) + "/options/" + segment(propertyId), await this.online(), {
        method: "POST",
        body: { title, fields },
      }, { tracker: id })
    ).option;
  }
}

function* trackingTargetError(tx: ReadTransaction, replica: Replica, context: CommandContext, target: TrackingTarget) {
  if ("tracker" in target) return (yield* readTrackerAccess(tx, replica, context, target.tracker)).reason;
  const workspace = "database" in target ? yield* trackingWorkspace(tx, target.database) : target.workspace;
  if (!workspace) return "no_permission";
  if ("workspace" in target) {
    const [frame] = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ? AND frame->>'role' IN ('editor', 'owner')", ["space:" + workspace]);
    if (!frame) return "no_permission";
  }
  return yield* trackingWorkspaceError(tx, replica, context, workspace);
}
