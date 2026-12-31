import Constants from "expo-constants";
import { AppState } from "react-native";
import { CryptoDigestAlgorithm, digestStringAsync } from "expo-crypto";
import { notifications, type Authorization } from "../../modules/notifications";
import { ConnectionError, record } from "../connection/errors";
import { connection, nativeWireTransport, onConnectionPathChanged, partitionId } from "../connection/runtime";
import { accountKey, profileKey, type AccountIdentity } from "../connection/types";
import { tIn, currentLocale } from "../reuse/i18n";
import { replicaStorage } from "../storage/expo";
import { Queue } from "../storage/transaction";
import { openAccountSync } from "../sync/native";
import {
  allowNotifications,
  bindSender,
  bindingBlocked,
  bindingEpoch,
  notificationBindings,
  reserveBinding,
  retireAccountNotifications,
  retireBinding,
  retryNotificationCleanup,
} from "./cleanup";
import { pushConfig, supportsPush } from "./config";
import { apnsEnrollmentPayloadSchema, parsePushBody, planPushMaintenance, type PushAlertKind } from "./contract";
import {
  alertId,
  eventKey,
  fetchPending,
  listPending,
  presentPending,
  readRemoteAlert,
  removeAccountAlerts,
  resolveTap,
  type DeliveryAccount,
  type RemoteReceipt,
  type TapFailure,
} from "./delivery";
import { asCommit, asProof, Enrollment, needsReplacementKey, type PushState, type PushStatus, type StateStore } from "./enrollment";
import { categories, failure, firstCategories, readRegistration, registration, type Registration, type PendingEvent, type PushRequest } from "./protocol";
import { compatibleRelay, relayTransport } from "./relay";
import { reminderSource } from "./reminder-source";
import { deliveryLedger, pushStore } from "./store";

const now = () => Math.floor(Date.now() / 1000);
const serial = new Queue();
const statuses = new Map<string, NotificationSettings>();
const listeners = new Set<() => void>();
const empty: NotificationSettings = { categories: [], status: "off", loading: true };
const timedOut = 30;
const build = [Constants.expoConfig?.version, Constants.expoConfig?.ios?.buildNumber, pushConfig?.topic, pushConfig?.environment].join("/");
let authorization: Authorization = "undetermined";
let foreground = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let registered = false;
let relayCompatible: boolean | undefined;
let relayCheckedAt = 0;
let drainQueued = false;
let cycleQueued = false;
let nextCycleAt = 0;
let tapListener: ((tap: NotificationTap) => void) | undefined;
let queuedTap: NotificationTap | undefined;
const remoteReceipts = new Map<string, { installationId: string; eventHandle: string; receipt: RemoteReceipt }>();

export type NotificationSettings = {
  categories: readonly PushAlertKind[];
  status: PushStatus;
  loading?: boolean;
  quiet?: boolean;
  /** Something that is on isn't sent yet: the server or its relay is older. */
  notYet?: boolean;
};
export type NotificationTap = { account: AccountIdentity; event: PendingEvent } | { failure: TapFailure; account?: AccountIdentity };

export const categoryLabels = {
  reminder_due: "account.email_reminders",
  comment_reply: "account.email_replies",
  mention: "account.email_mentions",
  assigned: "account.email_assigned",
  watched: "account.email_watched",
} as const;
/** What is on when notifications are switched on for the first time. What one watches changes often, so that is a choice. */
const defaultCategories: readonly PushAlertKind[] = ["assigned", "mention", "comment_reply", "reminder_due"];
const alertCopy = {
  reminder_due: "mobilePush.reminderAlert",
  comment_reply: "mobilePush.replyAlert",
  mention: "mobilePush.mentionAlert",
  assigned: "mobilePush.assignedAlert",
  watched: "mobilePush.watchedAlert",
} as const;

