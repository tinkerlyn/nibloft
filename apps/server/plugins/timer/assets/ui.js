const CSS = `
.nib-timer {
  --nt-bg:#fff; --nt-text:#171717; --nt-muted:#525252; --nt-line:#e5e5e5;
  --nt-soft:#fafafa; --nt-hover:#f5f5f5; --nt-accent:#171717; --nt-on-accent:#fff;
  --nt-error:#b8323c; --nt-shadow:0 12px 40px #18192525,0 2px 6px #18192512;
  color-scheme:light; color:var(--nt-text); font-size:14px; line-height:1.4;
}
.dark .nib-timer {
  --nt-bg:#171717; --nt-text:#f5f5f5; --nt-muted:#a3a3a3; --nt-line:#262626;
  --nt-soft:#0a0a0a; --nt-hover:#262626; --nt-accent:#fff; --nt-on-accent:#171717;
  --nt-error:#ffa0a6; --nt-shadow:0 12px 40px #0007,0 2px 6px #0005;
  color-scheme:dark;
}
.nib-timer *, .nib-timer *::before, .nib-timer *::after { box-sizing:border-box; }
.nib-timer button, .nib-timer input, .nib-timer select, .nib-timer textarea { font:inherit; }
.nib-timer button, .nib-timer a.timer-button { cursor:pointer; }
.nib-timer button:focus-visible, .nib-timer a:focus-visible, .nib-timer input:focus-visible,
.nib-timer select:focus-visible, .nib-timer textarea:focus-visible { outline:2px solid var(--nt-accent); outline-offset:2px; }
.nib-timer button:disabled { opacity:.5; cursor:default; }
.nib-timer :is(input:not([type=checkbox]), select, textarea) {
  min-height:34px; min-width:0; max-width:100%; padding:6px 9px; border:1px solid var(--nt-line); border-radius:7px;
  background:var(--nt-bg); color:var(--nt-text);
}
.nib-timer .timer-button {
  display:inline-flex; align-items:center; justify-content:center; gap:5px; background:var(--nt-bg);
  min-height:34px; padding:5px 10px; border:1px solid var(--nt-line); border-radius:8px;
  color:var(--nt-text); text-decoration:none; white-space:nowrap; font-weight:500;
}
.nib-timer .timer-button:not(:disabled):hover { background:var(--nt-hover); }
.nib-timer .timer-quiet { border-color:transparent; background:transparent; }
.nib-timer .timer-primary, .nib-timer .timer-primary:not(:disabled):hover { background:var(--nt-accent); color:var(--nt-on-accent); border-color:var(--nt-accent); }
.nib-timer .timer-icon { width:34px; padding:0; font-size:16px; }
.nib-timer .timer-row { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.nib-timer .timer-stack { display:grid; gap:10px; }
.nib-timer .timer-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr)); gap:10px; }
.nib-timer .timer-field { display:grid; gap:4px; min-width:0; }
.nib-timer .timer-caption { color:var(--nt-muted); font-size:12px; }
.nib-timer .timer-error { color:var(--nt-error); font-size:13px; overflow-wrap:anywhere; }
.nib-timer .timer-separator { border-top:1px solid var(--nt-line); padding-top:10px; }
.nib-timer .timer-heading { font-size:14px; font-weight:650; margin:0; }
.nib-timer .timer-title { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.nib-timer .timer-title > :first-child { min-width:0; overflow-wrap:anywhere; }
.nib-timer .timer-actions { display:flex; flex-wrap:wrap; gap:6px; justify-content:flex-end; }
.nib-timer .timer-fill { min-width:0; flex:1; }
.nib-timer .timer-link { color:var(--nt-accent); text-decoration:underline; }
.nib-timer.timer-dialog {
  position:fixed; margin:auto; padding:14px; border:1px solid var(--nt-line); border-radius:14px;
  background:var(--nt-bg); box-shadow:var(--nt-shadow); width:min(440px,calc(100vw - 24px));
  max-height:calc(100dvh - 24px); overflow:auto; overscroll-behavior:contain;
}
.nib-timer.timer-dialog::backdrop { background:#15162155; }
.nib-timer.timer-panel {
  inset:var(--timer-panel-y,12px) auto auto var(--timer-panel-x,12px);
  width:min(372px,calc(100vw - 24px)); margin:0; z-index:70;
}
.nib-timer .timer-segments {
  display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:3px; border-radius:9px; padding:3px; background:var(--nt-soft);
}
.nib-timer .timer-segments .timer-button { min-width:0; padding:4px; min-height:32px; white-space:normal; font-size:12px; }
.nib-timer .timer-segments .timer-button[aria-pressed=true] { border-color:var(--nt-line); background:var(--nt-bg); }
.nib-timer .timer-clock { font-size:clamp(38px, 8vw, 52px); font-weight:650; font-variant-numeric:tabular-nums; letter-spacing:-.04em; line-height:1; text-align:center; }
.nib-timer .timer-center { justify-content:center; text-align:center; }
.nib-timer .timer-dot { width:7px; height:7px; border-radius:50%; background:var(--nt-line); }
.nib-timer .timer-dot[data-active=true] { background:var(--nt-accent); }
.nib-timer .timer-presets { width:auto; justify-self:center; color:var(--nt-muted); }
.nib-timer .timer-pick-list { max-height:148px; overflow:auto; display:grid; gap:2px; }
.nib-timer .timer-pick-list .timer-button { justify-content:flex-start; text-align:left; white-space:normal; }
.nib-timer .timer-pick-list .timer-button[aria-pressed=true] { background:var(--nt-soft); }
.nib-timer .timer-picker { min-width:0; }
.nib-timer .timer-picker summary { cursor:pointer; color:var(--nt-text); overflow-wrap:anywhere; padding:5px 0; }
.nib-timer .timer-pick-pop { padding:7px; border:1px solid var(--nt-line); border-radius:8px; display:grid; gap:6px; }
.nib-timer.timer-pill {
  position:fixed; z-index:39; bottom:calc(68px + env(safe-area-inset-bottom,0px)); left:max(12px,env(safe-area-inset-left));
  display:flex; align-items:center; gap:2px; max-width:calc(100vw - 12px); padding:3px; border-radius:999px;
  border:1px solid var(--nt-line); box-shadow:var(--nt-shadow); background:var(--nt-bg);
}
.nib-timer.timer-pill .timer-button { border-radius:999px; }
.nib-timer .timer-grip { cursor:grab; touch-action:none; user-select:none; padding:0 5px; width:24px; }
.nib-timer .timer-grip:active { cursor:grabbing; }
.nib-timer .timer-pill-time { font-variant-numeric:tabular-nums; }
.nib-timer .timer-pill-text { max-width:min(23vw,120px); overflow:hidden; text-overflow:ellipsis; font-size:12px; color:var(--nt-muted); }
.nib-timer.timer-toast {
  position:fixed; z-index:65; left:50%; transform:translateX(-50%); bottom:calc(124px + env(safe-area-inset-bottom,0px));
  width:max-content; max-width:min(440px,calc(100vw - 24px));
  background:var(--nt-bg); border:1px solid var(--nt-line); border-radius:10px; box-shadow:var(--nt-shadow);
  padding:7px 8px 7px 12px;
}
.nib-timer .timer-pickers-loading { min-height:var(--timer-loading-height,32px); }
.nib-timer .timer-tracker { padding:9px; border:1px solid var(--nt-line); border-radius:8px; }
.nib-timer.timer-account { max-width:680px; }
@media (max-width:767px) {
  .nib-timer.timer-panel {
    inset:auto 0 0; width:100%; max-width:none; max-height:min(86dvh,100%); padding-bottom:max(16px,env(safe-area-inset-bottom));
    border-radius:16px 16px 0 0;
  }
  .nib-timer.timer-toast-in-panel { position:static; transform:none; width:auto; max-width:none; box-shadow:none; }
  .nib-timer .timer-button { min-height:40px; }
  .nib-timer .timer-icon { width:40px; }
  .nib-timer input, .nib-timer select, .nib-timer textarea { font-size:16px; }
}
@media print {
  .nib-timer.timer-pill, .nib-timer.timer-dialog, .nib-timer.timer-toast { display:none !important; }
}
`;

