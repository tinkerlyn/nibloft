import { TIMER_COMMENT_LIMIT, timerReviewMinutes, validateTimerReview } from "./review-rules.js";
import { elapsed, formatMinutes, localTime, MINUTE, MODES } from "./engine.js";

const countdownPresets = [5, 10, 15, 25, 45, 60];
const pomodoroPresets = [
  [25, 5],
  [50, 10],
];
const icon = (state) => (state.mode !== "pomodoro" ? "⏱" : state.phase === "focus" ? "🍅" : "☕");
// Only the timer\'s own icons: a page titled "10:30 Standup · Notes" keeps its title.
const timePrefix = /^(?:(?:\d+:)?\d{2}:\d{2} (?:⏱|🍅|☕) · )+/u;

export function timerComponents(React, nibloft, model, ui, Pickers, Account, DurationFields) {
  const { h, Dialog, ConfirmDiscard, Button, Glyph, Icon, Field, ErrorLine, Styles, useResource } = ui;
  const { t } = model;
  const useView = () => React.useSyncExternalStore(model.subscribe, model.current);

  function useClock() {
    const [time, setTime] = React.useState(model.time);
    React.useEffect(() => {
      const unsubscribe = model.subscribeClock(setTime);
      setTime(model.time());
      return unsubscribe;
    }, []);
    return time;
  }

  function Clock({ as = "span", ...props }) {
    return h(as, props, useClock());
  }

  function Indicator({ state }) {
    return state.status === "paused" ? h(Glyph, { name: "pause" }) : h("span", { "aria-hidden": true }, icon(state));
  }

  function Badge() {
    const { state } = useView();
    return state.status === "idle"
      ? null
      : h("span", { style: { display: "inline-flex", alignItems: "center", gap: 4, fontVariantNumeric: "tabular-nums" } }, h(Indicator, { state }), h(Clock));
  }

  function TabTitle({ state }) {
    const time = useClock();
    React.useLayoutEffect(() => {
      if (state.status !== "running") return;
      const prefix = `${time} ${icon(state)} · `;
      const apply = () => {
        const title = prefix + document.title.replace(timePrefix, "");
        if (document.title !== title) document.title = title;
      };
      apply();
      const observer = new MutationObserver(apply);
      const title = document.querySelector("title");
      if (title) observer.observe(title, { childList: true, subtree: true, characterData: true });
      return () => {
        observer.disconnect();
        const title = document.title.replace(timePrefix, "");
        if (document.title !== title) document.title = title;
      };
    }, [state.status, state.phase, state.mode, time]);
    return null;
  }

  function Toast({ toast, inPanel = false }) {
    const [hovered, setHovered] = React.useState(false);
    const [focused, setFocused] = React.useState(false);
    const remaining = React.useRef(0);
    const paused = hovered || focused;
    React.useEffect(() => {
      remaining.current = toast?.rowId ? 12_000 : 5500;
    }, [toast]);
    React.useEffect(() => {
      if (!toast || paused) return;
      const started = Date.now();
      const timeout = setTimeout(model.clearToast, remaining.current);
      return () => {
        clearTimeout(timeout);
        remaining.current = Math.max(0, remaining.current - (Date.now() - started));
      };
    }, [toast, paused]);
    if (!toast) return null;
    const path = toast.rowId && `/page/${encodeURIComponent(toast.rowId)}`;
    return h(
      "div",
      {
        className: `nib-timer timer-row timer-toast ${inPanel ? "timer-toast-in-panel" : ""}`,
        onPointerEnter: (event) => {
          if (event.pointerType === "mouse") setHovered(true);
        },
        onPointerLeave: () => setHovered(false),
        onFocus: () => setFocused(true),
        onBlur: (event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        },
      },
      h("span", { role: "status", className: "timer-fill" }, toast.message),
      path &&
        h(
          React.Fragment,
          null,
          h(Button, { tone: "quiet", onClick: () => model.undo(toast) }, t("undo")),
          h(
            "a",
            {
              className: "timer-button timer-quiet",
              href: path,
              onClick: (event) => {
                if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                model.panel(false);
                model.clearToast();
                nibloft.navigate(path);
              },
            },
            t("open"),
          ),
        ),
      h(Icon, { label: t("close"), glyph: "close", onClick: model.clearToast }),
    );
  }

  function Presets({ state }) {
    const [custom, open] = React.useState(false);
    const [draft, setDraft] = React.useState(state.durations);
    const keys = state.mode === "pomodoro" ? ["focus", "short", "long", "rounds"] : ["countdown"];
    const choices =
      state.mode === "pomodoro"
        ? pomodoroPresets.map(([focus, short]) => [`${focus}/${short}`, { focus, short }])
        : countdownPresets.map((countdown) => [String(countdown), { countdown }]);
    const selected = choices.find(([, changes]) => Object.entries(changes).every(([key, value]) => state.durations[key] === value));
    return h(
      React.Fragment,
      null,
      h(
        "select",
        {
          className: "timer-presets",
          "aria-label": t("timerPresets"),
          value: custom ? "custom" : (selected?.[0] ?? "custom"),
          onChange: ({ target }) => {
            if (target.value === "custom") {
              setDraft(state.durations);
              open(true);
            } else {
              const changes = choices.find(([id]) => id === target.value)[1];
              void model.command("patch", { durations: { ...state.durations, ...changes } });
              open(false);
            }
          },
        },
        choices.map(([id]) => h("option", { value: id, key: id }, state.mode === "countdown" ? formatMinutes(Number(id), nibloft.locale) : id)),
        h("option", { value: "custom" }, t("custom")),
      ),
      (!selected || custom) &&
        h(
          "div",
          { className: "timer-row timer-center" },
          !custom &&
            h(
              Button,
              {
                tone: "quiet",
                onClick: () => {
                  setDraft(state.durations);
                  open(true);
                },
              },
              t("edit"),
            ),
          custom &&
            h(
              "form",
              {
                className: "timer-stack",
                onSubmit: (event) => {
                  event.preventDefault();
                  void model.command("patch", { durations: Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, Number(value)])) });
                  open(false);
                },
              },
              h(DurationFields, { durations: draft, onChange: setDraft, keys }),
              h(
                "div",
                { className: "timer-actions" },
                h(Button, { onClick: () => open(false) }, t("cancel")),
                h(Button, { tone: "primary", type: "submit" }, t("save")),
              ),
            ),
        ),
    );
  }

  function Comment({ initial }) {
    const [value, setValue] = React.useState(initial);
    const lastEdit = React.useRef(null);
    React.useEffect(() => {
      // Ignore the echo of an earlier debounced draft while the person is still typing.
      const sent = lastEdit.current;
      if (sent && initial !== sent.latest && sent.pending.includes(initial)) return;
      lastEdit.current = null;
      setValue(initial);
    }, [initial]);
    return h(
      Field,
      { label: t("comment") },
      h("input", {
        value,
        maxLength: 2000,
        onChange: ({ target }) => {
          const pending = lastEdit.current?.pending ?? [];
          lastEdit.current = { latest: target.value, pending: [...pending.slice(-15), value] };
          setValue(target.value);
          model.editComment(target.value);
        },
      }),
    );
  }

  function Panel({ view, currentPage }) {
    const { state, trackers, logVersion, toast } = view;
    const [discarding, setDiscarding] = React.useState(false);
    const tracker = trackers.find(({ id }) => id === state.trackerId);
    const idle = state.status === "idle";
    const showTracker = tracker && !view.selectionLocked;
    const columns = useResource(showTracker ? `/databases/${tracker.databaseId}/columns` : null, 0, trackers);
    const totals = useResource(showTracker ? `/trackers/${tracker.id}/totals?now=${localTime(Date.now()).slice(0, 10)}T00:00` : null, 0, logVersion);
    const context = useResource(
      idle && trackers.length && currentPage?.kind === "row" && currentPage.databaseId ? `/context/${encodeURIComponent(currentPage.databaseId)}` : null,
      0,
      trackers,
    );
    const round = ((state.round - 1) % state.durations.rounds) + 1;
    const toggle = idle ? "start" : state.status === "running" ? "pause" : "resume";

    async function trackPage() {
      const match = context.data?.match;
      if (!match) return;
      model.userGesture();
      const selected = await model
        .call(`/trackers/${match.trackerId}/options/${match.propertyId}?selected=${encodeURIComponent(currentPage.id)}`)
        .catch(() => null);
      const option = selected?.options.find(({ id }) => id === currentPage.id);
      if (!option) return;
      await model.command("track", {
        id: match.trackerId, databaseId: currentPage.databaseId,
        fields: { ...option.fills, [match.propertyId]: [currentPage.id] }, start: true,
      });
    }

    return h(
      Dialog,
      { title: t("timer"), panel: true, anchor: view.anchor, onClose: () => model.panel(false) },
      h(
        "div",
        { className: "timer-segments", role: "group", "aria-label": t("mode") },
        MODES.map((mode) =>
          h(
            Button,
            {
              key: mode,
              tone: "quiet",
              disabled: !idle && mode !== state.mode,
              "aria-pressed": state.mode === mode,
              onClick: () => model.command("patch", { mode }),
            },
            t(mode),
          ),
        ),
      ),
      h(Clock, { as: "div", className: "timer-clock", role: "timer", "aria-live": "off" }),
      state.mode === "pomodoro" &&
        h(
          "div",
          { className: "timer-stack" },
          !idle && h("span", { className: "timer-caption timer-center" }, t(state.phase)),
          h(
            "div",
            { className: "timer-row timer-center", role: "img", "aria-label": t("round", { round, rounds: state.durations.rounds }) },
            Array.from({ length: state.durations.rounds }, (_, index) =>
              h("span", { className: "timer-dot", key: index, "data-active": index < round - Number(state.phase === "focus") }),
            ),
          ),
        ),
      idle && state.mode !== "stopwatch" && h(Presets, { state, key: state.mode }),
      h(
        "div",
        { className: "timer-row timer-center" },
        h(Button, { tone: "primary", "data-timer-autofocus": "", onClick: () => model.command("toggle") }, t(toggle)),
        !idle && h(Button, { onClick: () => model.command("stop") }, t("stop")),
        !idle && showTracker && h(Button, { tone: "quiet", onClick: () => setDiscarding(true) }, t("discard")),
        !idle && state.mode === "pomodoro" && h(Icon, { label: t("skip"), glyph: "skip", onClick: () => model.command("skip") }),
      ),
      h(
        "div",
        { className: "timer-stack timer-separator" },
        h(
          Field,
          { label: t("logTo") },
          h(
            "select",
            {
              value: tracker?.id ?? "",
              onChange: ({ target }) => (target.value === "_new" ? model.openSettings() : model.command("track", { id: target.value || null })),
            },
            h("option", { value: "" }, t("noLog")),
            trackers.map((tracker) => h("option", { key: tracker.id, value: tracker.id }, tracker.icon, " ", tracker.name)),
            h("option", { value: "_new" }, t("newTracker")),
          ),
        ),
        showTracker &&
          h(
            React.Fragment,
            null,
            columns.data
              ? h(Pickers, {
                  key: tracker.id,
                  tracker,
                  properties: columns.data.properties,
                  fields: state.fields,
                  onChange: (patch) => model.command("fields", patch),
                })
              : !columns.error &&
                  tracker.pickers.length > 0 &&
                  h(
                    "div",
                    {
                      className: "timer-caption timer-pickers-loading",
                      role: "status",
                      style: { "--timer-loading-height": `${tracker.pickers.length * 38}px` },
                    },
                    t("loading"),
                  ),
            h(Comment, { key: `${tracker.id}:${state.sessionStart}`, initial: state.comment }),
            h(ErrorLine, { error: columns.error ?? totals.error }),
            totals.data && h("span", { className: "timer-caption" }, t("today", { time: formatMinutes(totals.data.today, nibloft.locale) })),
          ),
        context.data?.match &&
          h(Button, { tone: "quiet", onClick: trackPage }, h(Glyph, { name: "resume" }), t("trackPage", { title: currentPage.title || t("untitled") })),
      ),
      view.queue.filter(({ locked }) => locked).map((item) => h(LockedDraft, { key: item.id, item })),
      view.hiddenReview &&
        view.queue.some(({ review, entry }) => review && entry.entryId === view.hiddenReview) &&
        h(Button, { onClick: () => model.dismissReview(null) }, t("review")),
      view.away && view.hiddenAway === view.away.at && h(Button, { onClick: () => model.dismissAway(null) }, t("reviewIdle")),
      toast && h(Toast, { toast, inPanel: true }),
      discarding &&
        h(ConfirmDiscard, {
          onClose: () => setDiscarding(false),
          onDiscard: () => {
            setDiscarding(false);
            void model.command("discard");
          },
        }),
    );
  }

  function LockedDraft({ item }) {
    const [busy, setBusy] = React.useState(false);
    async function act(action) {
      setBusy(true);
      try {
        await model.recover(item.id, action, (duration) => {
          const url = URL.createObjectURL(new Blob([duration + "\n"], { type: "text/plain" }));
          const link = document.createElement("a");
          link.href = url;
          link.download = "nibloft-timer-duration.txt";
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        });
      } finally {
        setBusy(false);
      }
    }
    return h("div", { className: "timer-stack timer-separator" },
      h("p", { className: "timer-caption" }, t(item.reason)),
      item.recoverable && h("div", { className: "timer-actions" },
        h(Button, { disabled: busy, onClick: () => void act("request") }, t("draftRequest")),
        h(Button, { disabled: busy, onClick: () => void act("recover") }, t("draftRecover")),
      ),
    );
  }

  const pillPosition = "nibloft-timer:pill-position";
  const getPosition = () => {
    try {
      const position = JSON.parse(localStorage.getItem(pillPosition));
      return Number.isFinite(position?.x) && Number.isFinite(position?.y) ? position : null;
    } catch {
      return null;
    }
  };
  function Pill({ state, tracker }) {
    const element = React.useRef(null);
    const drag = React.useRef(null);
    const [position, setPosition] = React.useState(getPosition);
    const [leftEdge, setLeftEdge] = React.useState(12);
    const [typing, setTyping] = React.useState(false);
    const value = tracker?.pickers.find(({ propertyId }) => state.fields[propertyId] != null);
    const values = value ? state.fields[value.propertyId] : null;
    const ids = Array.isArray(values) ? values : typeof values === "string" && values ? [values] : [];
    const labels = useResource(
      tracker && value && ids.length ? `/trackers/${tracker.id}/options/${value.propertyId}?selected=${encodeURIComponent(ids.join(","))}` : null,
    );
    const label = labels.data?.options
      .filter(({ id }) => ids.includes(id))
      .map(({ title }) => title)
      .join(", ");
    const hint = [tracker?.name, label].filter(Boolean).join(" · ");

    function clamp(x, y) {
      const bounds = element.current?.getBoundingClientRect();
      return {
        x: Math.max(6, Math.min(x, innerWidth - (bounds?.width ?? 0) - 6)),
        y: Math.max(6, Math.min(y, innerHeight - (bounds?.height ?? 0) - 6)),
      };
    }
    function commit(value) {
      setPosition(value);
      try {
        localStorage.setItem(pillPosition, JSON.stringify(value));
      } catch {}
    }
    React.useLayoutEffect(() => {
      const sidebar = document.querySelector("[data-plugin-sidebar-item=timer]")?.closest("aside") ?? document.querySelector("aside:has([data-sidebar-brand])");
      const content = document.querySelector("main");
      const resize = () => {
        if (!element.current) return;
        const sidebarRight = matchMedia("(min-width: 768px)").matches ? sidebar?.getBoundingClientRect().right : 0;
        const left = Math.max(sidebarRight || 0, content?.getBoundingClientRect().left ?? 0) + 12;
        setLeftEdge(clamp(left, 0).x);
        setPosition((previous) => {
          if (!previous) return null;
          const next = clamp(previous.x, previous.y);
          return next.x === previous.x && next.y === previous.y ? previous : next;
        });
      };
      const viewport = window.visualViewport;
      const editorFocus = () => {
        const touch = matchMedia("(any-pointer: coarse)").matches;
        const focused = document.activeElement;
        const editor = focused?.closest('[contenteditable="true"]');
        const keyboard = viewport && window.innerHeight - viewport.height > 120 && focused?.closest("main");
        setTyping(touch && Boolean(editor || keyboard));
      };
      const focusChange = () => queueMicrotask(editorFocus);
      const observer = new ResizeObserver(resize);
      [sidebar, content, element.current].filter(Boolean).forEach((item) => observer.observe(item));
      resize();
      editorFocus();
      window.addEventListener("resize", resize);
      viewport?.addEventListener("resize", editorFocus);
      document.addEventListener("focusin", focusChange);
      document.addEventListener("focusout", focusChange);
      return () => {
        observer.disconnect();
        window.removeEventListener("resize", resize);
        viewport?.removeEventListener("resize", editorFocus);
        document.removeEventListener("focusin", focusChange);
        document.removeEventListener("focusout", focusChange);
      };
    }, []);

    function down(event) {
      if (event.button !== 0) return;
      const { left, top } = element.current.getBoundingClientRect();
      drag.current = { id: event.pointerId, dx: event.clientX - left, dy: event.clientY - top };
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    function move(event) {
      if (drag.current?.id !== event.pointerId) return;
      setPosition(clamp(event.clientX - drag.current.dx, event.clientY - drag.current.dy));
    }
    function up(event) {
      if (drag.current?.id !== event.pointerId) return;
      commit(clamp(event.clientX - drag.current.dx, event.clientY - drag.current.dy));
      drag.current = null;
    }
    function key(event) {
      const delta = { ArrowLeft: [-12, 0], ArrowRight: [12, 0], ArrowUp: [0, -12], ArrowDown: [0, 12] }[event.key];
      if (!delta) return;
      event.preventDefault();
      const { left, top } = element.current.getBoundingClientRect();
      commit(clamp(left + delta[0], top + delta[1]));
    }
    const toggle = state.status === "paused" ? "resume" : "pause";

    return h(
      "div",
      {
        className: "nib-timer timer-pill",
        ref: element,
        "data-timer-pill": "",
        style: { visibility: typing ? "hidden" : undefined, ...(position ? { left: position.x, top: position.y, bottom: "auto" } : { left: leftEdge }) },
      },
      h(
        Button,
        {
          tone: "quiet",
          className: "timer-grip",
          title: t("movePill"),
          "aria-label": t("movePill"),
          onPointerDown: down,
          onPointerMove: move,
          onPointerUp: up,
          onPointerCancel: () => {
            drag.current = null;
          },
          onKeyDown: key,
        },
        h(Glyph, { name: "grip" }),
      ),
      h(
        Button,
        { tone: "quiet", "aria-label": t("openTimer"), onClick: () => model.panel(undefined, "pill") },
        h(Indicator, { state }),
        h(Clock, { className: "timer-pill-time" }),
        hint && h("span", { className: "timer-pill-text", title: hint }, hint),
      ),
      h(Icon, { label: t(toggle), glyph: toggle, onClick: () => model.command("toggle") }),
      h(Icon, { label: t("stop"), glyph: "stop", onClick: () => model.command("stop") }),
    );
  }

  function Review({ item, trackers }) {
    const [entry, setEntry] = React.useState(item.entry);
    const [minutes, setMinutes] = React.useState(() => timerReviewMinutes(item.entry.focusMs));
    const [busy, setBusy] = React.useState(false);
    const [discarding, setDiscarding] = React.useState(false);
    const [validation, setValidation] = React.useState(null);
    const tracker = trackers.find(({ id }) => id === entry.trackerId);
    const { data, error } = useResource(tracker ? `/databases/${tracker.databaseId}/columns` : null);
    const set = (key, value) => {
      setEntry((old) => ({ ...old, [key]: value }));
      setValidation(null);
    };
    function save(event) {
      event.preventDefault();
      const result = validateTimerReview(entry.start, entry.end, minutes);
      if ("error" in result) {
        setValidation(t(result.error));
        return;
      }
      setBusy(true);
      void model.review(entry.entryId, { ...entry, focusMs: result.focusMs }).finally(() => setBusy(false));
    }
    return h(
      Dialog,
      { title: t("review"), onClose: () => model.dismissReview(entry.entryId) },
      h(
        "form",
        { className: "timer-stack", onSubmit: save },
        h(
          "div",
          { className: "timer-grid" },
          [
            ["start", "began"],
            ["end", "ended"],
          ].map(([key, label]) =>
            h(
              Field,
              { label: t(label), key },
              h("input", { type: "datetime-local", required: true, value: entry[key], onChange: ({ target }) => set(key, target.value) }),
            ),
          ),
        ),
        h(
          Field,
          { label: t(entry.mode === "pomodoro" ? "loggedFocusMinutes" : "loggedMinutes") },
          h("input", {
            type: "number",
            step: "any",
            min: 0,
            required: true,
            value: minutes,
            onChange: ({ target }) => {
              setMinutes(target.value);
              setValidation(null);
            },
          }),
        ),
        tracker &&
          h(Pickers, {
            tracker,
            properties: data?.properties ?? [],
            fields: entry.fields,
            onChange: (fields) => set("fields", { ...entry.fields, ...fields }),
          }),
        h(Field, { label: t("comment") }, h("input", { maxLength: TIMER_COMMENT_LIMIT, value: entry.comment, onChange: ({ target }) => set("comment", target.value) })),
        h(ErrorLine, { error: validation ?? item.error ?? error }),
        h(
          "div",
          { className: "timer-actions" },
          h(Button, { onClick: () => setDiscarding(true), disabled: busy }, t("discard")),
          h(Button, { type: "submit", tone: "primary", disabled: busy || !tracker }, t(item.attempts ? "retry" : "save")),
        ),
      ),
      discarding && h(ConfirmDiscard, { onClose: () => setDiscarding(false), onDiscard: () => model.review(entry.entryId, null) }),
    );
  }

  function Away({ away, state }) {
    const time = new Intl.DateTimeFormat(nibloft.locale, { hour: "2-digit", minute: "2-digit" }).format(away.at);
    const title =
      away.kind === "idle"
        ? t("away", { time })
        : t("forgotten", { time: formatMinutes((away.duration ?? elapsed(state, Date.now())) / MINUTE, nibloft.locale) });
    return h(
      Dialog,
      { title, onClose: () => model.dismissAway(away.at) },
      h(
        "div",
        { className: "timer-actions" },
        h(Button, { onClick: () => model.resolveAway("discard") }, t("discard")),
        away.kind === "idle" && h(Button, { onClick: () => model.resolveAway("trim") }, t("trimIdle")),
        h(Button, { tone: "primary", "data-timer-autofocus": "", onClick: () => model.resolveAway("keep") }, t("keep")),
      ),
    );
  }

  function TimerRoot() {
    const view = useView();
    const currentPage = nibloft.useCurrentPage();
    React.useEffect(() => model.mount(), []);
    const tracker = !view.selectionLocked && view.trackers.find(({ id }) => id === view.state.trackerId);
    const review = view.queue.find(({ review, held }) => review && held == null);
    const reviewId = review && view.hiddenReview !== review.entry.entryId ? review.entry.entryId : null;
    const awayId = view.away && view.hiddenAway !== view.away.at ? view.away.at : null;
    const [openReview, setOpenReview] = React.useState(null);
    const [openAway, setOpenAway] = React.useState(null);
    const foreground = model.isForeground();
    React.useEffect(() => {
      if (!reviewId || (foreground && !view.away)) setOpenReview(reviewId);
      if (!awayId || foreground) setOpenAway(awayId);
    }, [reviewId, awayId, foreground, view.away]);
    return h(
      React.Fragment,
      null,
      h(Styles),
      h(TabTitle, { state: view.state }),
      view.state.status !== "idle" && h(Pill, { tracker, state: view.state }),
      view.panel && h(Panel, { view, currentPage }),
      !view.panel && view.toast && h(Toast, { toast: view.toast }),
      view.settings && h(Dialog, { title: t("settings"), onClose: model.closeSettings }, h(Account)),
      reviewId && openReview === reviewId && h(Review, { key: reviewId, item: review, trackers: view.trackers }),
      awayId !== null && openAway === awayId && h(Away, { away: view.away, state: view.state }),
    );
  }

  return { TimerRoot, Badge };
}