export const readSettings = (identity: AccountIdentity) => statuses.get(accountKey(identity)) ?? empty;
export function subscribeSettings(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function publish(identity: AccountIdentity, state: PushState, status = state.status ?? "off") {
  const displayStatus = status === "denied" ? status : !pushConfig ? "buildUnavailable" : relayMismatch(identity) ? "relayMismatch" : status;
  const categories =
    displayStatus === "relayMismatch" || displayStatus === "buildUnavailable" ? state.categories.filter((kind) => kind === "reminder_due") : state.categories;
  const view = {
    categories,
    status: displayStatus,
    quiet: authorization === "provisional" && categories.length > 0,
    notYet: categories.some((kind) => state.notYet?.includes(kind)),
  };
  const key = accountKey(identity);
  const old = statuses.get(key);
  if (old?.status === view.status && old.quiet === view.quiet && old.notYet === view.notYet && old.categories.join() === view.categories.join()) return;
  statuses.set(key, view);
  for (const listener of listeners) listener();
}

const isAuthorized = () => authorization === "authorized" || authorization === "provisional";
const snapshot = () => connection.getSnapshot();
function accountEntry(identity: AccountIdentity) {
  return snapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity));
}
function signedIn(identity: AccountIdentity) {
  const entry = accountEntry(identity);
  return !!entry && ["online", "offline", "connecting"].includes(entry.state) && !entry.recoveryPending && !entry.deletionIntent;
}
function profile(identity: AccountIdentity) {
  return snapshot().profiles.find((entry) => profileKey(entry.profile) === profileKey(identity));
}
function relayMismatch(identity: AccountIdentity) {
  const operation = profile(identity)?.profile.descriptor.operations.push;
  return !!pushConfig && !!operation?.relayOrigin && operation.relayOrigin !== pushConfig.relayOrigin;
}
const pinned = (identity: AccountIdentity) => {
  const entry = profile(identity);
  return !!entry && entry.state !== "server_identity_changed" && entry.state !== "upgrade_required" && supportsPush(entry.profile, pushConfig);
};

async function accountStore(identity: AccountIdentity) {
  const replica = await replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });
  return { store: pushStore(replica), ...deliveryLedger(replica) };
}

type Account = Awaited<ReturnType<typeof accountStore>> & {
  identity: AccountIdentity;
  partition: string;
  state: PushState;
  server: PushRequest;
  session: () => Promise<string | undefined>;
  live(): boolean;
};

async function open(identity: AccountIdentity): Promise<Account | undefined> {
  if (!signedIn(identity)) return;
  // This also checks the on-disk recovery journal and the sync slot's freeze flag.
  await openAccountSync(identity);
  const partition = await partitionId(identity);
  const ledger = await accountStore(identity);
  const epoch = bindingEpoch(partition);
  const account = await connection.pinAccount(identity);
  const live = () => signedIn(identity) && !bindingBlocked(partition) && bindingEpoch(partition) === epoch;
  return {
    identity,
    partition,
    state: await ledger.store.read(),
    ...ledger,
    server: account.requestPush,
    live,
    session: async () => {
      const result = await account.request<unknown>("/api/mobile/v1/sessions/current", { timeoutMs: 4800 });
      if (result.notModified) return;
      const { session, user } = record(result.data);
      const id = record(session).id;
      if (record(user).id === identity.userId && typeof id === "string" && id.length > 0 && id.length <= 128) return id;
    },
  };
}

function copyFor(kind: PushAlertKind) {
  const locale = currentLocale();
  return { title: tIn(locale, alertCopy[kind]), body: tIn(locale, "mobilePush.openApp") };
}

function delivery(account: Account): DeliveryAccount | undefined {
  const { state, partition, identity } = account;
  if (!state.installationId || !state.receipt || !state.categories.length || !isAuthorized() || !pinned(identity) || !account.live()) return;
  return {
    partition,
    installationId: state.installationId,
    // Also what was switched on in the browser since the last look. Not what was switched off here and the server doesn't know yet.
    categories: categories.filter((kind) => state.categories.includes(kind) || (state.known && !state.known.includes(kind))),
    seen: account.seen,
    claim: account.claim,
    rememberReminder: account.rememberReminder,
    server: account.server,
    live: () => account.live() && isAuthorized() && pinned(identity),
    copy: async (event) => copyFor(event.kind),
  };
}

function scheduleCycle(at: number) {
  if (!foreground || (timer && nextCycleAt <= at)) return;
  clearTimeout(timer);
  nextCycleAt = at;
  timer = setTimeout(
    () => {
      timer = undefined;
      requestCycle();
    },
    Math.max(100, (at - now()) * 1000),
  );
}

function requestCycle() {
  if (cycleQueued || !foreground) return;
  cycleQueued = true;
  void serial
    .add(async () => {
      cycleQueued = false;
      await runCycle();
    })
    .catch(() => undefined);
}

async function stopPush(account: Account, next: PushState) {
  await retireBinding(account.partition);
  await account.store.write(next);
  account.state = next;
  publish(account.identity, next);
}

function preserved(state: PushState, status: PushStatus) {
  const { categories, before, defaults, lastRecoveryAt, initialAttempts, initialHourAt, challenges } = state;
  return { categories, before, defaults, lastRecoveryAt, initialAttempts, initialHourAt, challenges, status };
}

export async function loadNotificationSettings(identity: AccountIdentity) {
  if (!notifications || !signedIn(identity)) return;
  // The choice may have been changed in the browser.
  requestCycle();
  const { store } = await accountStore(identity);
  const state = await store.read();
  const status = await notifications.authorization();
  if (statuses.has(accountKey(identity)) || !signedIn(identity)) return;
  const effective =
    state.categories.length && status === "denied" ? "denied" : state.categories.length && !pinned(identity) ? "serverUnavailable" : state.status;
  publish(identity, state, effective);
}

