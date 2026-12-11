import { z } from "zod";
import {
  defaults,
  durationLimits,
  followsUpdatedDurations,
  HOUR,
  initialState,
  isLongEnough,
  localTime,
  MINUTE,
  MODES,
  pause,
  PICKER_TYPES,
  remaining,
  resume,
} from "./assets/engine.js";
import { translator } from "./assets/strings.js";
import { makeTemplate } from "./templates.js";

const key = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const instant = z.number().int().min(0).max(8_640_000_000_000_000);
const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
  .refine((value) => {
    const date = new Date(value + "Z");
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === value;
  });
const durations = z.object(Object.fromEntries(Object.entries(durationLimits).map(([name, max]) => [name, z.number().int().min(1).max(max)])));
const preferences = z.object({
  sound: z.boolean(),
  notify: z.boolean(),
  autoStartBreaks: z.boolean(),
  autoStartFocus: z.boolean(),
  askBeforeSaving: z.boolean(),
  idleMinutes: z.number().int().min(0).max(1440),
  durations,
});
const mode = z.enum(MODES);
const fields = z
  .record(key, z.union([z.null(), z.boolean(), z.number(), z.string().max(2000), z.array(z.string().max(100)).max(30)]))
  .refine((values) => Object.keys(values).length <= 4);
const stateShape = z
  .object({
    status: z.enum(["idle", "running", "paused"]),
    mode,
    sessionStart: instant.nullable(),
    phaseStartedAt: instant.nullable().optional(),
    pausedAt: instant.nullable().optional(),
    runningSince: instant.nullable(),
    phaseElapsed: instant,
    focusMs: instant,
    phase: z.enum(["focus", "short", "long"]),
    round: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    durations,
    trackerId: key.nullable(),
    fields,
    comment: z.string().max(2000),
    writeId: key.optional(),
    updatedAt: instant,
  })
  .refine((s) => {
    if (s.status === "idle") return s.sessionStart === null && s.runningSince === null && !s.phaseElapsed && !s.focusMs;
    if (s.sessionStart === null || (s.status === "running") !== (s.runningSince !== null)) return false;
    if (s.pausedAt != null && (s.status !== "paused" || s.pausedAt < s.sessionStart)) return false;
    return s.runningSince === null || s.runningSince >= s.sessionStart;
  });
const stateWrite = z.object({
  baseRev: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 1),
  state: stateShape,
});
const trackerShape = z.object({
  name: z.string().trim().min(1).max(100),
  icon: z.string().trim().max(24).default("⏱️"),
  databaseId: key,
  whenProperty: key,
  durationProperty: key.nullable().default(null),
  durationUnit: z.enum(["minutes", "hours"]).default("minutes"),
  commentProperty: key.nullable().default("title"),
  modeProperty: key.nullable().default(null),
  pickers: z
    .array(z.object({ propertyId: key, required: z.boolean().default(false) }))
    .max(4)
    .default([]),
  presets: z.record(key, z.string().max(2000)).default({}),
  pomodoroLog: z.enum(["session", "focus"]).default("session"),
  defaultMode: mode.default("pomodoro"),
  minMinutes: z.number().min(0).max(1440).default(1),
  maxHours: z.number().min(0.1).max(168).default(8),
});
const logShape = z
  .object({
    entryId: z.string().regex(/^[A-Za-z0-9:_-]{1,160}$/),
    trackerId: key,
    start: localDate,
    end: localDate,
    now: localDate.optional(),
    focusMs: instant,
    mode,
    fields: fields.default({}),
    comment: z.string().trim().max(2000).default(""),
  })
  .refine(({ start, end, focusMs }) => start <= end && focusMs <= Date.parse(end + "Z") - Date.parse(start + "Z"));
const segment = encodeURIComponent;
const dbPath = (id) => `/databases/${segment(id)}`;
const editor = (role) => role === "editor" || role === "full";
const supplied = (value) => value != null && (Array.isArray(value) ? value.length > 0 : typeof value !== "string" || value.trim() !== "");
const nonPreset = ["title", "file", "created_time", "last_edited_time", "created_by", "last_edited_by", "unique_id", "rollup", "formula"];

