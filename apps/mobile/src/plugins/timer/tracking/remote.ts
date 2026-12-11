import { readTimer, saveTimer } from "../core/store";
import { trackerInputSchema, trackerSchema, trackerColumnsValid, type DatabaseProperty, type TimerTracker, type TrackerFields } from "../../../reuse/timer";
import { mobileApiPrefix, type ConnectionClient, type RequestOptions } from "../../../connection/client";
import { ConnectionError } from "../../../connection/errors";
import { accountKey, type AccountIdentity, type ServerProfile } from "../../../connection/types";
import type { Replica } from "../../../storage";
import { readCatalogState } from "../../../sync/catalog";
import { recoveryLocked } from "../../../sync/outbox";
import type { SyncEngine } from "../../../sync";
import type { CommandContext } from "../../../sync/types";
import { historyKey, listKey, readTrackingCache, trackingCacheTable, writeTrackingCache, type TrackerHistory, type TrackerList } from "./cache";
import { readTrackerAccess, requeueTrackerLogs, trackerRefreshChange, type TrackerAccess } from "./journal";
import { localTimerTime } from "./model";

export function hasTimerTracking(profile: ServerProfile | undefined) {
  const personal = profile?.descriptor.operations.personal;
  return personal?.timerSync === true && personal.timerTracking === true;
}

type Cached<T> = { fetchedAt: number; value: T };
type TrackingView = {
  supported: boolean;
  online: boolean;
  renewal?: boolean;
  reuseNotice?: boolean;
  list?: Cached<TrackerList>;
  history?: Cached<TrackerHistory>;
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
    private readonly engine: Pick<SyncEngine, "onlineWriteContext" | "sync">,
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
      if (changes.some(({ table }) => [trackingCacheTable, "sync_catalog", "sync_frames", "sync_recovery"].includes(table))) listener();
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
    return this.replica.readSnapshot(function* (tx) {
      if (yield* recoveryLocked(tx)) return { supported, online };
      const catalog = yield* readCatalogState(tx);
      if (catalog?.session !== context.session || catalog.reset || catalog.watermark.incarnation !== context.generation) return { supported, online };
      const list = yield* readTrackingCache<TrackerList>(tx, context, listKey);
      const permitted: { edit: string[]; history: string[] } = { edit: [], history: [] };
      for (const tracker of list?.value.trackers ?? []) {
        const { reason } = yield* readTrackerAccess(tx, context, tracker.id);
        if (!reason) permitted.edit.push(tracker.id);
        if (!reason) permitted.history.push(tracker.id);
      }
      const access = id ? yield* readTrackerAccess(tx, context, id) : undefined;
      const history = id && access?.tracker && !access.reason ? yield* readTrackingCache<TrackerHistory>(tx, context, historyKey(id)) : undefined;
      return { supported, online, renewal, reuseNotice, list, history, access, permitted };
    });
  };

  private async request<T>(path: string, context: CommandContext, options?: RequestOptions): Promise<T> {
    const beforeSend = async () => {
      const current = await this.engine.onlineWriteContext();
      const { supported, online } = this.connectionState();
      if (!supported || current?.session !== context.session || current.generation !== context.generation) throw new ConnectionError("cancelled");
      if (!online) throw new ConnectionError("offline");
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
      if (changes.some(({ table, key }) => table === "sync_outbox" && key === trackerRefreshChange)) refresh();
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
       AND reason IN ('timer_tracker_needs_refresh', 'timer_log_expired') AND json_extract(effect, '$.timer.log.candidate') IS NOT NULL LIMIT 1`,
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
    return this.request<{ properties: DatabaseProperty[] }>("/databases/" + segment(id) + "/columns", await this.online());
  }

  private async pickerContext(id: string) {
    const { supported, online } = this.connectionState();
    const context = supported && (await this.engine.onlineWriteContext());
    if (!context) throw new ConnectionError("cancelled");
    const access = await this.replica.readSnapshot((tx) => readTrackerAccess(tx, context, id));
    if (!access.tracker || access.reason) throw new ConnectionError("forbidden");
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
    );
  }

  async save(tracker: TimerTracker) {
    const context = await this.online();
    const body = trackerInputSchema.parse(tracker);
    const { properties } = await this.columns(body.databaseId);
    if (!trackerColumnsValid({ ...body, id: tracker.id }, properties)) throw new ConnectionError("api_error", { serverCode: "timer_columns" });
    await this.request(trackerPath(tracker.id), context, { method: "PUT", body });
    await this.fetchList();
  }

  async remove(id: string) {
    await this.request(trackerPath(id), await this.online(), { method: "DELETE" });
    await this.fetchList();
  }

  async workspaces() {
    return (await this.request<{ workspaces: { id: string; name: string }[] }>("/template-spaces", await this.online())).workspaces;
  }

  async template(kind: "study" | "work", workspaceId: string) {
    const context = await this.online();
    const { workspaces } = await this.request<{ workspaces: { id: string }[] }>("/template-spaces", context);
    if (!workspaces.some(({ id }) => id === workspaceId)) throw new ConnectionError("forbidden");
    await this.request("/templates/" + kind, context, { method: "POST", body: { workspaceId } });
    await this.fetchList();
  }

  async history(id: string) {
    const context = await this.online();
    try {
      const [totals, history] = await Promise.all([
        this.request<Pick<TrackerHistory, "today" | "week">>(trackerPath(id) + "/totals?now=" + segment(localTimerTime(Date.now())), context),
        this.request<Pick<TrackerHistory, "entries">>(trackerPath(id) + "/history", context),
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
    await this.request("/log/" + segment(rowId) + "?trackerId=" + segment(id), await this.online(), { method: "DELETE" });
    await this.history(id);
  }

  async options(id: string, propertyId: string, query: string, fields: TrackerFields) {
    const selection = fields[propertyId];
    const search = new URLSearchParams({
      q: query,
      selected: Array.isArray(selection) ? selection.join(",") : String(selection ?? ""),
      filter: JSON.stringify(fields),
    });
    return this.request<Options>(trackerPath(id) + "/options/" + segment(propertyId) + "?" + search, await this.online());
  }

  async createOption(id: string, propertyId: string, title: string, fields: TrackerFields) {
    return (
      await this.request<{ option: Option }>(trackerPath(id) + "/options/" + segment(propertyId), await this.online(), {
        method: "POST",
        body: { title, fields },
      })
    ).option;
  }
}