export const changeCategory = (identity: AccountIdentity, kind: PushAlertKind, enabled: boolean) =>
  change(identity, enabled, (state) => ({ categories: [...state.categories.filter((entry) => entry !== kind), ...(enabled ? [kind] : [])] }));

/** All of them at once: on again, it is what it was before. */
export const switchNotifications = (identity: AccountIdentity, enabled: boolean) =>
  change(identity, enabled, ({ categories: chosen, before }) =>
    enabled ? { categories: before?.length ? before : [...defaultCategories], before: undefined } : { categories: [], before: chosen },
  );

function change(identity: AccountIdentity, enabled: boolean, choose: (state: PushState) => Pick<PushState, "categories" | "before">) {
  return serial.add(async () => {
    const native = notifications;
    if (!native || !signedIn(identity)) return;
    if (!pushConfig || relayMismatch(identity)) {
      const { store } = await accountStore(identity);
      // Only reminders are the iPad's own. The permission is asked for nothing else.
      if (choose(await store.read()).categories.includes("reminder_due") !== enabled) return;
      if (enabled && (await native.isForeground()) && (await native.authorization()) === "undetermined") await native.requestAuthorization();
      if (!signedIn(identity)) return;
      const state = await store.read();
      const others = state.categories.filter((kind) => kind !== "reminder_due");
      const next: PushState = { ...state, categories: enabled ? [...others, "reminder_due"] : others };
      await store.write(next);
      publish(identity, next, (await native.authorization()) === "denied" && enabled ? "denied" : next.status);
      return;
    }
    const account = await open(identity);
    if (account && signedIn(identity) && !account.state.installationId && bindingBlocked(account.partition)) {
      // Switched off a moment ago, which the server and the relay don't all know yet. It is set up anew after that.
      const next = { ...account.state, ...choose(account.state) };
      const state: PushState = { ...next, status: next.categories.length ? "finishing" : "off" };
      if (enabled && (await native.isForeground()) && (await native.authorization()) === "undetermined") await native.requestAuthorization();
      await account.store.write(state);
      publish(identity, state);
      requestCycle();
      return;
    }
    if (!account?.live()) return;
    const { categories: old } = account.state;
    let next: PushState = { ...account.state, ...choose(account.state) };
    const chosen = next.categories;
    if (enabled && next.status === "consentAgain") next = { ...next, status: "finishing" };
    if (!chosen.length) {
      await stopPush(account, preserved(next, "off"));
    } else {
      if (enabled && (await native.isForeground()) && (await native.authorization()) === "undetermined" && account.live() && !relayMismatch(identity)) {
        await native.requestAuthorization();
      }
      if (!account.live()) return;
      await account.store.write(next);
      publish(identity, next, next.status);
      const gone = old.filter((kind) => !chosen.includes(kind));
      if (gone.length) await removeAccountAlerts(native, account.partition, undefined, gone);
    }
    requestCycle();
  });
}

function relay() {
  return pushConfig && relayTransport(pushConfig.relayOrigin, nativeWireTransport);
}

function canEnroll(account: Account) {
  return foreground && account.live() && account.state.categories.length > 0 && isAuthorized() && pinned(account.identity);
}

function enrollmentRequest(account: Account, request: PushRequest): PushRequest {
  return (...args) => {
    if (!canEnroll(account)) throw new Error("Push session unavailable");
    return request(...args);
  };
}

function enrollment(account: Account, route: NonNullable<typeof pushConfig>, request: PushRequest) {
  const native = notifications!;
  const checked: StateStore = {
    read: account.store.read,
    async write(state) {
      if (!account.live()) throw new Error("Push account unavailable");
      const next = state.status === "versionUnavailable" ? { ...state, blockedBuild: build } : state;
      await account.store.write(next);
      account.state = next;
      publish(account.identity, next);
    },
  };
  return new Enrollment({
    store: checked,
    server: enrollmentRequest(account, account.server),
    relay: enrollmentRequest(account, request),
    instanceId: account.identity.instanceId,
    route: { topic: route.topic, environment: route.environment },
    now,
    bind: (sender, installationId) => bindSender(account.partition, sender, installationId),
    crypto: { sign: (bytes) => native.sign(account.partition, bytes), hmac: native.hmac.bind(native) },
  });
}

