import { createTimer } from "./assets/model.js";
import { pickerComponents } from "./assets/pickers.js";
import { settingsComponents } from "./assets/settings.js";
import { translator } from "./assets/strings.js";
import { ui } from "./assets/ui.js";
import { timerComponents } from "./assets/widget.js";

export function activate(nibloft) {
  const { React } = nibloft;
  const h = React.createElement;
  const t = translator(nibloft.locale);
  let current;
  function account() {
    const user = nibloft.user();
    if (!user) return null;
    if (current?.model.user.id !== user.id) {
      const model = createTimer(nibloft, user);
      const components = ui(React, model);
      const { Pickers } = pickerComponents(React, components, model);
      const { Account, DurationFields } = settingsComponents(React, components, model);
      const timer = timerComponents(React, nibloft, model, components, Pickers, Account, DurationFields);
      current = { model, Account, ...timer };
    }
    return current;
  }
  const render = (name) => {
    const user = account();
    return user ? h(user[name], { key: user.model.user.id }) : null;
  };
  const model = () => account()?.model;
  const idle = () => model()?.current().state.status === "idle";
  nibloft.registerAppWidget(() => render("TimerRoot"));
  nibloft.registerSidebarItem({ label: t("timer"), icon: "⏱️", onClick: () => model()?.panel(undefined, "sidebar"), Badge: () => render("Badge") });
  nibloft.registerCommands([
    { id: "toggle", title: () => t("toggleTimer"), shortcut: "Alt+Shift+T", run: () => model()?.command("toggle") },
    { id: "stop", title: () => t("stopTimer"), when: () => !!model() && !idle(), run: () => model()?.command("stop") },
    { id: "pomodoro", title: () => t("startPomodoro"), when: idle, run: () => model()?.command("start", "pomodoro") },
    { id: "stopwatch", title: () => t("startStopwatch"), when: idle, run: () => model()?.command("start", "stopwatch") },
    { id: "countdown", title: () => t("startCountdown"), when: idle, run: () => model()?.command("start", "countdown") },
    { id: "open", title: () => t("openTimer"), run: () => model()?.panel(true) },
    { id: "settings", title: () => t("settings"), run: () => model()?.openSettings() },
  ]);
  nibloft.registerAccountSection({ label: t("settings"), icon: "⏱️", render: () => render("Account") });
}