export function ui(React, model) {
  const h = React.createElement;
  const { t } = model;
  const Button = ({ children, tone = "", className = "", ...props }) =>
    h("button", { type: "button", className: `timer-button timer-${tone} ${className}`, ...props }, children);
  const paths = {
    pause: "M9 5H6v14h3zM18 5h-3v14h3z",
    resume: "M8 5v14l11-7z",
    stop: "M6 6h12v12H6z",
    skip: "M5 5v14l11-7zM19 5v14",
    close: "m6 6 12 12M18 6 6 18",
    grip: "M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01",
  };
  const Glyph = ({ name }) =>
    h(
      "svg",
      {
        width: 15,
        height: 15,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true,
      },
      h("path", { d: paths[name] }),
    );
  const Icon = ({ label, glyph, ...props }) =>
    h(
      Button,
      { tone: "quiet", className: "timer-icon", "aria-label": label, title: label, ...props },
      paths[glyph] ? h(Glyph, { name: glyph }) : h("span", { "aria-hidden": true }, glyph),
    );
  const Field = ({ label, children }) => h("label", { className: "timer-field" }, h("span", { className: "timer-caption" }, label), children);
  const ErrorLine = ({ error }) => (error ? h("p", { className: "timer-error", role: "alert" }, error) : null);

  function Dialog({ title, children, onClose, panel = false, anchor, ...props }) {
    const ref = React.useRef(null);
    const close = React.useRef(onClose);
    close.current = onClose;
    const label = React.useId();
    React.useLayoutEffect(() => {
      const dialog = ref.current;
      const before = document.activeElement;
      const mobile = matchMedia("(max-width: 767px)");
      const isModal = () => !panel || mobile.matches;
      const place = () => {
        if (!panel || mobile.matches) return;
        const sidebarItem = document.querySelector("[data-plugin-sidebar-item=timer]");
        const sidebar = sidebarItem?.closest("aside");
        const pill = anchor === "pill" && document.querySelector("[data-timer-pill]");
        const source = (pill || sidebarItem)?.getBoundingClientRect();
        const content = document.querySelector("main")?.getBoundingClientRect();
        const { width, height } = dialog.getBoundingClientRect();
        const visibleSource = source && source.right > 0;
        const left = visibleSource ? (pill ? source.left : (sidebar?.getBoundingClientRect().right ?? source.right) + 10) : (content?.left ?? 0) + 12;
        const top = visibleSource ? (pill ? source.top - height - 8 : source.top) : innerHeight - height - 12;
        dialog.style.setProperty("--timer-panel-x", `${Math.max(12, Math.min(left, innerWidth - width - 12))}px`);
        dialog.style.setProperty("--timer-panel-y", `${Math.max(12, Math.min(top, innerHeight - height - 12))}px`);
      };
      const show = () => {
        if (dialog.open) dialog.close();
        if (isModal()) dialog.showModal();
        else dialog.show();
        place();
        (dialog.querySelector("[data-timer-autofocus]") ?? dialog.querySelector("[data-timer-close]"))?.focus({ preventScroll: true });
      };
      const escape = (event) => {
        if (event.key !== "Escape" || event.defaultPrevented || isModal() || document.querySelector("dialog:modal")) return;
        const target = document.activeElement;
        if (!dialog.contains(target) && !target?.closest("[data-timer-pill]")) return;
        event.preventDefault();
        close.current();
      };
      show();
      const resize = panel ? new ResizeObserver(place) : null;
      if (resize) {
        resize.observe(dialog);
        for (const selector of ["main", "[data-plugin-sidebar-item=timer]"]) {
          const element = document.querySelector(selector);
          if (element) resize.observe(element);
        }
      }
      window.addEventListener("resize", place);
      mobile.addEventListener("change", show);
      if (panel) document.addEventListener("keydown", escape);
      return () => {
        resize?.disconnect();
        window.removeEventListener("resize", place);
        mobile.removeEventListener("change", show);
        if (panel) document.removeEventListener("keydown", escape);
        dialog.close();
        if (before?.isConnected && !document.querySelector("dialog:modal")) before.focus({ preventScroll: true });
      };
    }, [panel, anchor]);
    const backdrop = React.useRef(false);
    const outside = (event) => {
      if (event.target !== event.currentTarget) return false;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
    };
    return h(
      "dialog",
      {
        ...props,
        ref,
        className: `nib-timer timer-dialog ${panel ? "timer-panel" : ""}`,
        "aria-labelledby": label,
        onPointerDown: (event) => {
          backdrop.current = outside(event);
        },
        onClick: (event) => {
          if (backdrop.current && outside(event)) onClose();
          backdrop.current = false;
        },
        onCancel: (event) => {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        },
      },
      h(
        "div",
        { className: "timer-stack" },
        h(
          "div",
          { className: "timer-title" },
          h("h2", { id: label, className: "timer-heading" }, title),
          h(Icon, { label: t("close"), glyph: "close", "data-timer-close": "", onClick: onClose }),
        ),
        children,
      ),
    );
  }

  function ConfirmDiscard({ onDiscard, onClose }) {
    return h(
      Dialog,
      { title: t("discardConfirm"), onClose },
      h(
        "div",
        { className: "timer-actions" },
        h(Button, { "data-timer-autofocus": "", onClick: onClose }, t("cancel")),
        h(Button, { onClick: onDiscard }, t("discard")),
      ),
    );
  }

  function useResource(path, delay = 0, version = 0) {
    const [result, setResult] = React.useState({ data: null, error: null });
    React.useEffect(() => {
      let alive = true;
      if (!path) {
        setResult({ data: null, error: null });
        return;
      }
      setResult((old) => (old.path === path ? { ...old, error: null } : { path, data: null, error: null }));
      const timer = setTimeout(() => {
        model.call(path).then(
          (data) => {
            if (alive) setResult({ path, data, error: null });
          },
          (error) => {
            if (alive) setResult({ path, data: null, error: error.message || t(error.status === 0 ? "offline" : "saveError") });
          },
        );
      }, delay);
      return () => {
        alive = false;
        clearTimeout(timer);
      };
    }, [path, delay, version]);
    return result.path === path ? result : { data: null, error: null };
  }

  return { h, Button, Glyph, Icon, Field, ErrorLine, Dialog, ConfirmDiscard, useResource, Styles: () => h("style", null, CSS) };
}