async function syncRegistration(account: Account, route: NonNullable<typeof pushConfig>, request: PushRequest) {
  const native = notifications!;
  let state = account.state;
  if (!canEnroll(account) || state.status === "consentAgain") return;
  const server = enrollmentRequest(account, account.server);
  if (state.status === "versionUnavailable") {
    if (state.blockedBuild === build) return;
    state = { ...state, status: "finishing", blockedBuild: undefined };
    await account.store.write(state);
    account.state = state;
  }
  if (!registered) {
    registered = true;
    await native.register();
  }
  const time = now();
  if (state.retryAt && state.retryAt > time) {
    if (state.retryAt - time <= timedOut) scheduleCycle(state.retryAt);
    return;
  }
  if (needsReplacementKey(state)) {
    await stopPush(account, preserved(state, "finishing"));
    scheduleCycle(time + 1);
    return;
  }
  if (state.status === "installationLimit" || state.recovery === "refused") return;
  const sessionId = await account.session();
  if (!sessionId || !canEnroll(account)) return;
  if (state.sessionId && state.sessionId !== sessionId) {
    await stopPush(account, { ...preserved(state, "consentAgain"), categories: [], before: state.categories });
    return;
  }
  if (state.attempt?.step === "commit" || state.attempt?.step === "proof") return;
  if (!state.installationId) {
    await reserveBinding(account.partition, route.relayOrigin);
    const installationId = await native.ensureKey(account.partition);
    if (!canEnroll(account)) return;
    account.state = { ...state, installationId, sessionId, status: "finishing" };
    await account.store.write(account.state);
  } else if ((await native.readKey(account.partition)) !== state.installationId) {
    const response = await server("DELETE", registration, JSON.stringify({ installationId: state.installationId }));
    if (response.status === 204) await stopPush(account, { ...preserved(state, "consentAgain"), categories: [], before: state.categories });
    return;
  }
  if (!account.state.attempt) {
    const response = await server("GET", registration);
    if (response.status !== 200) {
      const detail = failure(response);
      const next = {
        ...account.state,
        status: response.status === 503 ? ("serverUnavailable" as const) : ("setupFailed" as const),
        retryAt: now() + Math.max(5, detail.retrySeconds),
      };
      await account.store.write(next);
      account.state = next;
      publish(account.identity, next);
      return;
    }
    const registrationState = readRegistration(response.body);
    if (!registrationState || !account.live()) return;
    if (!registrationState.available) {
      publish(account.identity, account.state, "serverUnavailable");
      return;
    }
    if (registrationState.installationId && registrationState.installationId !== account.state.installationId) {
      const response = await server("DELETE", registration, JSON.stringify({ installationId: registrationState.installationId }));
      if (response.status === 204) scheduleCycle(time + 1);
      return;
    }
    if (registrationState.receipt && account.state.sender && account.state.sender !== registrationState.receipt.instanceHandle) {
      await stopPush(account, { ...preserved(state, "consentAgain"), categories: state.categories.filter((kind) => kind === "reminder_due") });
      return;
    }
    if (registrationState.status === "unregistered" && account.state.receipt) {
      // A receipt retained locally may belong to a binding cleared by feedback or a restored server.
      await stopPush(account, { ...preserved(state, "consentAgain"), categories: state.categories.filter((kind) => kind === "reminder_due") });
      return;
    }
    if (registrationState.status === "lapsed" || registrationState.status === "stale") {
      account.state = { ...account.state, status: "paused" };
      await account.store.write(account.state);
    }
    if (!(await syncCategories(account, registrationState, server))) return;
    if (!account.state.sender && !account.state.intent) {
      await enrollment(account, route, request).prepare(account.state);
      if (needsReplacementKey(account.state)) {
        await stopPush(account, preserved(account.state, "finishing"));
        scheduleCycle(now() + 1);
        return;
      }
    }
  }
  publish(account.identity, account.state);
}

/**
 * The choice of kinds is changed here and in the browser. Of each kind that change counts which the other side doesn't know
 * yet; changed on both, that of the iPad. False: everything was switched off in the browser, and it is off now.
 */
async function syncCategories(account: Account, { installationId, categories: theirs, sends }: Registration, server: PushRequest) {
  const { state } = account;
  const takes = sends ? categories : firstCategories;
  const notYet = categories.filter((kind) => !(sends ?? firstCategories).includes(kind));
  if (!installationId) {
    if (state.notYet?.join() !== notYet.join()) await saveState(account, { ...state, notYet });
    return true;
  }
  const base = state.known ?? theirs;
  const chosen = categories.filter((kind) => {
    const here = state.categories.includes(kind);
    return !takes.includes(kind) || here !== base.includes(kind) ? here : theirs.includes(kind);
  });
  const gone = state.categories.filter((kind) => !chosen.includes(kind));
  if (!chosen.length) {
    await stopPush(account, preserved({ ...state, categories: [], before: state.categories }, "off"));
    return false;
  }
  if (gone.length || chosen.length !== state.categories.length) {
    await saveState(account, { ...state, categories: chosen });
    await removeAccountAlerts(notifications!, account.partition, undefined, gone);
  }
  let known = theirs;
  const wanted = chosen.filter((kind) => takes.includes(kind));
  if ([...theirs].sort().join() !== [...wanted].sort().join()) {
    const reply = await server("PATCH", registration, JSON.stringify({ installationId, categories: wanted }));
    if (reply.status === 404) await saveState(account, { ...account.state, intent: undefined });
    if (reply.status !== 200) return true;
    known = wanted;
  }
  if (state.known?.join() !== known.join() || state.notYet?.join() !== notYet.join()) await saveState(account, { ...account.state, known, notYet });
  return true;
}

