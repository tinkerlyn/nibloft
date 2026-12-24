import { timerLogRangeInvalid } from "./review-rules.js";
import {
  advance,
  clock,
  defaults,
  followsUpdatedDurations,
  formatMinutes,
  initialState,
  localTime,
  MINUTE,
  pause,
  remaining,
  reset,
  reviewLimit,
  resume,
  skip,
  start,
  stop,
} from "./engine.js";
import { translator } from "./strings.js";

const prefix = "nibloft-timer";
const offline = Object.assign(new Error(), { status: 0 });
const hasValue = (x) => x != null && x !== "" && (!Array.isArray(x) || x.length > 0);
const isRetryable = (error) => error.status === 0 || error.status >= 500 || error.status === 429;
const maxLogAttempts = 5;
const canonical = (value) =>
  JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        )
      : v,
  );

function stored(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function store(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export function browserId() {
  return crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createTimer(nibloft, user, mayUse = () => true) {
  const local = (key) => `${prefix}:${user.id}:${key}`;
  const tab = browserId();
  const t = translator(nibloft.locale);
  const drafts = nibloft.timerDrafts;
  const subscribers = new Set();
  const clockSubscribers = new Set();
  const alerts = new Set();
  const alertTimers = new Set();
  let snapshot = {
    state: initialState(),
    prefs: defaults,
    trackers: [],
    values: {},
    queue: [],
    writes: [],
    away: null,
    checkedSession: null,
    selection: null,
  };
  snapshot = { ...snapshot, ...stored(local("snapshot"), {}) };
  if (snapshot.state.mode !== "stopwatch" && snapshot.away?.kind === "idle") snapshot.away = null;
  let view = { state: snapshot.state, panel: false, anchor: null, settings: false, toast: null, logVersion: 0, hiddenReview: null, hiddenAway: null };
  let onlineWork = Promise.resolve();
  let channel;
  let audio;
  let active = false;
  let lastCheck = 0;
  let lastFocus = 0;
  let lastActivityWrite = 0;
  let nextTick = 0;
  let nextRefresh = 0;
  let commentTimer;
  let commentDraft = stored(local("comment-draft"), null);
  let time = clock(view.state, Date.now());
  const sameDestination = (a, b) => a && b && a.accountId === b.accountId && a.databaseId === b.databaseId && a.workspaceId === b.workspaceId;
  const matchingTracker = (trackerId, destination) => destination && trackerFor(trackerId)?.databaseId === destination.databaseId;
  const canOpen = (item) => mayUse() && matchingTracker(item.entry.trackerId, item.destination) && !item.lock && drafts?.mayUse(item.destination);
  const visibleQueue = () => snapshot.queue.map((item) => canOpen(item) ? item : {
    locked: true,
    id: item.entry.entryId,
    reason: item.lock === "plugins_off" && !drafts?.accessLost?.(item.destination) ? "pluginsOff" : "draftLocked",
    recoverable: !!item.recovery && !item.recovered && !!navigator.locks?.request,
  });

  function updateClock() {
    const next = clock(view.state, Date.now());
    if (time === next) return;
    time = next;
    clockSubscribers.forEach((handler) => handler(next));
  }

  const emit = (patch) => {
    const selected = selectionFor(snapshot.state);
    const selectionLocked = !!snapshot.state.trackerId && (!mayUse() || !selected || !matchingTracker(snapshot.state.trackerId, selected.destination) || !drafts?.mayUse(selected.destination));
    const state = selectionLocked ? { ...snapshot.state, fields: {}, comment: "" } : snapshot.state;
    view = {
      ...view, ...patch, state, selectionLocked, queue: visibleQueue(),
      prefs: snapshot.prefs, trackers: snapshot.trackers, away: snapshot.away,
      writes: snapshot.writes.map(({ state, effectsDone }) => ({ state: { rev: state.rev }, effectsDone })),
    };
    subscribers.forEach((handler) => handler());
    updateClock();
  };
  const reread = () => {
    if (!mayUse()) return;
    const next = { ...snapshot, ...stored(local("snapshot"), {}) };
    if (next.state.mode !== "stopwatch" && next.away?.kind === "idle") next.away = null;
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    emit({});
  };
  const persist = (patch) => {
    if (!mayUse()) return;
    const next = { ...snapshot, ...patch };
    localStorage.setItem(local("snapshot"), JSON.stringify(next));
    snapshot = next;
    channel?.postMessage({ userId: user.id });
    emit({});
  };
  const showError = (error) => {
    if (mayUse() && error.name !== "AbortError") emit({ toast: { message: error.message || t("saveError") } });
  };
  const checkAccess = () => {
    if (!mayUse()) throw new DOMException("Timer session changed", "AbortError");
  };
  const call = async (path, init = {}) => {
    const { method = "GET", body } = init;
    checkAccess();
    if (!navigator.onLine) throw offline;
    const stateWrite = path === "/state" && method === "PUT";
    let response;
    try {
      response = await nibloft.fetch(path, {
        method,
        body,
        acceptConflict: stateWrite,
        signal: AbortSignal.timeout(stateWrite ? 6000 : path.startsWith("/templates/") ? 45_000 : 15_000),
      });
    } catch (error) {
      if (error.name === "TimeoutError" || error instanceof TypeError) throw offline;
      throw error;
    }
    const result = await response.json().catch(() => null);
    checkAccess();
    if (stateWrite && response.status === 409 && result?.state) return { ...result, conflict: true };
    if (!response.ok) throw Object.assign(new Error(result?.message), { status: response.status, code: result?.error ?? result?.code });
    return result;
  };

  function exclusive(work) {
    onlineWork = onlineWork
      .catch(() => {})
      .then(async () => {
        if (!active || !mayUse()) return;
        const run = () => {
          if (!active || !mayUse()) return;
          reread();
          return work();
        };
        return navigator.locks?.request ? navigator.locks.request(`${prefix}-state:${user.id}`, run) : run();
      });
    return onlineWork;
  }

  function requestNotifications() {
    if (!mayUse() || window.Notification?.permission !== "default") return;
    return Notification.requestPermission().catch(() => {});
  }

  function userGesture() {
    if (!mayUse()) return;
    if (view.prefs.sound) {
      try {
        audio ??= new AudioContext();
        void audio.resume().catch(() => {});
      } catch {}
    }
    if (view.prefs.notify && window.Notification?.permission === "default" && !stored(local("asked-notifications"), false)) {
      store(local("asked-notifications"), true);
      void requestNotifications();
    }
  }

  function chime() {
    [660, 880].forEach((frequency, index) => {
      const oscillator = audio.createOscillator();
      const volume = audio.createGain();
      const at = audio.currentTime + 0.22 * index;
      oscillator.frequency.value = frequency;
      volume.gain.setValueAtTime(0, at);
      volume.gain.linearRampToValueAtTime(0.2, at + 0.02);
      volume.gain.exponentialRampToValueAtTime(0.001, at + 0.6);
      oscillator.connect(volume).connect(audio.destination);
      oscillator.start(at);
      oscillator.stop(at + 0.65);
    });
  }

  function receivePhase({ id, phase }) {
    if (!mayUse()) return;
    if (alerts.has(id)) return;
    if (alerts.size >= 100) alerts.delete(alerts.values().next().value);
    alerts.add(id);
    const foreground = !document.hidden && document.hasFocus();
    const priority = foreground ? 0 : !document.hidden ? 160 : audio?.state === "running" ? 350 : 600;
    function schedule(kind, eligible, deliver) {
      const timer = setTimeout(() => {
        alertTimers.delete(timer);
        const claim = () => {
          if (!active || !mayUse() || !eligible()) return;
          const recent = stored(local(kind), []);
          if (recent.includes(id)) return;
          store(local(kind), [...recent.slice(-99), id]);
          try {
            deliver();
          } catch {}
        };
        if (navigator.locks?.request) void navigator.locks.request(`${prefix}-${kind}:${user.id}`, claim).catch(showError);
        else claim();
      }, priority);
      alertTimers.add(timer);
    }
    if (snapshot.prefs.sound && audio?.state === "running") {
      schedule("chime", () => audio?.state === "running", chime);
    }
    if (snapshot.prefs.notify && window.Notification?.permission === "granted") {
      schedule(
        "notification",
        () => window.Notification?.permission === "granted",
        () => new Notification(t("phaseEnded", { phase: t(phase) })),
      );
    }
  }

  const trackerFor = (id) => snapshot.trackers.find((tracker) => tracker.id === id);
  const trackerForState = (state) => selectionFor(state)?.rules ?? trackerFor(state.trackerId);
  const entryEffect = (entry, state, away) => ({
    entry,
    destination: selectionFor(state)?.destination,
    canRecover: selectionFor(state)?.startedHere === state.sessionStart ? selectionFor(state)?.scope : undefined,
    review: snapshot.prefs.askBeforeSaving,
    ...(away?.kind === "max" ? { held: away.session } : {}),
  });
  function phases(state, now, away) {
    const moved = advance(state, now, snapshot.prefs, trackerForState(state));
    const effects = moved.entries.map((entry) => entryEffect(entry, state, away));
    const event = moved.events.at(-1);
    if (event) effects.push({ phase: event.phase, id: `${state.sessionStart}:${event.at}:${event.phase}` });
    return { state: moved.state, effects };
  }

  function collectEffects(queue, write, signals) {
    for (const effect of write.effects) {
      if (effect.phase) {
        signals.push({ phase: effect.phase, id: effect.id ?? `${write.state.rev}:${effect.phase}` });
        continue;
      }
      const { entry } = effect;
      if (!queue.some((item) => item.entry.entryId === entry.entryId)) {
        const start = localTime(entry.start);
        // Keep the millisecond duration while storing a start and end at minute precision.
        const end = localTime(Math.ceil(entry.end / MINUTE) * MINUTE);
        const invalidRange = timerLogRangeInvalid({ start, end, focusMs: entry.focusMs });
        queue.push({
          entry: { ...entry, start, end, now: localTime(entry.end) },
          destination: effect.destination,
          recovery: effect.canRecover && !entry.comment && !Object.keys(entry.fields).length && crypto.randomUUID
            ? { ...effect.canRecover, draftRef: crypto.randomUUID() }
            : undefined,
          writeRev: write.state.rev,
          held: effect.held,
          review: effect.review || invalidRange,
          ...(invalidRange ? { error: t("logRange") } : {}),
        });
      }
    }
  }

  function dispatchSignals(signals) {
    for (const phaseEnd of signals) {
      channel?.postMessage({ userId: user.id, phaseEnd });
      receivePhase(phaseEnd);
    }
  }

  function reviewHeldEntry(item) {
    return item.held == null ? item : { ...item, review: true, held: undefined };
  }

  function dropWrites(state) {
    const revisions = new Set(snapshot.writes.map((write) => write.state.rev));
    // Older queued records may precede the writeRev field. Match those records using their original effect id.
    const entries = new Set(snapshot.writes.flatMap((write) => write.effects.flatMap(({ entry }) => (entry ? [entry.entryId] : []))));
    const queue = [...snapshot.queue];
    for (const write of snapshot.writes) if (!write.effectsDone) collectEffects(queue, write, []);
    const retained = queue.map((item) => {
      const released = reviewHeldEntry(item);
      return revisions.has(item.writeRev) || entries.has(item.entry.entryId)
        ? { ...released, review: true, error: t("conflict") }
        : released;
    });
    const sourceSelection = snapshot.writes.map(({ sourceSelection }) => sourceSelection).find((selected) =>
      selected && selected.sessionStart === state.sessionStart && selected.trackerId === state.trackerId,
    );
    persist({ writes: [], queue: retained, state, selection: selectionFor(state) ?? sourceSelection ?? null, away: null, checkedSession: null });
  }

  async function flushWrites() {
    while (snapshot.writes.length) {
      const [write, ...rest] = snapshot.writes;
      let response;
      try {
        response = await call("/state", { method: "PUT", body: { baseRev: write.state.rev - 1, state: write.state } });
      } catch (error) {
        if (!mayUse() || error.code === "plugins_off" || error.name === "AbortError") throw error;
        if (!isRetryable(error)) {
          dropWrites((await call("/state")).state);
          throw error;
        }
        // State and log work both survive a reload while offline. Subsequent requests retry in revision order.
        const unsignalled = snapshot.writes.filter((item) => !item.effectsDone);
        if (unsignalled.length) {
          const queue = [...snapshot.queue];
          const signals = [];
          for (const pending of unsignalled) collectEffects(queue, pending, signals);
          const priorCount = snapshot.queue.length;
          persist({ queue, writes: snapshot.writes.map((item) => ({ ...item, effectsDone: true })) });
          dispatchSignals(signals);
          if (queue.slice(priorCount).some(({ review, held }) => !review && held == null)) emit({ toast: { message: t("queued") } });
        }
        return;
      }
      if (response.conflict && canonical(response.state) !== canonical(write.state)) {
        dropWrites(response.state);
        emit({ toast: { message: response.message || t("conflict") } });
        return;
      }
      const queue = [...snapshot.queue];
      const signals = [];
      if (!write.effectsDone) collectEffects(queue, write, signals);
      persist({ queue, writes: rest, state: rest.at(-1)?.state ?? response.state });
      dispatchSignals(signals);
    }
  }

  async function flushLogs() {
    if (!navigator.onLine || snapshot.writes.length) return;
    for (let item of [...snapshot.queue]) {
      if (!item.destination || !drafts) continue;
      const entry = item.entry;
      const needsReview = item.review || item.held != null;
      const remove = () => persist({ queue: snapshot.queue.filter((queued) => queued.entry.entryId !== entry.entryId) });
      const update = (patch) => {
        const next = { ...item, ...patch };
        persist({ queue: snapshot.queue.map((current) => current === item ? next : current) });
        item = next;
      };
      let result;
      try {
        if (needsReview) {
          if (!matchingTracker(entry.trackerId, item.destination)) continue;
          await verifyItem(item);
          if (item.lock) update({ lock: undefined });
          continue;
        }
        // The server compares the original destination even when the tracker changes after our check.
        result = await call("/log/bound", { method: "POST", body: { ...entry, destination: item.destination } });
      } catch (error) {
        if (error.code === "plugins_off") await nibloft.waitForAccountPolicy?.();
        if (!mayUse() || error.name === "AbortError") throw error;
        if (["plugins_off", "offline_access_locked", "timer_destination_unavailable", "definition_edited"].includes(error.code) || [401, 403, 404].includes(error.status)) {
          const lock = error.code === "plugins_off" ? "plugins_off" : "access";
          if (lock !== item.lock) update({ lock });
          continue;
        }
        if (isRetryable(error)) {
          if (needsReview) continue;
          if (!navigator.onLine) return;
          // Only answers from the server count: an unreachable server (a restart, a flaky network) is waited out,
          // never turned into entries to review by hand.
          if (error.status === 0) return;
          const attempts = (item.attempts ?? 0) + 1;
          const shelved = attempts >= maxLogAttempts;
          update({ attempts, ...(shelved ? { review: true, error: t("logRetry") } : {}) });
          if (shelved) continue;
          if (attempts === 1) emit({ toast: { message: t("queued") } });
          return;
        }
        if (error.status === 422 && error.code === "timer_short") {
          remove();
          showError(error);
        } else {
          persist({ queue: snapshot.queue.map((pending) => (pending === item ? { ...item, review: true, error: error.message } : pending)) });
        }
        continue;
      }
      remove();
      const database = await call(`/databases/${item.destination.databaseId}/columns`).catch(() => null);
      emit({
        logVersion: view.logVersion + 1,
        toast: {
          message: t("logged", { time: formatMinutes(entry.focusMs / MINUTE, nibloft.locale), name: database?.title ?? t("database") }),
          rowId: result.rowId,
          trackerId: entry.trackerId,
        },
      });
    }
  }

  const sync = (kind) =>
    exclusive(async () => {
      await nibloft.waitForAccountPolicy?.();
      if (!mayUse()) return;
      if (kind === "log") {
        emit({ logVersion: view.logVersion + 1 });
        return;
      }
      if (kind === "state" || !kind) {
        await flushWrites();
        if (!snapshot.writes.length) {
          const { state } = await call("/state");
          if (canonical(state) !== canonical(snapshot.state)) {
            const sameSession = state.sessionStart === snapshot.state.sessionStart;
            persist({ state, selection: selectionFor(state) ?? null, ...(sameSession ? {} : { away: null, checkedSession: null, queue: snapshot.queue.map(reviewHeldEntry) }) });
          }
        }
      }
      if (kind === "prefs" || kind === "trackers" || !kind) {
        const keys = kind ? [kind] : ["prefs", "trackers"];
        await Promise.all(
          keys.map(async (key) => {
            const value = (await call(`/${key}`))[key];
            if (canonical(value) !== canonical(snapshot[key])) persist({ [key]: value });
          }),
        );
      }
      if (!kind || kind === "trackers") await flushLogs();
    }).catch((error) => {
      if (!isRetryable(error)) showError(error);
    });

  function selectionFor(state) {
    const selected = snapshot.selection;
    return selected && selected.trackerId === state.trackerId && selected.sessionStart === state.sessionStart ? selected : undefined;
  }

  async function select(tracker, state, prepareRecovery, explicit = false) {
    if (!tracker || !drafts) return null;
    const previous = selectionFor(state);
    const prior = previous?.destination.databaseId === tracker.databaseId ? previous : null;
    if (!navigator.onLine) return prior;
    try {
      const signal = AbortSignal.timeout(8000);
      const destination = await drafts.destination(tracker.databaseId, explicit ? undefined : prior?.destination.workspaceId, signal);
      const scope = prepareRecovery && navigator.locks?.request ? await drafts.scope(destination, signal) : undefined;
      checkAccess();
      const { pomodoroLog, maxHours } = tracker;
      return { trackerId: tracker.id, destination, scope, rules: { pomodoroLog, maxHours } };
    } catch (error) {
      showError(error);
      return prior ? { ...prior, scope: undefined } : null;
    }
  }

  async function verifyItem(item) {
    if (!drafts || !matchingTracker(item.entry.trackerId, item.destination)) throw Object.assign(new Error(t("draftLocked")), { code: "definition_edited" });
    const { workspaceId, databaseId } = item.destination;
    const current = await drafts.destination(databaseId, workspaceId, AbortSignal.timeout(8000));
    const { trackers } = await call("/trackers");
    checkAccess();
    if (!sameDestination(current, item.destination) || !drafts.mayUse(item.destination) || trackers.find(({ id }) => id === item.entry.trackerId)?.databaseId !== databaseId) {
      throw Object.assign(new Error(t("draftLocked")), { code: "offline_access_locked" });
    }
  }

  async function write(state, effects = [], selection = selectionFor(snapshot.state)) {
    // Distinguish a lost acknowledgement from another device making the same change.
    const writeId = browserId();
    const next = { ...state, rev: snapshot.state.rev + 1, writeId };
    const tagged = effects.map((effect) => (effect.entry ? { ...effect, entry: { ...effect.entry, entryId: `${effect.entry.entryId}:${writeId}` } } : effect));
    persist({
      state: next,
      selection: selection?.trackerId === next.trackerId ? { ...selection, sessionStart: next.sessionStart } : null,
      writes: [...snapshot.writes, { state: next, effects: tagged, sourceSelection: selectionFor(snapshot.state) }],
      ...(next.status === "idle" && !snapshot.away ? { checkedSession: null } : {}),
    });
    await flushWrites();
    await flushLogs();
  }

  function begin(state, now, mode = state.mode) {
    const tracker = trackerFor(state.trackerId);
    if (
      tracker?.pickers.some(
        (picker) =>
          picker.required &&
          (Object.hasOwn(state.fields, picker.propertyId) ? !hasValue(state.fields[picker.propertyId]) : !tracker.presets[picker.propertyId]),
      )
    ) {
      emit({ panel: true, toast: { message: t("fillRequiredStart") } });
      return state;
    }
    markActivity(now);
    return start({ ...state, mode }, now);
  }

  function withComment(state, now) {
    clearTimeout(commentTimer);
    const draft = commentDraft;
    commentDraft = null;
    if (draft && canonical(draft) === canonical(stored(local("comment-draft"), null))) store(local("comment-draft"), null);
    return draft && state.sessionStart === draft.sessionStart && state.trackerId === draft.trackerId && state.comment !== draft.value
      ? { ...state, comment: draft.value, updatedAt: now }
      : state;
  }

  function command(action, value) {
    if ((action === "toggle" && view.state.status !== "running") || action === "start") userGesture();
    return exclusive(async () => {
      const now = Date.now();
      const original = snapshot.state;
      const selected = selectionFor(original);
      if (original.trackerId && ["comment", "discard"].includes(action)) {
        if (!selected || !matchingTracker(original.trackerId, selected.destination) || !drafts?.mayUse(selected.destination)) return;
        if (action === "comment" && !navigator.onLine) return;
      }
      const withDraft = withComment(original, now);
      const away = checkAway(withDraft, now);
      const moved = phases(withDraft, now, away);
      let state = moved.state;
      let selection = selectionFor(original);
      if (away && (["toggle", "start", "stop", "skip"].includes(action) || (action === "track" && value.start))) {
        emit({ panel: true, hiddenAway: null });
      } else if (action === "toggle") {
        if (original.status === "running") state = pause(state, now);
        else if (state.status === "paused") state = resume(state, now);
        else state = begin(state, now);
      } else if (action === "start" && state.status === "idle") {
        state = begin(state, now, value);
      } else if (action === "stop") {
        const stopped = stop(state, now, trackerForState(state));
        state = stopped.state;
        if (stopped.entry) moved.effects.push(entryEffect(stopped.entry, withDraft));
      } else if (action === "discard") {
        state = reset(withDraft, now);
        // A confirmed discard never produces a log entry, even if a phase just ended.
        moved.effects = moved.effects.filter(({ phase }) => phase);
        clearAway(false);
      } else if (action === "skip" && moved.state === withDraft) {
        const skipped = skip(state, now, snapshot.prefs, trackerForState(state));
        state = skipped.state;
        if (skipped.entry) moved.effects.push(entryEffect(skipped.entry, withDraft));
      } else if (action === "patch") {
        state = { ...state, ...value, updatedAt: now };
      } else if (action === "track") {
        const tracker = trackerFor(value.id);
        if (value.databaseId && tracker?.databaseId !== value.databaseId) {
          emit({ toast: { message: t("draftLocked") } });
          return;
        }
        const idle = state.status === "idle";
        const chosen = await select(tracker, state, true, true);
        // An existing run keeps its destination if the tracker ID has since been reused.
        if (!idle && (value.id === state.trackerId || (selection && !drafts?.mayUse(selection.destination)))) return;
        const same = sameDestination(selection?.destination, chosen?.destination);
        selection = chosen;
        const valueKey = chosen ? JSON.stringify([value.id, chosen.destination.workspaceId, chosen.destination.databaseId]) : undefined;
        const fields = { ...(same ? state.fields : snapshot.values[valueKey]), ...value.fields };
        state = {
          ...state,
          trackerId: value.id,
          mode: idle ? (tracker?.defaultMode ?? state.mode) : state.mode,
          fields,
          comment: idle || !same ? "" : state.comment,
          updatedAt: now,
        };
        if (value.start && idle) state = begin(state, now);
      } else if (action === "fields") {
        if (state.trackerId && (!selection || trackerFor(state.trackerId)?.databaseId !== selection.destination.databaseId || !drafts?.mayUse(selection.destination))) return;
        state = { ...state, fields: { ...state.fields, ...value }, updatedAt: now };
        if (selection) {
          const valueKey = JSON.stringify([state.trackerId, selection.destination.workspaceId, selection.destination.databaseId]);
          persist({ values: { ...snapshot.values, [valueKey]: state.fields } });
        }
      }
      if (state.sessionStart !== null && original.sessionStart === null && state.trackerId) {
        const prepared = action === "track" ? selection : await select(trackerFor(state.trackerId), { ...state, sessionStart: null }, true);
        if (!sameDestination(selection?.destination, prepared?.destination) && prepared) {
          state = { ...state, fields: action === "track" ? state.fields : {}, comment: "" };
        }
        if (prepared) selection = { ...prepared, startedHere: state.sessionStart };
      }
      if (state !== original) await write(state, moved.effects, selection);
    }).catch(showError);
  }

  const markActivity = (now) => {
    if (!mayUse()) return;
    lastActivityWrite = now;
    store(local("activity"), now);
  };

  function checkAway(state, now) {
    if (snapshot.away) return snapshot.away;
    const limit = reviewLimit(state, now, trackerForState(state), snapshot.prefs, stored(local("activity"), 0), snapshot.checkedSession);
    if (limit) persist({ away: limit });
    return limit;
  }

  function clearAway(keep) {
    const { away } = snapshot;
    if (!away) return;
    const queue = snapshot.queue.flatMap((item) => {
      if (item.held !== away.session) return [item];
      return keep || !canOpen(item) ? [{ ...item, held: undefined, review: !keep || item.review }] : [];
    });
    const writes = snapshot.writes.map((write) => ({
      ...write,
      effects: write.effects.flatMap((effect) => {
        if (effect.held !== away.session) return [effect];
        return keep || !effect.destination || !drafts?.mayUse(effect.destination)
          ? [{ ...effect, held: undefined, review: !keep || effect.review }]
          : [];
      }),
    }));
    persist({ away: null, checkedSession: away.kind === "max" ? away.session : snapshot.checkedSession, queue, writes });
  }

  function resolveAway(choice) {
    return exclusive(async () => {
      const { away } = snapshot;
      if (!away) return;
      const selected = selectionFor(snapshot.state);
      if (choice === "discard" && snapshot.state.trackerId &&
          (!selected || !matchingTracker(snapshot.state.trackerId, selected.destination) || !drafts?.mayUse(selected.destination))) return;
      const now = Date.now();
      const state = withComment(snapshot.state, now);
      markActivity(now);
      clearAway(choice !== "discard");
      if (choice === "discard") {
        if (state.status !== "idle") await write(reset(state, now));
      } else if (choice === "trim" && away.kind === "idle" && state.mode === "stopwatch" && state.status === "running") {
        await write(resume(pause(state, away.at), now));
      } else {
        const moved = phases(state, now);
        if (moved.state !== snapshot.state) await write(moved.state, moved.effects);
        else await flushLogs();
      }
    }).catch(showError);
  }

  function lead(work) {
    if (navigator.locks?.request) {
      void navigator.locks.request(`${prefix}-leader`, { ifAvailable: true }, (lock) => lock && work()).catch(showError);
      return;
    }
    const focus = stored(local("focus"), null);
    if (!focus || focus.tab === tab || Date.now() - focus.heartbeat > 5000) {
      store(local("focus"), { tab, heartbeat: Date.now() });
      void work();
    }
  }

  function tick() {
    if (!mayUse()) return;
    const now = Date.now();
    const state = snapshot.state;
    const due = state.status === "running" && state.mode !== "stopwatch" && remaining(state, now) === 0;
    if (!due && now < nextTick) return;
    nextTick = now + 1000;
    if (state.status !== "running" && !snapshot.queue.some((item) => !item.review && item.held == null) && !snapshot.writes.length) return;
    if (!due && !state.trackerId && now < lastCheck) return;
    lead(() =>
      exclusive(async () => {
        const away = checkAway(snapshot.state, now);
        const source = due ? withComment(snapshot.state, now) : snapshot.state;
        const moved = phases(source, now, away);
        if (moved.state !== snapshot.state) await write(moved.state, moved.effects);
        else if (now >= lastCheck) {
          lastCheck = now + 15_000;
          await flushWrites();
          await flushLogs();
        }
      }).catch(showError),
    );
  }

  function focus() {
    if (!mayUse() || document.hidden) return;
    if (Date.now() - lastFocus >= 750) {
      lastFocus = Date.now();
      store(local("focus"), { tab, heartbeat: lastFocus });
      emit({});
      tick();
      void sync();
    }
  }
  function activity() {
    const now = Date.now();
    if (document.hidden || now - lastActivityWrite < 2500) return;
    const gap = now - stored(local("activity"), now);
    if (
      view.state.mode === "stopwatch" &&
      view.state.trackerId &&
      view.state.status === "running" &&
      view.prefs.idleMinutes &&
      gap >= view.prefs.idleMinutes * MINUTE
    ) {
      void exclusive(() => {
        checkAway(snapshot.state, now);
        markActivity(now);
      }).catch(showError);
    } else markActivity(now);
  }

  const model = {
    t,
    user,
    call,
    command,
    resolveAway,
    userGesture,
    navigate: (path) => {
      if (mayUse()) nibloft.navigate(path);
    },
    requestNotifications,
    time: () => time,
    subscribeClock(handler) {
      clockSubscribers.add(handler);
      return () => clockSubscribers.delete(handler);
    },
    editComment(value) {
      if (!mayUse()) return;
      const selected = selectionFor(snapshot.state);
      if (snapshot.state.trackerId && (!selected || trackerFor(snapshot.state.trackerId)?.databaseId !== selected.destination.databaseId || !drafts?.mayUse(selected.destination))) return;
      commentDraft = { sessionStart: view.state.sessionStart, trackerId: view.state.trackerId, value };
      store(local("comment-draft"), commentDraft);
      clearTimeout(commentTimer);
      commentTimer = setTimeout(() => void command("comment"), 500);
    },
    showError,
    current: () => view,
    subscribe(handler) {
      subscribers.add(handler);
      return () => subscribers.delete(handler);
    },
    mount() {
      active = true;
      if (window.BroadcastChannel) {
        channel = new BroadcastChannel(prefix);
        channel.onmessage = ({ data }) => {
          if (data?.userId !== user.id) return;
          if (data.phaseEnd) receivePhase(data.phaseEnd);
          else reread();
        };
      }
      const storage = (event) => {
        if (event.key === local("snapshot")) reread();
      };
      const online = () => {
        lastCheck = 0;
        void sync();
      };
      const awayEvents = ["pointerdown", "keydown", "pointermove", "wheel"];
      const keyboard = (event) => {
        if (event.code === "KeyT" && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.repeat) {
          event.preventDefault();
          void command("toggle");
        }
      };
      const removeLive = nibloft.onLive((message) => {
        if (message?.kind) void sync(message.kind);
      });
      const removeDraftAccess = drafts?.subscribe(() => {
        if (active) emit({});
      });
      window.addEventListener("storage", storage);
      window.addEventListener("online", online);
      window.addEventListener("offline", redraw);
      window.addEventListener("focus", focus);
      window.addEventListener("blur", redraw);
      document.addEventListener("visibilitychange", visibility);
      window.addEventListener("keydown", keyboard);
      awayEvents.forEach((event) => window.addEventListener(event, activity, { passive: true }));
      const timer = setInterval(() => {
        if (!mayUse()) return;
        const now = Date.now();
        if (view.state.status === "running") updateClock();
        if (!navigator.locks?.request && !document.hidden && document.hasFocus() && now - lastFocus >= 1000) {
          lastFocus = now;
          store(local("focus"), { tab, heartbeat: now });
        }
        tick();
        if (now < nextRefresh) return;
        nextRefresh = now + 30_000;
        if (!document.hidden) void sync();
      }, 250);
      nextRefresh = Date.now() + 30_000;
      if (document.hidden) void sync();
      else focus();
      if (commentDraft) commentTimer = setTimeout(() => void command("comment"), 500);
      return () => {
        active = false;
        clearInterval(timer);
        clearTimeout(commentTimer);
        alertTimers.forEach(clearTimeout);
        alertTimers.clear();
        channel?.close();
        channel = undefined;
        removeLive();
        removeDraftAccess?.();
        window.removeEventListener("storage", storage);
        window.removeEventListener("online", online);
        window.removeEventListener("offline", redraw);
        window.removeEventListener("focus", focus);
        window.removeEventListener("blur", redraw);
        document.removeEventListener("visibilitychange", visibility);
        document.removeEventListener("visibilitychange", visibility);
        window.removeEventListener("keydown", keyboard);
        awayEvents.forEach((event) => window.removeEventListener(event, activity));
        void audio?.close().catch(() => {});
        audio = undefined;
      };
    },
    panel: (panel = !view.panel, anchor = "sidebar") => {
      if (mayUse()) emit({ panel, ...(panel ? { anchor, hiddenReview: null, hiddenAway: null } : {}) });
    },
    dismissReview: (id) => emit({ hiddenReview: id }),
    dismissAway: (at) => emit({ hiddenAway: at }),
    openSettings() {
      if (!mayUse()) return;
      emit({ panel: false });
      if (user.role === "guest") emit({ settings: true });
      else nibloft.navigate("/account/plugin-timer");
    },
    closeSettings: () => emit({ settings: false }),
    isForeground: () => !document.hidden && document.hasFocus(),
    clearToast: () => emit({ toast: null }),
    async undo({ rowId, trackerId }) {
      try {
        await call(`/log/${rowId}?trackerId=${encodeURIComponent(trackerId)}`, { method: "DELETE" });
        emit({ toast: { message: t("undone") }, logVersion: view.logVersion + 1 });
      } catch (error) {
        showError(error);
      }
    },
    review(entryId, entry) {
      return exclusive(async () => {
        const item = snapshot.queue.find((item) => item.entry.entryId === entryId);
        if (!item || !canOpen(item)) return;
        await verifyItem(item);
        persist({
          queue: snapshot.queue.flatMap((queued) => queued !== item ? [queued] : entry
            ? [{ ...item, entry: { ...entry, entryId, trackerId: item.entry.trackerId }, recovery: undefined, review: false }]
            : []),
        });
        await flushLogs();
      }).catch(showError);
    },
    recover(entryId, action, release) {
      return exclusive(async () => {
        if (!navigator.locks?.request || !drafts) return;
        const item = snapshot.queue.find((item) => item.entry.entryId === entryId);
        if (!item?.recovery || item.recovered || !item.destination || item.entry.comment || Object.keys(item.entry.fields).length) return;
        const status = await drafts.recovery(user.id, item.recovery, action, AbortSignal.timeout(10_000), () => {
          if (!active || !mayUse() || !snapshot.queue.includes(item)) throw new Error(t("draftLocked"));
          const queue = snapshot.queue.map((candidate) => candidate === item ? { ...item, recovered: true } : candidate);
          // Consume durably before allowing a second tab or a restarted session to recover the same draft.
          persist({ queue });
          release(formatMinutes(item.entry.focusMs / MINUTE, nibloft.locale));
        });
        emit({ toast: { message: t(`draft_${status}`) } });
      }).catch(showError);
    },
    async updatePrefs(prefs) {
      const updated = (await call("/prefs", { method: "PUT", body: prefs })).prefs;
      return exclusive(async () => {
        const state = snapshot.state;
        const previous = snapshot.prefs;
        persist({ prefs: updated });
        if (followsUpdatedDurations(state, previous.durations, updated.durations)) {
          await write({ ...state, durations: updated.durations, updatedAt: Date.now() });
        }
      });
    },
    refreshTrackers: () => sync("trackers"),
  };
  function redraw() {
    emit({});
  }
  function visibility() {
    redraw();
    if (document.hidden) return;
    if (document.hasFocus()) focus();
    else {
      tick();
      void sync();
    }
  }
  emit({});
  return model;
}
