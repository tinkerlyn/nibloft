function toSelection(value) {
  return Array.isArray(value) ? value : value ? [value] : [];
}

export function pickerComponents(React, ui, model) {
  const { h, Button, ErrorLine, Field, useResource } = ui;
  const { t } = model;

  function Options({ tracker, column, value, preset, fields, onChange }) {
    const [open, setOpen] = React.useState(false);
    const [q, setQ] = React.useState("");
    const [version, bump] = React.useReducer((n) => n + 1, 0);
    const [error, setError] = React.useState(null);
    const [saving, setSaving] = React.useState(false);
    const multi = ["multi_select", "person", "relation"].includes(column.type);
    const selection = toSelection(value);
    const selectionKey = selection.join(",");
    const params = new URLSearchParams({ selected: selectionKey });
    if (q && open) params.set("q", q);
    const index = tracker.pickers.findIndex(({ propertyId }) => propertyId === column.id);
    const filter = Object.fromEntries(
      tracker.pickers.slice(0, index).flatMap(({ propertyId }) => {
        const values = fields[propertyId];
        return Array.isArray(values) && values.length ? [[propertyId, values]] : [];
      }),
    );
    if (Object.keys(filter).length) params.set("filter", JSON.stringify(filter));
    const base = `/trackers/${tracker.id}/options/${column.id}`;
    const { data, error: loadError } = useResource(open || selection.length ? `${base}?${params}` : null, q ? 180 : 0, version);
    const labels = React.useRef(new Map());
    for (const option of data?.options ?? []) labels.current.set(option.id, option.title);
    const summary = selection
      .map((id) => labels.current.get(id))
      .filter(Boolean)
      .join(", ");
    const change = React.useRef(onChange);
    change.current = onChange;
    React.useEffect(() => {
      if (!data?.invalidSelection?.length) return;
      const valid = selectionKey.split(",").filter((id) => !data.invalidSelection.includes(id));
      change.current({ [column.id]: valid });
    }, [data, selectionKey, column.id]);

    function choose(option) {
      const deselect = selection.includes(option.id);
      const next = deselect ? selection.filter((id) => id !== option.id) : [...selection, option.id];
      const patch = { [column.id]: multi ? next : deselect ? null : option.id };
      if (!deselect) {
        for (const [id, values] of Object.entries(option.fills ?? {})) {
          if (!toSelection(fields[id]).length) patch[id] = values;
        }
      }
      onChange(patch);
      if (!multi) setOpen(false);
    }

    async function create() {
      setError(null);
      setSaving(true);
      try {
        const { option } = await model.call(base, { method: "POST", body: { title: q.trim(), fields } });
        labels.current.set(option.id, option.title);
        choose(option);
        setQ("");
        bump();
      } catch (error) {
        setError(error.message || t("saveError"));
      } finally {
        setSaving(false);
      }
    }

    const required = tracker.pickers.some(({ propertyId, required }) => propertyId === column.id && required);
    return h(
      "details",
      { className: "timer-picker", open, onToggle: (event) => setOpen(event.currentTarget.open) },
      h(
        "summary",
        null,
        h("span", { className: "timer-caption" }, column.name, required ? " *" : ""),
        " ",
        summary || (selection.length ? t("loading") : preset ? t("presetDefault", { value: preset }) : t("none")),
      ),
      open &&
        h(
          "div",
          { className: "timer-pick-pop" },
          h("input", {
            type: "search",
            placeholder: t("search"),
            "aria-label": `${column.name} · ${t("search")}`,
            value: q,
            onChange: (event) => setQ(event.target.value),
          }),
          h(
            "div",
            { className: "timer-pick-list" },
            (data?.options ?? []).map((option) =>
              h(
                Button,
                {
                  key: option.id,
                  tone: "quiet",
                  "aria-pressed": selection.includes(option.id),
                  onClick: () => choose(option),
                },
                option.title,
              ),
            ),
            !data && !loadError && h("span", { className: "timer-caption" }, t("loading")),
            data && !data.options.length && h("span", { className: "timer-caption" }, t("noOptions")),
          ),
          data?.canCreate && q.trim() && h(Button, { onClick: create, disabled: saving }, "+ ", t("create", { title: q.trim() })),
          h(ErrorLine, { error: error ?? loadError }),
        ),
    );
  }

  function InputPicker({ column, value, preset, required, onChange }) {
    const [draft, setDraft] = React.useState(value ?? "");
    const edited = React.useRef(false);
    React.useEffect(() => setDraft(value ?? ""), [value]);
    const apply = (value) => onChange({ [column.id]: value });
    if (column.type === "checkbox") {
      const defaultValue = /^(true|yes|1)$/i.test(preset) ? t("yes") : /^(false|no|0)$/i.test(preset) ? t("no") : preset;
      return h(
        Field,
        { label: column.name + (required ? " *" : "") },
        h(
          "select",
          {
            value: preset ? "_preset" : value == null ? "" : String(value),
            "aria-required": required,
            onChange: ({ target }) => apply(target.value === "" ? null : target.value === "true"),
          },
          preset && h("option", { value: "_preset", disabled: true }, t("presetDefault", { value: defaultValue })),
          [
            ["", "none"],
            ["true", "yes"],
            ["false", "no"],
          ].map(([value, name]) => h("option", { value, key: name }, t(name))),
        ),
      );
    }
    const number = column.type === "number";
    return h(
      Field,
      { label: column.name + (required ? " *" : "") },
      h("input", {
        type: number ? "number" : "text",
        value: draft,
        "aria-required": required,
        step: number ? "any" : undefined,
        maxLength: 2000,
        placeholder: preset ? t("presetDefault", { value: preset }) : undefined,
        onChange: ({ target }) => {
          edited.current = true;
          setDraft(target.value);
        },
        onBlur: () => {
          if (!edited.current) return;
          edited.current = false;
          const value = draft === "" ? null : number ? Number(draft) : draft;
          apply(value);
        },
      }),
    );
  }

  function Pickers({ tracker, properties, fields, onChange }) {
    return tracker.pickers.map(({ propertyId, required }) => {
      const column = properties.find((item) => item.id === propertyId);
      if (!column) return null;
      const value = fields[propertyId];
      const preset = Object.hasOwn(fields, propertyId) ? null : tracker.presets[propertyId];
      return ["checkbox", "number", "text"].includes(column.type)
        ? h(InputPicker, { key: propertyId, column, required, value, preset, onChange })
        : h(Options, { key: propertyId, tracker, column, value, preset, fields, onChange });
    });
  }

  return { Pickers };
}