async function saveState(account: Account, state: PushState) {
  if (!account.live()) return;
  account.state = state;
  await account.store.write(state);
}

async function collectAccounts(rediscover: boolean) {
  const entries = await Promise.all(snapshot().accounts.map(async (entry) => ({ ...entry, partition: await partitionId(entry.identity) })));
  const binds = await notificationBindings();
  const known = new Set(entries.map(({ partition }) => partition));
  for (const binding of binds) {
    if (!known.has(binding.partition) && !binding.retiring) await retireBinding(binding.partition, true).catch(() => undefined);
  }
  const accounts = await Promise.all(
    entries.map(async ({ identity, state, deletionIntent, recoveryPending, partition }) => {
      const binding = binds.find((entry) => entry.partition === partition);
      if (state === "signed_out" || state === "needs_sign_in" || recoveryPending) {
        if (binding && (!binding.retiring || !binding.serverDone)) await retireAccountNotifications(identity).catch(() => undefined);
        return;
      }
      if (state === "server_identity_changed" || deletionIntent === "confirmed") {
        if (binding && !binding.retiring) await retireAccountNotifications(identity).catch(() => undefined);
        return;
      }
      if (!signedIn(identity)) {
        if (notifications) await removeAccountAlerts(notifications, partition, binding?.installationId).catch(() => undefined);
        return;
      }
      if (!binding?.retiring) allowNotifications(partition);
      const account = await open(identity).catch(() => undefined);
      if (!account) return;
      if (!binding && account.state.installationId) {
        // Cleanup was durable and may have finished during a forced quit before the replica was cleared.
        await notifications?.deleteKey(partition);
        account.state = { ...preserved(account.state, "consentAgain"), categories: account.state.categories.filter((kind) => kind === "reminder_due") };
        await account.store.write(account.state);
      }
      if (rediscover && account.state.categories.length && pushConfig) {
        await connection.checkServerProfile(identity).catch(() => undefined);
      }
      return account;
    }),
  );
  return accounts.filter((account): account is Account => account !== undefined);
}

async function maintain(accounts: Account[], route: NonNullable<typeof pushConfig>, request: PushRequest) {
  const native = notifications!;
  const { value: token, status } = await native.token();
  const time = now();
  const hash = token ? await digestStringAsync(CryptoDigestAlgorithm.SHA256, token) : undefined;
  const ready = accounts.filter(
    ({ state, identity, live }) =>
      state.categories.length &&
      state.sender &&
      pinned(identity) &&
      live() &&
      state.status !== "consentAgain" &&
      state.status !== "versionUnavailable" &&
      state.status !== "installationLimit",
  );
  if (status === "unavailable") {
    for (const account of accounts) if (canEnroll(account)) publish(account.identity, account.state, "setupFailed");
    return;
  }
  // An outstanding challenge owns the single foreground slot until it is processed or expires.
  const inFlight =
    ready.find(({ state }) => state.attempt?.step === "start" && state.attempt.accepted) ??
    ready.find(({ state }) => state.attempt && (!state.retryAt || state.retryAt <= time));
  if (inFlight) {
    const state = inFlight.state;
    if (state.retryAt && state.retryAt > time) return scheduleCycle(state.retryAt);
    const controller = enrollment(inFlight, route, request);
    const proof = asProof(state);
    const commit = asCommit(state);
    if (commit) await controller.commit(commit);
    else if (proof) await controller.proof(proof);
    else if (token && hash) await controller.start(state, token, hash);
    else return;
    const next = inFlight.state;
    const waiting = next.attempt?.step === "start" && next.attempt.accepted;
    if (waiting) scheduleCycle(next.attempt?.step === "start" ? next.attempt.deadline : time + 1);
    else if (next.retryAt && next.retryAt > time) scheduleCycle(next.retryAt);
    else scheduleCycle(time + 1);
    return;
  }
  if (!token || !hash) return;
  const candidates = ready.filter(
    ({ state }) =>
      !state.attempt &&
      (!state.retryAt || state.retryAt <= time) &&
      (!state.initialAttempts || state.initialAttempts < 3 || (state.initialHourAt ?? 0) <= time - 3600 || !!state.receipt),
  );
  const { next, deferred } = planPushMaintenance({
    profiles: candidates.map(({ partition, state }) => ({
      profileId: partition,
      instanceHandle: state.sender!,
      leaseExpiresAt: state.status === "paused" || state.tokenHash !== hash ? undefined : state.receipt?.expiresAt,
      lastRenewalAt: state.lastRenewalAt,
      lastRecoveryAt: state.lastRecoveryAt,
      commitRetry: state.recovery,
    })),
    // Keep timed-out and retired starts in the budget while the replica is available.
    challenges: accounts.flatMap(({ state }) => state.challenges ?? []),
    now: time,
  });
  for (const decision of deferred) {
    if (decision.reason === "recovery_limit") {
      const account = candidates.find(({ partition }) => partition === decision.profileId)!;
      publish(account.identity, account.state, "attention");
    }
  }
  const account = candidates.find(({ partition }) => partition === next?.profileId);
  if (!account) return;
  if (next?.action === "recover") {
    await stopPush(account, { ...preserved(account.state, "finishing"), lastRecoveryAt: time });
  } else {
    await enrollment(account, route, request).start(account.state, token, hash);
  }
  if (account.state.status === "consentAgain" && account.state.installationId) {
    await stopPush(account, { ...preserved(account.state, "consentAgain"), categories: account.state.categories.filter((kind) => kind === "reminder_due") });
  }
  const state = account.state;
  if (state.attempt?.step === "start" && state.attempt.accepted) scheduleCycle(state.attempt.deadline);
  else if (state.retryAt && state.retryAt - time <= timedOut) scheduleCycle(state.retryAt);
  else if (!state.retryAt && state.status !== "installationLimit" && state.status !== "versionUnavailable") scheduleCycle(time + 1);
}

