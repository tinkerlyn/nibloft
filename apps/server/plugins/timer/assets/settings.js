import { durationLimits, MODES, PICKER_TYPES } from "./engine.js";
import { browserId } from "./model.js";

const noPreset = ["title", "file", "created_time", "last_edited_time", "created_by", "last_edited_by", "unique_id", "rollup", "formula"];
const blank = () => ({
  id: browserId(),
  name: "",
  icon: "⏱️",
  databaseId: "",
  whenProperty: "",
  durationProperty: null,
  durationUnit: "minutes",
  commentProperty: "title",
  modeProperty: null,
  pickers: [],
  presets: {},
  pomodoroLog: "session",
  defaultMode: "pomodoro",
  minMinutes: 1,
  maxHours: 8,
});

export function settingsComponents(React, ui, model) {
  const { h, Button, Icon, Field, Dialog, ErrorLine, useResource, Styles } = ui;
  const { t } = model;

  function NumberField({ label, value, min = 1, max, step = 1, onChange }) {
    return h(Field, { label }, h("input", { type: "number", min, max, step, required: true, value, onChange: ({ target }) => onChange(target.value) }));
  }
  function Choice({ label, value, choices, onChange, required }) {
    return h(
      Field,
      { label },
      h(
        "select",
        { value: value ?? "", required, onChange: ({ target }) => onChange(target.value || null) },
        choices.map(([id, name]) => h("option", { value: id, key: id }, name)),
      ),
    );
  }
  function Check({ label, value, onChange }) {
    return h("label", { className: "timer-row" }, h("input", { type: "checkbox", checked: value, onChange: ({ target }) => onChange(target.checked) }), label);
  }
  function DurationFields({ durations, onChange, keys = Object.keys(durationLimits) }) {
    return h(
      "div",
      { className: "timer-grid" },
      keys.map((key) =>
        h(NumberField, {
          key,
          label: key === "rounds" ? t(key) : `${t(key)} · ${t("minutes")}`,
          max: durationLimits[key],
          value: durations[key],
          onChange: (value) => onChange({ ...durations, [key]: value }),
        }),
      ),
    );
  }

  function Preferences({ prefs }) {
    const [draft, setDraft] = React.useState(prefs);
    const [permission, setPermission] = React.useState(() => window.Notification?.permission);
    const [dirty, setDirty] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [saving, setSaving] = React.useState(false);
    React.useEffect(() => {
      if (!dirty) setDraft(prefs);
    }, [prefs, dirty]);
    const set = (key, value) => {
      setDirty(true);
      setDraft((old) => ({ ...old, [key]: value }));
    };

    async function save(event) {
      event.preventDefault();
      setError(null);
      setSaving(true);
      try {
        await model.updatePrefs({
          ...draft,
          idleMinutes: Number(draft.idleMinutes),
          durations: Object.fromEntries(Object.entries(draft.durations).map(([key, value]) => [key, Number(value)])),
        });
        setDirty(false);
      } catch (error) {
        setError(error.message || t("saveError"));
      } finally {
        setSaving(false);
      }
    }

    return h(
      "form",
      { className: "timer-stack", onSubmit: save },
      h("h3", { className: "timer-heading" }, t("preferences")),
      ["sound", "notify", "autoStartBreaks", "autoStartFocus", "askBeforeSaving"].map((key) =>
        h(Check, {
          key,
          label: t(key),
          value: draft[key],
          onChange: (value) => {
            if (key === "notify" && value) void model.requestNotifications()?.then(setPermission);
            set(key, value);
          },
        }),
      ),
      permission === "denied" && h("p", { className: "timer-caption" }, t("notificationsDenied")),
      h(NumberField, { label: t("idleMinutes"), min: 0, max: 1440, value: draft.idleMinutes, onChange: (value) => set("idleMinutes", value) }),
      h(DurationFields, { durations: draft.durations, onChange: (value) => set("durations", value) }),
      h(ErrorLine, { error }),
      h("div", { className: "timer-actions" }, h(Button, { type: "submit", disabled: !dirty || saving }, t("save"))),
    );
  }

  function TrackerEditor({ tracker, onClose, onTemplate }) {
    const [draft, setDraft] = React.useState(tracker ?? blank);
    const [query, setQuery] = React.useState("");
    const [error, setError] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const [structure, bump] = React.useReducer((n) => n + 1, 0);
    const db = useResource("/databases");
    const columns = useResource(draft.databaseId ? `/databases/${draft.databaseId}/columns` : null, 0, structure);
    const properties = columns.data?.properties ?? [];
    const select = (property) => [property.id, property.name];
    const none = ["", t("none")];
    const databases = (db.data?.databases ?? []).filter(
      ({ id, title }) => id === draft.databaseId || title.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    );
    const set = (key, value) => setDraft((old) => ({ ...old, [key]: value }));
    const columnChoices = (type) => properties.filter((p) => p.type === type).map(select);
    const validWhen = properties.some((p) => p.id === draft.whenProperty && p.type === "date" && p.config.includeTime);
    const dates = properties.filter((p) => p.type === "date").map((p) => [p.id, p.config.includeTime ? p.name : t("dateOnly", { name: p.name })]);
    const pickerChoices = (current) =>
      properties
        .filter(
          (p) =>
            PICKER_TYPES.includes(p.type) &&
            (p.id === current ||
              (!draft.pickers.some(({ propertyId }) => propertyId === p.id) &&
                ![draft.commentProperty, draft.durationProperty, draft.modeProperty].includes(p.id))),
        )
        .map(select);
    const presetChoices = (current) =>
      properties.filter((p) => !noPreset.includes(p.type) && (p.id === current || !Object.hasOwn(draft.presets, p.id))).map(select);
    function pickDatabase(databaseId) {
      setDraft((old) => ({
        ...old,
        databaseId,
        whenProperty: "",
        durationProperty: null,
        commentProperty: "title",
        modeProperty: null,
        pickers: [],
        presets: {},
      }));
    }
    function editPicker(index, patch) {
      set(
        "pickers",
        draft.pickers.map((picker, i) => (i === index ? { ...picker, ...patch } : picker)),
      );
    }
    function move(from, to) {
      const pickers = [...draft.pickers];
      [pickers[from], pickers[to]] = [pickers[to], pickers[from]];
      set("pickers", pickers);
    }
    function editPreset(before, after, value) {
      const presets = { ...draft.presets };
      delete presets[before];
      if (after) presets[after] = value;
      set("presets", presets);
    }
    async function run(work) {
      setBusy(true);
      setError(null);
      try {
        await work();
      } catch (error) {
        setError(error.message || t("saveError"));
      } finally {
        setBusy(false);
      }
    }
    function addColumns() {
      void run(async () => {
        const { whenProperty, durationProperty } = await model.call(`/databases/${draft.databaseId}/columns`, {
          method: "POST",
          body: { durationUnit: draft.durationUnit, whenProperty: draft.whenProperty || null, durationProperty: draft.durationProperty },
        });
        setDraft((old) => ({ ...old, whenProperty, durationProperty }));
        bump();
      });
    }
    function save(event) {
      event.preventDefault();
      void run(async () => {
        await model.call(`/trackers/${draft.id}`, {
          method: "PUT",
          body: { ...draft, minMinutes: Number(draft.minMinutes), maxHours: Number(draft.maxHours) },
        });
        await model.refreshTrackers();
        onClose();
      });
    }

    if (!db.data || !db.data.databases.length) {
      return h(
        Dialog,
        { title: tracker ? t("edit") : t("newTracker"), onClose },
        db.error ? h(ErrorLine, { error: db.error }) : h("p", { className: "timer-caption", role: "status" }, t(db.data ? "noDatabases" : "loading")),
        db.data &&
          model.user.role !== "guest" &&
          h(
            "div",
            { className: "timer-row" },
            h("span", { className: "timer-caption" }, t("fromTemplate")),
            ["study", "work"].map((kind) => h(Button, { key: kind, onClick: () => onTemplate(kind) }, t(kind))),
          ),
      );
    }

    return h(
      Dialog,
      { title: tracker ? t("edit") : t("newTracker"), onClose },
      h(
        "form",
        { className: "timer-stack", onSubmit: save },
        h(
          "div",
          { className: "timer-grid" },
          h(
            Field,
            { label: t("name") },
            h("input", { required: true, maxLength: 100, value: draft.name, onChange: ({ target }) => set("name", target.value) }),
          ),
          h(Field, { label: t("icon") }, h("input", { maxLength: 24, value: draft.icon, onChange: ({ target }) => set("icon", target.value) })),
        ),
        h(Field, { label: t("search") }, h("input", { type: "search", value: query, onChange: ({ target }) => setQuery(target.value) })),
        h(Choice, {
          label: t("database"),
          required: true,
          value: draft.databaseId,
          choices: [none, ...databases.map(({ id, title }) => [id, title || t("untitled")])],
          onChange: pickDatabase,
        }),
        h(ErrorLine, { error: db.error ?? columns.error }),
        draft.databaseId &&
          h(
            React.Fragment,
            null,
            h(Choice, {
              label: t("when"),
              value: draft.whenProperty,
              required: true,
              choices: [none, ...dates],
              onChange: (value) => set("whenProperty", value),
            }),
            columns.data && !validWhen && h("div", null, h(Button, { disabled: busy, onClick: addColumns }, t("addColumns"))),
            h(
              "div",
              { className: "timer-grid" },
              h(Choice, {
                label: t("duration"),
                value: draft.durationProperty,
                choices: [none, ...columnChoices("number")],
                onChange: (value) => set("durationProperty", value),
              }),
              h(Choice, {
                label: t("durationUnit"),
                value: draft.durationUnit,
                choices: ["minutes", "hours"].map((id) => [id, t(id)]),
                onChange: (value) => set("durationUnit", value),
              }),
              h(Choice, {
                label: t("comment"),
                value: draft.commentProperty,
                choices: [none, ["title", t("title")], ...columnChoices("text")],
                onChange: (value) => set("commentProperty", value),
              }),
              h(Choice, {
                label: t("mode"),
                value: draft.modeProperty,
                choices: [none, ...columnChoices("select")],
                onChange: (value) => set("modeProperty", value),
              }),
            ),
            h(
              "div",
              { className: "timer-stack timer-separator" },
              h("h3", { className: "timer-heading" }, t("pickers")),
              draft.pickers.map((picker, index) =>
                h(
                  "div",
                  { key: picker.propertyId, className: "timer-tracker timer-stack" },
                  h(Choice, {
                    label: t("column"),
                    value: picker.propertyId,
                    choices: pickerChoices(picker.propertyId),
                    onChange: (value) => editPicker(index, { propertyId: value }),
                  }),
                  h(
                    "div",
                    { className: "timer-row" },
                    h(Check, { label: t("required"), value: picker.required, onChange: (value) => editPicker(index, { required: value }) }),
                    h(Icon, { label: t("moveUp"), glyph: "↑", disabled: index === 0, onClick: () => move(index, index - 1) }),
                    h(Icon, { label: t("moveDown"), glyph: "↓", disabled: index === draft.pickers.length - 1, onClick: () => move(index, index + 1) }),
                    h(Icon, {
                      label: t("remove"),
                      glyph: "×",
                      onClick: () =>
                        set(
                          "pickers",
                          draft.pickers.filter((_, n) => n !== index),
                        ),
                    }),
                  ),
                ),
              ),
              draft.pickers.length < 4 &&
                pickerChoices().length > 0 &&
                h(
                  "div",
                  null,
                  h(Button, { onClick: () => set("pickers", [...draft.pickers, { propertyId: pickerChoices()[0][0], required: false }]) }, t("addPicker")),
                ),
            ),
            h(
              "div",
              { className: "timer-stack timer-separator" },
              h("h3", { className: "timer-heading" }, t("presets")),
              h("p", { className: "timer-caption" }, t("presetHint")),
              Object.entries(draft.presets).map(([id, value]) =>
                h(
                  "div",
                  { className: "timer-row", key: id },
                  h(Choice, { label: t("column"), value: id, choices: presetChoices(id), onChange: (next) => editPreset(id, next, value) }),
                  h(Field, { label: t("value") }, h("input", { value, maxLength: 2000, onChange: ({ target }) => editPreset(id, id, target.value) })),
                  h(Icon, { label: t("remove"), glyph: "×", onClick: () => editPreset(id, null) }),
                ),
              ),
              presetChoices().length > 0 && h("div", null, h(Button, { onClick: () => editPreset(null, presetChoices()[0][0], "") }, t("addPreset"))),
            ),
          ),
        h(
          "div",
          { className: "timer-grid timer-separator" },
          h(Choice, {
            label: t("pomodoroLog"),
            value: draft.pomodoroLog,
            choices: [
              ["session", t("session")],
              ["focus", t("eachFocus")],
            ],
            onChange: (value) => set("pomodoroLog", value),
          }),
          h(Choice, {
            label: t("defaultMode"),
            value: draft.defaultMode,
            choices: MODES.map((id) => [id, t(id)]),
            onChange: (value) => set("defaultMode", value),
          }),
          h(NumberField, { label: t("minMinutes"), min: 0, max: 1440, step: "any", value: draft.minMinutes, onChange: (value) => set("minMinutes", value) }),
          h(NumberField, { label: t("maxHours"), min: 0.1, max: 168, step: "any", value: draft.maxHours, onChange: (value) => set("maxHours", value) }),
        ),
        h(ErrorLine, { error }),
        h(
          "div",
          { className: "timer-actions" },
          h(Button, { onClick: onClose }, t("cancel")),
          h(Button, { type: "submit", tone: "primary", disabled: busy || !validWhen }, t("save")),
        ),
      ),
    );
  }

  function TemplateDialog({ kind, onClose }) {
    const [spaces, setSpaces] = React.useState(null);
    const [pageId, setPageId] = React.useState(null);
    const [workspaceId, select] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(null);
    React.useEffect(() => {
      const abort = new AbortController();
      fetch("/api/workspaces", { credentials: "same-origin", signal: abort.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(t("saveError"));
          const { workspaces } = await res.json();
          if (abort.signal.aborted) return;
          const available = workspaces.filter(({ role }) => ["owner", "editor"].includes(role));
          setSpaces(available);
          select(available[0]?.id ?? "");
        })
        .catch(() => {
          if (!abort.signal.aborted) setError(t("saveError"));
        });
      return () => abort.abort();
    }, []);

    async function create(event) {
      event.preventDefault();
      setBusy(true);
      setError(null);
      try {
        const result = await model.call(`/templates/${kind}`, { method: "POST", body: { workspaceId } });
        setPageId(result.pageId);
        await model.refreshTrackers();
      } catch (error) {
        setError(error.message || t("saveError"));
      } finally {
        setBusy(false);
      }
    }
    if (pageId) {
      const path = `/page/${encodeURIComponent(pageId)}`;
      return h(
        Dialog,
        { title: t(kind), onClose },
        h(
          "a",
          {
            className: "timer-link",
            href: path,
            "data-timer-autofocus": "",
            onClick: (event) => {
              if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onClose();
              model.navigate(path);
            },
          },
          t("openTracking"),
        ),
      );
    }
    return h(
      Dialog,
      { title: t(kind), onClose },
      h(
        "form",
        { className: "timer-stack", onSubmit: create },
        spaces?.length
          ? h(Choice, {
              label: t("space"),
              required: true,
              value: workspaceId,
              choices: [["", t("none")], ...spaces.map(({ id, name }) => [id, name])],
              onChange: select,
            })
          : !error && h("p", { className: "timer-caption", role: "status" }, t(spaces ? "noSpaces" : "loading")),
        h(ErrorLine, { error }),
        h(
          "div",
          { className: "timer-actions" },
          h(Button, { onClick: onClose }, t("cancel")),
          h(Button, { type: "submit", tone: "primary", disabled: busy || !workspaceId }, t(busy ? "creating" : "createSetup")),
        ),
      ),
    );
  }

  function DeleteTracker({ tracker, onClose }) {
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState(null);
    async function remove() {
      setBusy(true);
      try {
        await model.call(`/trackers/${tracker.id}`, { method: "DELETE" });
        await model.refreshTrackers();
        if (model.current().state.status === "idle" && model.current().state.trackerId === tracker.id) {
          await model.command("track", { id: null });
        }
        onClose();
      } catch (error) {
        setError(error.message || t("saveError"));
      } finally {
        setBusy(false);
      }
    }
    return h(
      Dialog,
      { title: t("delete"), onClose },
      h("p", null, t("deleteConfirm", { name: tracker.name })),
      h(ErrorLine, { error }),
      h("div", { className: "timer-actions" }, h(Button, { onClick: onClose }, t("cancel")), h(Button, { onClick: remove, disabled: busy }, t("delete"))),
    );
  }

  function Account() {
    const view = React.useSyncExternalStore(model.subscribe, model.current);
    const [editor, setEditor] = React.useState(null);
    const [template, setTemplate] = React.useState(null);
    const [deleting, setDeleting] = React.useState(null);
    return h(
      "div",
      { className: "timer-account nib-timer timer-stack" },
      h(Styles),
      h(Preferences, { prefs: view.prefs }),
      h(
        "section",
        { className: "timer-stack timer-separator" },
        h("h3", { className: "timer-heading" }, t("trackers")),
        h("p", { className: "timer-caption" }, t("trackerHint")),
        view.trackers.map((tracker) =>
          h(
            "div",
            { className: "timer-row timer-tracker", key: tracker.id },
            h("span", { className: "timer-fill" }, tracker.icon, " ", tracker.name),
            h(Button, { onClick: () => setEditor({ tracker }) }, t("edit")),
            h(Icon, { label: t("delete"), glyph: "×", onClick: () => setDeleting(tracker) }),
          ),
        ),
        h("div", { className: "timer-row" }, h(Button, { onClick: () => setEditor({}) }, t("blank"))),
        model.user.role !== "guest" &&
          h(
            "div",
            { className: "timer-row" },
            h("span", { className: "timer-caption" }, t("fromTemplate")),
            ["study", "work"].map((kind) => h(Button, { key: kind, onClick: () => setTemplate(kind) }, t(kind))),
          ),
      ),
      editor &&
        h(TrackerEditor, {
          tracker: editor.tracker,
          onClose: () => setEditor(null),
          onTemplate: (kind) => {
            setEditor(null);
            setTemplate(kind);
          },
        }),
      template && h(TemplateDialog, { kind: template, onClose: () => setTemplate(null) }),
      deleting && h(DeleteTracker, { tracker: deleting, onClose: () => setDeleting(null) }),
    );
  }

  return { Account, DurationFields };
}