export function activate(nibloft) {
  const { userData: data, cells, live } = nibloft;
  const api = (user, method, path, body) => nibloft.request(user.id, method, path, body);
  const text = (name, values) => translator(nibloft.locale())(name, values);
  const fail = (status, code, name, data) => new nibloft.HttpError(status, code, text(name), data);
  const missing = () => fail(404, "timer_missing", "missing");
  const invalidColumns = () => fail(400, "timer_columns", "wrongColumn");
  const parse = (shape, input) => {
    const result = shape.safeParse(input);
    if (!result.success) throw fail(400, "timer_input", "badInput");
    return result.data;
  };
  const requireEditor = (user, id) => {
    const role = nibloft.pages.role(user.id, id);
    if (!role) throw missing();
    if (!editor(role)) throw fail(403, "timer_access", "noAccess");
  };
  const prefs = (user) => {
    const saved = data.get(user.id, "prefs");
    return { ...defaults, ...saved, durations: { ...defaults.durations, ...saved?.durations } };
  };
  const timer = (user) => data.get(user.id, "state") ?? initialState(prefs(user).durations);
  const trackers = (user) => data.get(user.id, "trackers") ?? [];
  const trackerFor = (user, id) => {
    const tracker = trackers(user).find((item) => item.id === id);
    if (!tracker) throw missing();
    requireEditor(user, tracker.databaseId);
    return tracker;
  };
  const columnInfo = (user, databaseId) => api(user, "GET", `${dbPath(databaseId)}/properties`);
  const listColumns = async (user, databaseId) => (await columnInfo(user, databaseId)).properties;
  const saveTracker = (user, tracker) => {
    const list = trackers(user);
    const index = list.findIndex(({ id }) => id === tracker.id);
    if (index >= 0) list[index] = tracker;
    else list.push(tracker);
    if (Buffer.byteLength(JSON.stringify(list)) > 256 * 1024) throw fail(400, "timer_tracker_limit", "configLimit");
    data.set(user.id, "trackers", list);
  };

  function validateTracker(tracker, properties, checkPresets = true) {
    const has = (id, types) => properties.some((property) => property.id === id && types.includes(property.type));
    const mapped = [
      tracker.whenProperty,
      tracker.durationProperty,
      tracker.commentProperty === "title" ? null : tracker.commentProperty,
      tracker.modeProperty,
      ...tracker.pickers.map((p) => p.propertyId),
    ].filter(Boolean);
    if (
      new Set(mapped).size !== mapped.length ||
      !properties.some((p) => p.id === tracker.whenProperty && p.type === "date" && p.config.includeTime === true) ||
      (tracker.durationProperty && !has(tracker.durationProperty, ["number"])) ||
      (tracker.commentProperty && tracker.commentProperty !== "title" && !has(tracker.commentProperty, ["text"])) ||
      (tracker.modeProperty && !has(tracker.modeProperty, ["select"])) ||
      tracker.pickers.some(({ propertyId }) => !has(propertyId, PICKER_TYPES)) ||
      (checkPresets && Object.keys(tracker.presets).some((id) => !properties.some((property) => property.id === id && !nonPreset.includes(property.type))))
    )
      throw invalidColumns();
  }

  function stateAtRevision(user, baseRev) {
    const current = timer(user);
    if (baseRev !== current.rev) throw fail(409, "timer_conflict", "conflict", { state: current });
    return current;
  }
  function saveState(user, rev, state) {
    const next = { ...state, rev: rev + 1 };
    data.set(user.id, "state", next);
    return { state: next };
  }
  function writeState(user, body, status, latestInstant) {
    const { baseRev, state } = parse(stateWrite, body);
    if (status && state.status !== status) throw fail(400, "timer_input", "badInput");
    if (status === "running" && Math.max(state.runningSince, state.phaseStartedAt ?? 0, state.updatedAt) > latestInstant) {
      throw fail(400, "timer_input", "badInput");
    }
    const current = stateAtRevision(user, baseRev);
    return saveState(user, current.rev, state);
  }
  function transition(user, { baseRev, action, elapsedMs, writeId, latestInstant }) {
    const current = stateAtRevision(user, baseRev);
    if (action === "pause" ? current.status !== "running" : current.status !== "paused") throw fail(400, "timer_input", "badInput");
    const anchor =
      action === "pause"
        ? current.runningSince
        : Math.max(current.sessionStart, current.pausedAt ?? current.updatedAt);
    const at = anchor + elapsedMs;
    if (at > latestInstant) throw fail(400, "timer_input", "badInput");
    if (action === "pause" && current.mode !== "stopwatch" && remaining(current, at) === 0) throw fail(400, "timer_input", "badInput");
    const state = action === "pause" ? pause(current, at) : resume(current, at);
    return saveState(user, current.rev, parse(stateShape, { ...state, writeId }));
  }
  nibloft.route("GET", "/state", ({ user }) => ({ state: timer(user) }));
  nibloft.route("PUT", "/state", ({ user, body }) => {
    const result = writeState(user, body);
    live.send(user.id, { kind: "state", rev: result.state.rev });
    return result;
  });
  nibloft.route("GET", "/prefs", ({ user }) => ({ prefs: prefs(user) }));
  function writePreferences(user, body, deviceWrite) {
    const current = prefs(user);
    const updated = parse(preferences, { ...current, ...body, durations: { ...current.durations, ...body?.durations } });
    data.set(user.id, "prefs", updated);
    if (deviceWrite) {
      const state = data.get(user.id, "state");
      if (state && followsUpdatedDurations(state, current.durations, updated.durations)) {
        const { now, writeId } = deviceWrite;
        const saved = saveState(user, state.rev, { ...state, durations: updated.durations, updatedAt: now, writeId });
        return { prefs: updated, stateRev: saved.state.rev };
      }
    }
    return { prefs: updated };
  }
  nibloft.route("PUT", "/prefs", ({ user, body }) => {
    const result = writePreferences(user, body);
    live.send(user.id, { kind: "prefs" });
    return result;
  });
  nibloft.route("GET", "/trackers", ({ user }) => ({ trackers: trackers(user) }));
  nibloft.route("PUT", "/trackers/:id", async ({ user, params, body }) => {
    const tracker = { ...parse(trackerShape, body), id: parse(key, params.id) };
    requireEditor(user, tracker.databaseId);
    validateTracker(tracker, await listColumns(user, tracker.databaseId));
    saveTracker(user, tracker);
    live.send(user.id, { kind: "trackers" });
    return { tracker };
  });
  nibloft.route("DELETE", "/trackers/:id", ({ user, params }) => {
    data.set(
      user.id,
      "trackers",
      trackers(user).filter((tracker) => tracker.id !== params.id),
    );
    live.send(user.id, { kind: "trackers" });
    return { ok: true };
  });
  nibloft.route("GET", "/databases", async ({ user }) => {
    const { databases } = await api(user, "GET", "/databases");
    return { databases: databases.filter(({ id }) => editor(nibloft.pages.role(user.id, id))) };
  });
  nibloft.route("GET", "/databases/:id/columns", async ({ user, params }) => {
    requireEditor(user, params.id);
    return columnInfo(user, params.id);
  });
  nibloft.route("POST", "/databases/:id/columns", async ({ user, params, body }) => {
    const { durationUnit, whenProperty, durationProperty } = parse(
      z.object({ durationUnit: z.enum(["minutes", "hours"]), whenProperty: key.nullish(), durationProperty: key.nullish() }),
      body,
    );
    requireEditor(user, params.id);
    const path = dbPath(params.id) + "/properties";
    const properties = await listColumns(user, params.id);
    const selected = properties.find((p) => p.id === whenProperty && p.type === "date");
    // Preserve an existing date-only column and its cells by adding a separate timestamp column.
    const when =
      (selected?.config.includeTime ? selected : properties.find((p) => p.type === "date" && p.config.includeTime)) ??
      (await api(user, "POST", path, { type: "date", name: text("when"), config: { includeTime: true } })).property;
    const duration =
      properties.find((p) => p.type === "number" && (p.id === durationProperty || p.name === text(durationUnit))) ??
      (await api(user, "POST", path, { type: "number", name: text(durationUnit), config: { decimals: durationUnit === "hours" ? 2 : 0 } })).property;
    return { whenProperty: when.id, durationProperty: duration.id };
  });

  nibloft.route("GET", "/context/:databaseId", async ({ user, params }) => {
    if (!nibloft.pages.role(user.id, params.databaseId)) return { match: null };
    for (const tracker of trackers(user)) {
      if (!tracker.pickers.length || !editor(nibloft.pages.role(user.id, tracker.databaseId))) continue;
      const properties = await listColumns(user, tracker.databaseId);
      const picker = tracker.pickers.find(({ propertyId }) =>
        properties.some((p) => p.id === propertyId && p.type === "relation" && p.config.databaseId === params.databaseId),
      );
      if (picker) return { match: { trackerId: tracker.id, propertyId: picker.propertyId } };
    }
    return { match: null };
  });

  async function pickerContext(user, params) {
    const tracker = trackerFor(user, params.id);
    const properties = await listColumns(user, tracker.databaseId);
    const index = tracker.pickers.findIndex(({ propertyId }) => propertyId === params.propertyId);
    const property = properties.find(({ id }) => id === params.propertyId);
    if (index < 0 || !property || !PICKER_TYPES.includes(property.type)) throw missing();
    const earlier = tracker.pickers
      .slice(0, index)
      .map(({ propertyId }) => properties.find(({ id }) => id === propertyId))
      .filter((p) => p?.type === "relation");
    return { property, earlier };
  }

  function dependencies(user, earlier, properties) {
    return earlier.flatMap((p) => {
      const via = properties.find(({ type, config }) => type === "relation" && config.databaseId === p.config.databaseId);
      return via && nibloft.pages.role(user.id, p.config.databaseId) ? [{ picker: p.id, via: via.id }] : [];
    });
  }

  nibloft.route("GET", "/trackers/:id/options/:propertyId", async ({ user, params, query }) => {
    const { property, earlier } = await pickerContext(user, params);
    const q = String(query.q ?? "")
      .slice(0, 160)
      .toLocaleLowerCase(nibloft.locale());
    const matches = (label) => label.toLocaleLowerCase(nibloft.locale()).includes(q);
    const selected = new Set(
      String(query.selected ?? "")
        .slice(0, 2000)
        .split(","),
    );
    const include = (id, title) => selected.has(id) || matches(title);
    if (["select", "multi_select", "status"].includes(property.type)) {
      return {
        options: (property.config.options ?? [])
          .filter(({ id, name }) => include(id, name))
          .slice(0, 50)
          .map(({ id, name }) => ({ id, title: name })),
      };
    }
    if (property.type === "person") {
      const { users } = await api(user, "GET", "/users");
      return {
        options: users
          .filter(({ id, name }) => include(id, name))
          .slice(0, 50)
          .map(({ id, name }) => ({ id, title: name })),
      };
    }
    if (property.type !== "relation" || !property.config.databaseId) return { options: [] };
    const target = property.config.databaseId;
    const { database } = await api(user, "GET", dbPath(target));
    const via = dependencies(user, earlier, database.properties);
    const filter = String(query.filter ?? "").slice(0, 4000);
    let filters = {};
    if (filter.startsWith("{")) {
      try {
        filters = JSON.parse(filter);
      } catch {
        throw fail(400, "timer_input", "badInput");
      }
    } else if (filter && via.length) filters[via[0].picker] = [filter];
    if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw fail(400, "timer_input", "badInput");
    const filterAllows = (row) =>
      via.every(({ picker, via }) => {
        const ids = filters[picker];
        return !Array.isArray(ids) || !ids.length || ids.some((id) => row.values[via]?.includes(id));
      });
    const invalidSelection = database.rows.filter((row) => selected.has(row.id) && !filterAllows(row)).map(({ id }) => id);
    const rows = database.rows.filter((row) => include(row.id, row.title) && filterAllows(row));
    rows.sort(
      (a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)) || b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt),
    );
    return {
      canCreate: editor(database.role),
      invalidSelection,
      options: rows.slice(0, 50).map((row) => ({
        id: row.id,
        title: row.title || text("untitled"),
        fills: Object.fromEntries(
          via.flatMap(({ picker, via }) => {
            const ids = (row.values[via] ?? []).filter((id) => nibloft.pages.role(user.id, id));
            return ids.length ? [[picker, ids]] : [];
          }),
        ),
      })),
    };
  });
  nibloft.route("POST", "/trackers/:id/options/:propertyId", async ({ user, params, body }) => {
    const input = parse(z.object({ title: z.string().trim().min(1).max(500), fields: fields.default({}) }), body);
    const { property, earlier } = await pickerContext(user, params);
    if (property.type !== "relation" || !property.config.databaseId) throw missing();
    const target = property.config.databaseId;
    requireEditor(user, target);
    const columns = await listColumns(user, target);
    const values = {};
    for (const { picker, via } of dependencies(user, earlier, columns)) {
      if (Array.isArray(input.fields[picker]) && input.fields[picker].length) values[via] = input.fields[picker];
    }
    const { row } = await api(user, "POST", `${dbPath(target)}/rows`, { title: input.title, values, templateId: null });
    return { option: { id: row.id, title: row.title } };
  });

  function entryValues(user, entry, tracker, properties) {
    const presetText = { ...tracker.presets };
    if (tracker.modeProperty) {
      const { config } = properties.find(({ id }) => id === tracker.modeProperty);
      const names = new Set(["en", "fr", "de", "es", "it"].map((locale) => translator(locale)(entry.mode).toLowerCase()));
      const match = config.options?.find(({ name }) => names.has(name.toLowerCase()));
      if (match) presetText[tracker.modeProperty] = match.name;
      else delete presetText[tracker.modeProperty];
    }
    const values = { ...cells.fromText(user.id, tracker.databaseId, presetText, { now: entry.now, strict: false }) };
    // The core API validates names when writing. Ignore select presets for options since removed.
    for (const { id, type, config } of properties) {
      if (!Object.hasOwn(values, id) || !["select", "status", "multi_select"].includes(type)) continue;
      const valid = (value) => config.options?.some((option) => option.id === value || option.name.toLowerCase() === String(value).toLowerCase());
      if (Array.isArray(values[id])) values[id] = values[id].filter(valid);
      else if (!valid(values[id])) delete values[id];
    }
    for (const { propertyId, required } of tracker.pickers) {
      // An explicitly cleared value overrides the preset.
      if (Object.hasOwn(entry.fields, propertyId)) values[propertyId] = entry.fields[propertyId];
      if (required && !supplied(values[propertyId])) throw fail(422, "timer_required", "fillRequired");
    }
    values[tracker.whenProperty] = { start: entry.start, end: entry.end };
    if (tracker.durationProperty) {
      const duration = entry.focusMs / (tracker.durationUnit === "hours" ? HOUR : MINUTE);
      values[tracker.durationProperty] = Math.round(duration * 100) / 100;
    }
    const title = tracker.commentProperty === "title" && entry.comment ? entry.comment.slice(0, 500) : text(entry.mode);
    if (tracker.commentProperty && tracker.commentProperty !== "title") values[tracker.commentProperty] = entry.comment;
    return { title, values };
  }

  const logged = (user) => data.get(user.id, "logged") ?? [];
  function rememberLog(user, record) {
    data.set(user.id, "logged", [...logged(user).filter(({ entryId }) => entryId !== record.entryId).slice(-199), record]);
  }
  nibloft.registerMobileTimer?.({
    state: timer,
    write: writeState,
    transition,
    preferences: prefs,
    writePreferences,
    prepareLog(user, body, columns) {
      const entry = parse(logShape, body);
      const tracker = trackerFor(user, entry.trackerId);
      if (!isLongEnough(entry, tracker)) throw fail(422, "timer_short", "shortLog");
      const properties = columns(tracker.databaseId);
      validateTracker(tracker, properties, false);
      return { ...entryValues(user, entry, tracker, properties), entryId: entry.entryId, trackerId: tracker.id, databaseId: tracker.databaseId };
    },
    rememberLog,
  });
  // Serialize writes per person. Two tabs and offline replays must not both create the same row.
  const logWrites = new Map();
  function writeLog(user, write) {
    const done = (logWrites.get(user.id) ?? Promise.resolve()).catch(() => {}).then(write);
    logWrites.set(user.id, done);
    return done.finally(() => {
      if (logWrites.get(user.id) === done) logWrites.delete(user.id);
    });
  }
  nibloft.route("POST", "/log", ({ user, body }) => {
    const entry = parse(logShape, body);
    return writeLog(user, async () => {
      const previous = logged(user).find(({ entryId }) => entryId === entry.entryId);
      if (previous) {
        requireEditor(user, previous.databaseId);
        return { rowId: previous.rowId };
      }
      const tracker = trackerFor(user, entry.trackerId);
      if (!isLongEnough(entry, tracker)) throw fail(422, "timer_short", "shortLog");
      const properties = await listColumns(user, tracker.databaseId);
      validateTracker(tracker, properties, false);
      const { title, values } = entryValues(user, entry, tracker, properties);
      const { row } = await api(user, "POST", `${dbPath(tracker.databaseId)}/rows`, { title, values });
      rememberLog(user, { entryId: entry.entryId, rowId: row.id, trackerId: tracker.id, databaseId: tracker.databaseId });
      live.send(user.id, { kind: "log", trackerId: tracker.id });
      return { rowId: row.id };
    });
  });
  nibloft.route("DELETE", "/log/:rowId", ({ user, params, query }) =>
    writeLog(user, async () => {
      const record = logged(user).find(({ rowId, trackerId }) => rowId === params.rowId && trackerId === query.trackerId);
      if (!record) throw missing();
      requireEditor(user, record.databaseId);
      if (nibloft.pages.role(user.id, params.rowId)) await api(user, "POST", `${dbPath(record.databaseId)}/rows/delete`, { ids: [params.rowId] });
      live.send(user.id, { kind: "log", trackerId: record.trackerId });
      return { ok: true };
    }),
  );

  nibloft.route("GET", "/trackers/:id/totals", async ({ user, params, query }) => {
    const tracker = trackerFor(user, params.id);
    const today = parse(localDate, query.now ?? localTime(Date.now())).slice(0, 10);
    const monday = new Date(today + "T12:00Z");
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const weekStart = monday.toISOString().slice(0, 10);
    let todayMinutes = 0;
    let week = 0;
    let cursor = null;
    do {
      const result = await api(user, "POST", `${dbPath(tracker.databaseId)}/query`, {
        filters: [
          { propertyId: tracker.whenProperty, operator: "on_or_after", value: weekStart },
          { propertyId: tracker.whenProperty, operator: "on_or_before", value: today },
        ],
        limit: 1000,
        ...(cursor === null ? {} : { cursor }),
      });
      for (const row of result.rows) {
        if (row.createdBy !== user.id) continue;
        const range = row.values[tracker.whenProperty];
        const amount = row.values[tracker.durationProperty];
        const minutes =
          typeof amount === "number"
            ? amount * (tracker.durationUnit === "hours" ? 60 : 1)
            : Math.max(0, (Date.parse(range?.end + "Z") - Date.parse(range?.start + "Z")) / MINUTE) || 0;
        week += minutes;
        if (range?.start?.slice(0, 10) === today) todayMinutes += minutes;
      }
      cursor = result.nextCursor;
    } while (cursor !== null);
    return { today: todayMinutes, week };
  });

  nibloft.route("POST", "/templates/:kind", async ({ user, params, body }) => {
    const kind = parse(z.enum(["study", "work"]), params.kind);
    const { workspaceId } = parse(z.object({ workspaceId: key }), body);
    if (user.role === "guest") throw fail(403, "timer_access", "noAccess");
    const call = (method, path, values) => api(user, method, path, values);
    const result = await makeTemplate(call, text, kind, workspaceId);
    try {
      saveTracker(user, result.tracker);
    } catch (error) {
      await call("DELETE", `/pages/${result.pageId}`).catch(() => {});
      throw error;
    }
    live.send(user.id, { kind: "trackers" });
    return result;
  });
}
