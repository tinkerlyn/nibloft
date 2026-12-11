import { timerLogRangeInvalid } from "./review-rules.js";
import {
  advance,
  clock,
  defaults,
  followsUpdatedDurations,
  formatMinutes,
  initialState,
  isLongEnough,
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

export function createTimer(nibloft, user) {
  const local = (key) => `${prefix}:${user.id}:${key}`;
  const tab = browserId();
  const t = translator(nibloft.locale);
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
  };
  snapshot = { ...snapshot, ...stored(local("snapshot"), {}) };
  if (snapshot.state.mode !== "stopwatch" && snapshot.away?.kind === "idle") snapshot.away = null;
  let view = { ...snapshot, panel: false, anchor: null, settings: false, toast: null, logVersion: 0, hiddenReview: null, hiddenAway: null };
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
  let commentDraft;
  let time = clock(view.state, Date.now());

  function updateClock() {
    const next = clock(view.state, Date.now());
    if (time === next) return;
    time = next;
    clockSubscribers.forEach((handler) => handler(next));
  }

  const emit = (patch) => {
    view = { ...view, ...patch };
    subscribers.forEach((handler) => handler());
    updateClock();
  };
  const reread = () => {
    const next = { ...snapshot, ...stored(local("snapshot"), {}) };
    if (next.state.mode !== "stopwatch" && next.away?.kind === "idle") next.away = null;
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    emit(snapshot);
  };
  const persist = (patch) => {
    snapshot = { ...snapshot, ...patch };
    store(local("snapshot"), snapshot);
    channel?.postMessage({ userId: user.id });
    emit(snapshot);
  };
  const showError = (error) => emit({ toast: { message: error.message || t("saveError") } });
  const call = async (path, init = {}) => {
    const { method = "GET", body } = init;
    if (!navigator.onLine) throw offline;
    let response;
    try {
      if (path === "/state" && method === "PUT") {
        // The plugin client's normal error object does not preserve the conflict's JSON state.
        response = await fetch("/api/plugins/timer/state", {
          method,
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(6000),
        });
      } else {
        response = await nibloft.fetch(path, { method, body, signal: AbortSignal.timeout(path.startsWith("/templates/") ? 45_000 : 15_000) });
      }
    } catch (error) {
      if (error.name === "TimeoutError" || error instanceof TypeError) throw offline;
      throw error;
    }
    const result = await response.json().catch(() => null);
    if (path === "/state" && method === "PUT" && response.status === 409 && result?.state) return { ...result, conflict: true };
    if (!response.ok) throw Object.assign(new Error(result?.message), { status: response.status, code: result?.error ?? result?.code });
    return result;
  };

  function exclusive(work) {
    onlineWork = onlineWork
      .catch(() => {})
      .then(async () => {
        if (!active) return;
        const run = () => {
          if (!active) return;
          reread();
          return work();
        };
        return navigator.locks?.request ? navigator.locks.request(`${prefix}-state:${user.id}`, run) : run();
      });
    return onlineWork;
  }

  function requestNotifications() {
    if (window.Notification?.permission !== "default") return;
    return Notification.requestPermission().catch(() => {});
  }

  function userGesture() {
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
    if (alerts.has(id)) return;
    if (alerts.size >= 100) alerts.delete(alerts.values().next().value);
    alerts.add(id);
    const foreground = !document.hidden && document.hasFocus();
    const priority = foreground ? 0 : !document.hidden ? 160 : audio?.state === "running" ? 350 : 600;
    function schedule(kind, eligible, deliver) {
      const timer = setTimeout(() => {
        alertTimers.delete(timer);
        const claim = () => {
          if (!active || !eligible()) return;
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
  const entryEffect = (entry, away) => ({
    entry,
    review: snapshot.prefs.askBeforeSaving,
    ...(away?.kind === "max" ? { held: away.session } : {}),
  });
  function phases(state, now, away) {
    const moved = advance(state, now, snapshot.prefs, trackerFor(state.trackerId));
    const effects = moved.entries.map((entry) => entryEffect(entry, away));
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
      const tracker = trackerFor(entry.trackerId);
      if (tracker && !isLongEnough(entry, tracker)) {
        emit({ toast: { message: t("shortLog") } });
      } else if (!queue.some((item) => item.entry.entryId === entry.entryId)) {
        const start = localTime(entry.start);
        // Keep the millisecond duration while storing a start and end at minute precision.
        const end = localTime(Math.ceil(entry.end / MINUTE) * MINUTE);
        const invalidRange = timerLogRangeInvalid({ start, end, focusMs: entry.focusMs });
        queue.push({
          entry: { ...entry, start, end, now: localTime(entry.end) },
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
    const queue = snapshot.queue.filter((item) => !revisions.has(item.writeRev) && !entries.has(item.entry.entryId)).map(reviewHeldEntry);
    persist({ writes: [], queue, state, away: null, checkedSession: null });
  }

  async function flushWrites() {
    while (snapshot.writes.length) {
      const [write, ...rest] = snapshot.writes;
      let response;
      try {
        response = await call("/state", { method: "PUT", body: { baseRev: write.state.rev - 1, state: write.state } });
      } catch (error) {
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
    for (const item of [...snapshot.queue]) {
      if (item.review || item.held != null) continue;
      const entry = item.entry;
      const remove = () => persist({ queue: snapshot.queue.filter((queued) => queued.entry.entryId !== entry.entryId) });
      let result;
      try {
        result = await call("/log", { method: "POST", body: entry });
      } catch (error) {
        if (isRetryable(error)) {
          if (!navigator.onLine) return;
          // Only answers from the server count: an unreachable server (a restart, a flaky network) is waited out,
          // never turned into entries to review by hand.
          if (error.status === 0) return;
          const attempts = (item.attempts ?? 0) + 1;
          const shelved = attempts >= maxLogAttempts;
          const pending = { ...item, attempts, ...(shelved ? { review: true, error: t("logRetry") } : {}) };
          persist({ queue: snapshot.queue.map((current) => (current === item ? pending : current)) });
          if (shelved) continue;
          if (!item.attempts) emit({ toast: { message: t("queued") } });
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
      const tracker = trackerFor(entry.trackerId);
      const database = tracker && (await call(`/databases/${tracker.databaseId}/columns`).catch(() => null));
      emit({
        logVersion: view.logVersion + 1,
        toast: {
          message: t("logged", { time: formatMinutes(entry.focusMs / MINUTE, nibloft.locale), name: database?.title ?? tracker?.name ?? t("database") }),
          rowId: result.rowId,
          trackerId: entry.trackerId,
        },
      });
    }
  }

  const sync = (kind) =>
    exclusive(async () => {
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
            persist({ state, ...(sameSession ? {} : { away: null, checkedSession: null, queue: snapshot.queue.map(reviewHeldEntry) }) });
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
      if (!kind) await flushLogs();
    }).catch((error) => {
      if (!isRetryable(error)) showError(error);
    });

  async function write(state, effects = []) {
    // Distinguish a lost acknowledgement from another device making the same change.
    const writeId = browserId();
    const next = { ...state, rev: snapshot.state.rev + 1, writeId };
    const tagged = effects.map((effect) => (effect.entry ? { ...effect, entry: { ...effect.entry, entryId: `${effect.entry.entryId}:${writeId}` } } : effect));
    persist({
      state: next,
      writes: [...snapshot.writes, { state: next, effects: tagged }],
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
    return draft && state.trackerId === draft.trackerId && state.comment !== draft.value ? { ...state, comment: draft.value, updatedAt: now } : state;
  }

  function command(action, value) {
    if ((action === "toggle" && view.state.status !== "running") || action === "start") userGesture();
    return exclusive(async () => {
      const now = Date.now();
      const original = snapshot.state;
      const withDraft = withComment(original, now);
      const away = checkAway(withDraft, now);
      const moved = phases(withDraft, now, away);
      let state = moved.state;
      if (away && (["toggle", "start", "stop", "skip"].includes(action) || (action === "track" && value.start))) {
        emit({ panel: true, hiddenAway: null });
      } else if (action === "toggle") {
        if (original.status === "running") state = pause(state, now);
        else if (state.status === "paused") state = resume(state, now);
        else state = begin(state, now);
      } else if (action === "start" && state.status === "idle") {
        state = begin(state, now, value);
      } else if (action === "stop") {
        const stopped = stop(state, now, trackerFor(state.trackerId));
        state = stopped.state;
        if (stopped.entry) moved.effects.push(entryEffect(stopped.entry));
      } else if (action === "discard") {
        state = reset(withDraft, now);
        // A confirmed discard never produces a log entry, even if a phase just ended.
        moved.effects = moved.effects.filter(({ phase }) => phase);
        clearAway(false);
      } else if (action === "skip" && moved.state === withDraft) {
        const skipped = skip(state, now, snapshot.prefs, trackerFor(state.trackerId));
        state = skipped.state;
        if (skipped.entry) moved.effects.push(entryEffect(skipped.entry));
      } else if (action === "patch") {
        state = { ...state, ...value, updatedAt: now };
      } else if (action === "track") {
        const tracker = trackerFor(value.id);
        const fields = { ...(snapshot.values[value.id] ?? {}), ...value.fields };
        const idle = state.status === "idle";
        state = {
          ...state,
          trackerId: value.id,
          mode: idle ? (tracker?.defaultMode ?? state.mode) : state.mode,
          fields,
          comment: idle ? "" : state.comment,
          updatedAt: now,
        };
        if (value.start && idle) state = begin(state, now);
      } else if (action === "fields") {
        state = { ...state, fields: { ...state.fields, ...value }, updatedAt: now };
        if (state.trackerId) persist({ values: { ...snapshot.values, [state.trackerId]: state.fields } });
      }
      if (state !== original) await write(state, moved.effects);
    }).catch(showError);
  }

  const markActivity = (now) => {
    lastActivityWrite = now;
    store(local("activity"), now);
  };

  function checkAway(state, now) {
    if (snapshot.away) return snapshot.away;
    const limit = reviewLimit(state, now, trackerFor(state.trackerId), snapshot.prefs, stored(local("activity"), 0), snapshot.checkedSession);
    if (limit) persist({ away: limit });
    return limit;
  }

  function clearAway(keep) {
    const { away } = snapshot;
    if (!away) return;
    const queue = snapshot.queue.flatMap((item) => {
      if (item.held !== away.session) return [item];
      return keep ? [{ ...item, held: undefined }] : [];
    });
    const writes = snapshot.writes.map((write) => ({
      ...write,
      effects: write.effects.flatMap((effect) => {
        if (effect.held !== away.session) return [effect];
        return keep ? [{ ...effect, held: undefined }] : [];
      }),
    }));
    persist({ away: null, checkedSession: away.kind === "max" ? away.session : snapshot.checkedSession, queue, writes });
  }

  function resolveAway(choice) {
    return exclusive(async () => {
      const { away } = snapshot;
      if (!away) return;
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
    if (document.hidden) return;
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
    navigate: nibloft.navigate,
    requestNotifications,
    time: () => time,
    subscribeClock(handler) {
      clockSubscribers.add(handler);
      return () => clockSubscribers.delete(handler);
    },
    editComment(value) {
      commentDraft = { trackerId: view.state.trackerId, value };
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
      window.addEventListener("storage", storage);
      window.addEventListener("online", online);
      window.addEventListener("focus", focus);
      window.addEventListener("blur", redraw);
      document.addEventListener("visibilitychange", visibility);
      window.addEventListener("keydown", keyboard);
      awayEvents.forEach((event) => window.addEventListener(event, activity, { passive: true }));
      const timer = setInterval(() => {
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
      return () => {
        active = false;
        clearInterval(timer);
        clearTimeout(commentTimer);
        alertTimers.forEach(clearTimeout);
        alertTimers.clear();
        channel?.close();
        channel = undefined;
        removeLive();
        window.removeEventListener("storage", storage);
        window.removeEventListener("online", online);
        window.removeEventListener("focus", focus);
        window.removeEventListener("blur", redraw);
        document.removeEventListener("visibilitychange", visibility);
        window.removeEventListener("keydown", keyboard);
        awayEvents.forEach((event) => window.removeEventListener(event, activity));
        void audio?.close().catch(() => {});
        audio = undefined;
      };
    },
    panel: (panel = !view.panel, anchor = "sidebar") => emit({ panel, ...(panel ? { anchor, hiddenReview: null, hiddenAway: null } : {}) }),
    dismissReview: (id) => emit({ hiddenReview: id }),
    dismissAway: (at) => emit({ hiddenAway: at }),
    openSettings() {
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
        persist({
          queue: snapshot.queue.flatMap((item) => (item.entry.entryId !== entryId ? [item] : entry ? [{ entry, writeRev: item.writeRev, review: false }] : [])),
        });
        await flushLogs();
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
  return model;
}