async function runCycle() {
  const native = notifications;
  if (!native || !pushConfig) return;
  await connection.initialize();
  authorization = await native.authorization();
  const accounts = await collectAccounts(true);
  const bindings = await notificationBindings();
  if (!isAuthorized()) {
    for (const account of accounts) {
      if (account.state.installationId && account.live()) await stopPush(account, preserved(account.state, "denied"));
      else if (account.state.categories.length) {
        await removeAccountAlerts(native, account.partition);
        publish(account.identity, account.state, authorization === "denied" ? "denied" : "off");
      }
    }
    for (const binding of bindings) await removeAccountAlerts(native, binding.partition, binding.installationId);
  }
  await retryNotificationCleanup(new Map(accounts.map((account) => [account.partition, account.server])));
  if (!foreground) return;
  for (const account of accounts) if (relayMismatch(account.identity)) publish(account.identity, account.state, "relayMismatch");
  if (!isAuthorized()) return;
  const updated = await notificationBindings();
  if (bindings.some((entry) => entry.retiring && !updated.some((item) => item.partition === entry.partition))) {
    // Deleting another profile's installation can release the token-wide limit.
    for (const account of accounts)
      if (account.state.status === "installationLimit") {
        account.state = { ...account.state, status: "finishing" };
        await account.store.write(account.state);
      }
    scheduleCycle(now() + 1);
  }
  const active = accounts.filter(({ partition }) => !updated.some((item) => item.partition === partition && item.retiring));
  const request = relay();
  const config = pushConfig;
  for (const account of active) {
    const operation = profile(account.identity)?.profile.descriptor.operations.push;
    if (account.state.installationId && config && operation && operation.relayOrigin !== config.relayOrigin && account.live()) {
      await stopPush(account, { ...preserved(account.state, "consentAgain"), categories: account.state.categories.filter((kind) => kind === "reminder_due") });
      scheduleCycle(now() + 1);
    }
  }
  if (config && request && active.some(canEnroll)) {
    if (relayCompatible === undefined || !relayCompatible || now() - relayCheckedAt > 300) {
      relayCompatible = await compatibleRelay(request).catch(() => false);
      relayCheckedAt = now();
    }
    if (relayCompatible) {
      await Promise.all(active.map((account) => syncRegistration(account, config, request).catch(() => undefined)));
      await maintain(active, config, request).catch(() => undefined);
    } else {
      for (const account of active) if (account.state.categories.length) publish(account.identity, account.state, "serverUnavailable");
    }
  } else {
    for (const account of active)
      if (account.state.categories.length && account.state.status !== "consentAgain") {
        publish(account.identity, account.state, "serverUnavailable");
      }
  }
  for (const account of active)
    if (!account.state.categories.length && account.state.status !== "consentAgain") publish(account.identity, account.state, "off");
  await fetchAlerts(accounts);
}

async function fetchAlerts(accounts: Account[]) {
  const native = notifications;
  if (!native || !isAuthorized()) return false;
  const result = await Promise.all(
    accounts
      .map(async (account) => {
        const target = delivery(account);
        if (!target || (await account.session()) !== account.state.sessionId || !target.live()) return false;
        const batch = await fetchPending(target);
        if (!batch) return false;
        const time = now();
        const receipts = new Map<string, RemoteReceipt>();
        for (const [key, remote] of remoteReceipts) {
          if (remote.receipt.receivedAt + 240 <= time) remoteReceipts.delete(key);
          else if (remote.installationId === target.installationId) receipts.set(remote.eventHandle, remote.receipt);
        }
        return presentPending(native, target, batch.events, time, now, { ...batch, receipts, withdraw: true });
      })
      .map((operation) => operation.catch(() => false)),
  );
  return result.some(Boolean);
}

function sendTap(result: NotificationTap) {
  if (tapListener) tapListener(result);
  else queuedTap = result;
}

export function subscribeNotificationTaps(listener: (tap: NotificationTap) => void) {
  tapListener = listener;
  if (queuedTap) {
    listener(queuedTap);
    queuedTap = undefined;
  }
  return () => {
    if (tapListener === listener) tapListener = undefined;
  };
}

export async function notificationList(identity: AccountIdentity) {
  const account = await open(identity);
  const target = account && delivery(account);
  if (!account || !target || (await account.session()) !== account.state.sessionId) return [];
  const events = await listPending(target);
  const bySource = new Map<string, PendingEvent>();
  for (const event of events) {
    const previous = bySource.get(eventKey(event));
    if (!previous || (!previous.eventHandle && event.eventHandle)) bySource.set(eventKey(event), event);
  }
  return [...bySource.values()];
}

export function openNotification(identity: AccountIdentity, handle: string) {
  void serial.add(async () => tap(await collectAccounts(false), undefined, undefined, { identity, handle })).catch(() => sendTap({ failure: "retry" }));
}

async function tap(
  accounts: Account[],
  payload?: string,
  localId?: string,
  explicit?: { identity: AccountIdentity; handle: string },
  scheduledReminder = false,
) {
  const remote = payload ? readRemoteAlert(payload) : undefined;
  const bindings = (await notificationBindings()).filter((item) => item.installationId);
  const binding = remote ? bindings.find(({ installationId }) => installationId === remote.installationId) : undefined;
  const account = explicit
    ? accounts.find(({ identity }) => accountKey(identity) === accountKey(explicit.identity))
    : accounts.find(({ state, partition }) => (remote ? state.installationId === remote.installationId : localId?.startsWith(alertId(partition, ""))));
  if (!account) {
    if (binding || localId) {
      for (const entry of snapshot().accounts) {
        const partition = await partitionId(entry.identity);
        if (binding?.partition === partition || localId?.startsWith(alertId(partition, ""))) {
          return sendTap({ failure: entry.state === "server_identity_changed" ? "wrongServer" : "sessionEnded" });
        }
      }
    }
    return sendTap({ failure: binding ? "sessionEnded" : "wrongAccount" });
  }
  const { identity } = account;
  if (scheduledReminder) {
    // Cold accounts start offline until the first request. Give sync a chance to
    // apply a newly discoverable grant loss before reading the last verified replica.
    await openAccountSync(identity)
      .then((engine) => engine.sync())
      .catch(() => undefined);
    const reminder = (
      await reminderSource(identity)
        .read()
        .catch(() => [])
    ).find(({ reminderId }) => localId === alertId(account.partition, "reminder_due:" + reminderId));
    if (!account.live()) return sendTap({ failure: "sessionEnded", account: identity });
    if (!reminder) return sendTap({ failure: "missing", account: identity });
    const { reminderId, pageId, dueAt } = reminder;
    return sendTap({ account: identity, event: { kind: "reminder_due", eventHandle: null, destination: { reminderId, pageId }, occurredAt: dueAt } });
  }
  if (!pinned(identity)) return sendTap({ failure: "wrongServer" });
  const target = delivery(account);
  if (!target || !target.live()) return sendTap({ failure: "sessionEnded" });
  try {
    await connection.checkServerProfile(identity);
    if (!pinned(identity)) return sendTap({ failure: "wrongServer" });
    if ((await account.session()) !== account.state.sessionId) return sendTap({ failure: "sessionEnded" });
    const pending = await listPending(target);
    const entry = localId && pending.find((event) => alertId(account.partition, eventKey(event)) === localId);
    const handle = explicit?.handle ?? (remote ? remote.eventHandle : entry ? entry.eventHandle : undefined);
    if (!handle) return sendTap({ failure: "missing", account: identity });
    const result = await resolveTap(target, handle, () => pinned(identity));
    if ("failure" in result) return sendTap({ ...result, account: identity });
    const event = pending.find((item) => item.eventHandle === handle);
    // The alert names its kind, too: PUSH_ASSIGNED is "assigned".
    const named = remote?.aps.alert["loc-key"].slice("PUSH_".length).toLowerCase();
    const kind = event?.kind ?? categories.find((one) => one === named) ?? "mention";
    sendTap({ account: identity, event: { eventHandle: handle, kind, occurredAt: event?.occurredAt ?? now(), destination: result.destination } });
  } catch (error) {
    const status = error instanceof ConnectionError ? error.code : undefined;
    sendTap({
      failure:
        status === "server_identity_changed" || status === "outside_issuer"
          ? "wrongServer"
          : status === "signed_out" || status === "session_revoked" || status === "session_expired" || status === "needs_sign_in"
            ? "sessionEnded"
            : "retry",
      account: identity,
    });
  }
}

function drainNative() {
  const native = notifications;
  if (!native || drainQueued) return;
  drainQueued = true;
  void serial
    .add(async () => {
      drainQueued = false;
      const events = await native.drain();
      if (!events.length) return;
      await connection.initialize();
      authorization = await native.authorization();
      const accounts = await collectAccounts(false);
      for (const event of events) {
        if (event.kind === "token") {
          requestCycle();
          continue;
        }
        if (event.kind === "tapLocal" || event.kind === "tapRemote") {
          await tap(
            accounts,
            event.kind === "tapRemote" ? event.payload : undefined,
            event.kind === "tapLocal" ? event.id : undefined,
            undefined,
            event.kind === "tapLocal" && event.reminder === "1",
          );
          continue;
        }
        let changed = false;
        try {
          const challenge = parsePushBody(apnsEnrollmentPayloadSchema, event.payload);
          if (challenge.success && foreground && isAuthorized() && pushConfig && relayCompatible) {
            const config = pushConfig;
            const request = relay();
            const account = accounts.find(({ state, identity, live }) => state.installationId === challenge.data.installationId && pinned(identity) && live());
            const { value: token } = await native.token();
            if (account && token && request && (await account.session()) === account.state.sessionId) {
              const hash = await digestStringAsync(CryptoDigestAlgorithm.SHA256, token);
              changed = await enrollment(account, config, request).receiveChallenge(account.state, challenge.data, token, hash);
              if (changed) requestCycle();
            }
          } else {
            const alert = readRemoteAlert(event.payload);
            if (alert) {
              const time = Number(event.receivedAt);
              const key = alert.installationId + ":" + alert.eventHandle;
              const earlier = remoteReceipts.get(key)?.receipt;
              remoteReceipts.set(key, {
                installationId: alert.installationId,
                eventHandle: alert.eventHandle,
                receipt: {
                  receivedAt: earlier?.receivedAt ?? (Number.isSafeInteger(time) && time > 0 ? time : now()),
                  presented: earlier?.presented === true || event.presented === "1",
                },
              });
              changed = await fetchAlerts(accounts);
              if (foreground) scheduleCycle(now() + 30);
            }
          }
        } finally {
          if (event.completion) await native.completeBackground(event.completion, changed);
        }
      }
    })
    .catch(() => undefined);
}

export function startNotifications() {
  const native = notifications;
  if (!native) return () => undefined;
  foreground = AppState.currentState === "active";
  const subscription = native.addListener("notificationWork", drainNative);
  const path = onConnectionPathChanged((available) => {
    if (available) requestCycle();
  });
  const app = AppState.addEventListener("change", (state) => {
    foreground = state === "active";
    if (foreground) {
      registered = false;
      drainNative();
      requestCycle();
    } else {
      clearTimeout(timer);
      timer = undefined;
    }
  });
  const authorize = connection.subscribeAuthorization(requestCycle);
  let flags = "";
  const connectionChanges = connection.subscribe(() => {
    const accountFlags = snapshot().accounts.map(({ identity, state, deletionIntent, recoveryPending }) => [
      accountKey(identity),
      ["signed_out", "needs_sign_in", "server_identity_changed", "upgrade_required"].includes(state),
      deletionIntent,
      recoveryPending,
    ]);
    const profileFlags = snapshot().profiles.map(({ profile }) => [profileKey(profile), profile.descriptor.operations.push]);
    const next = JSON.stringify([accountFlags, profileFlags]);
    if (flags !== next) {
      flags = next;
      requestCycle();
    }
  });
  drainNative();
  requestCycle();
  let stopped = false;
  void native
    .isForeground()
    .then((active) => {
      if (stopped || !active) return;
      foreground = true;
      requestCycle();
    })
    .catch(() => undefined);
  return () => {
    stopped = true;
    foreground = false;
    clearTimeout(timer);
    timer = undefined;
    subscription.remove();
    path.remove();
    app.remove();
    authorize();
    connectionChanges();
  };
}
