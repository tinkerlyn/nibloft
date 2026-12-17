// The server picker shown before a Nibloft server is opened. Plain JavaScript, no build step. It talks to the main
// process through `window.nibloftLauncher` (src/preload.ts), which also gives it its texts in the system's language.

(() => {
  const L = window.nibloftLauncher;
  let TEXT = {};
  let lang = "en";
  const t = (key, vars = {}) => (TEXT[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");

  const $ = (id) => document.getElementById(id);
  const form = $("add-form");
  const urlInput = $("url");
  const nameInput = $("name");
  const connectBtn = $("connect");
  const cancelBtn = $("cancel");
  const message = $("message");

  /** The address the person accepted to use without HTTPS, so that the second click goes through. */
  let insecureAccepted = null;
  /** The profile being edited, if any. */
  let editing = null;

  function translate() {
    document.documentElement.lang = lang;
    for (const el of document.querySelectorAll("[data-t]")) el.textContent = t(el.dataset.t);
    for (const el of document.querySelectorAll("[data-t-placeholder]")) el.placeholder = t(el.dataset.tPlaceholder);
  }

  function say(text, kind = "") {
    message.textContent = text;
    message.className = kind;
    message.hidden = !text;
  }

  function errorText(code) {
    return TEXT[`err_${code}`] ? t(`err_${code}`) : t("err_unknown");
  }

  function busy(on, label) {
    connectBtn.disabled = on;
    urlInput.disabled = on;
    nameInput.disabled = on;
    if (label) say(label);
  }

  function resetForm() {
    editing = null;
    insecureAccepted = null;
    form.reset();
    $("add-title").textContent = t("addServer");
    connectBtn.textContent = t("connect");
    cancelBtn.hidden = true;
    say("");
  }

  function formatDate(ms) {
    return new Date(ms).toLocaleDateString(lang, { day: "numeric", month: "short", year: "numeric" });
  }

  function showNotice(notice) {
    $("notice").hidden = !notice;
    if (!notice) return;
    $("notice-text").textContent = `${t("openFailed", { name: notice.name })} ${errorText(notice.code)}`;
    $("retry").onclick = () => {
      $("notice").hidden = true;
      openServer(notice.profileId);
    };
  }

  function render(profiles) {
    const list = $("servers");
    list.replaceChildren();
    $("servers-section").hidden = profiles.length === 0;
    for (const p of profiles) {
      const li = document.createElement("li");

      const open = document.createElement("button");
      open.className = "open";
      open.type = "button";
      const name = document.createElement("strong");
      name.textContent = p.name;
      const meta = document.createElement("span");
      const details = [p.url.replace(/^https:\/\//, "")];
      if (p.version) details.push(t("serverVersion", { v: p.version }));
      details.push(p.lastUsedAt ? formatDate(p.lastUsedAt) : t("neverOpened"));
      meta.textContent = details.join(" · ");
      open.append(name, meta);
      open.addEventListener("click", () => openServer(p.id));

      const edit = document.createElement("button");
      edit.className = "icon";
      edit.type = "button";
      edit.textContent = t("edit");
      edit.setAttribute("aria-label", t("editNamed", { name: p.name }));
      edit.addEventListener("click", () => {
        editing = p;
        insecureAccepted = null;
        urlInput.value = p.url;
        nameInput.value = p.name;
        $("add-title").textContent = t("editServer");
        connectBtn.textContent = t("save");
        cancelBtn.hidden = false;
        say("");
        urlInput.focus();
      });

      const remove = document.createElement("button");
      remove.className = "icon";
      remove.type = "button";
      remove.textContent = t("remove");
      remove.setAttribute("aria-label", t("removeNamed", { name: p.name }));
      let armed = null;
      // The first click arms the button and says, in the message area (a live region, so screen readers read it out),
      // that removing also deletes what the app stored for the server. The second click within a few seconds removes.
      remove.addEventListener("click", async () => {
        const warning = t("removeWarning", { name: p.name });
        if (!armed) {
          remove.textContent = t("confirmRemove");
          remove.setAttribute("aria-label", t("confirmRemove"));
          say(warning, "warn");
          armed = setTimeout(() => {
            armed = null;
            remove.textContent = t("remove");
            remove.setAttribute("aria-label", t("removeNamed", { name: p.name }));
            if (message.textContent === warning) say("");
          }, 6000);
          return;
        }
        clearTimeout(armed);
        if (message.textContent === warning) say("");
        await L.remove(p.id);
        if (editing?.id === p.id) resetForm();
        await refresh();
      });

      li.append(open, edit, remove);
      list.append(li);
    }
  }

  async function refresh() {
    const state = await L.state();
    render(state.profiles);
    return state;
  }

  async function openServer(id) {
    busy(true, t("opening"));
    const result = await L.open(id);
    if (!result.ok) {
      busy(false);
      say(errorText(result.code), "error");
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    busy(true, t("checking"));
    const checked = await L.check(urlInput.value);
    if (!checked.ok) {
      busy(false);
      say(errorText(checked.code), "error");
      return;
    }
    if (checked.insecure && insecureAccepted !== checked.url) {
      insecureAccepted = checked.url;
      busy(false);
      say(t("insecure"), "warn");
      connectBtn.textContent = t("connectAnyway");
      return;
    }
    const saved = editing ? await L.update(editing.id, checked.url, nameInput.value) : await L.add(checked.url, nameInput.value);
    if (!saved.ok) {
      busy(false);
      say(errorText(saved.code), "error");
      return;
    }
    if (editing) {
      resetForm();
      busy(false);
      await refresh();
      return;
    }
    await openServer(saved.profile.id);
  });

  urlInput.addEventListener("input", () => {
    insecureAccepted = null;
    connectBtn.textContent = editing ? t("save") : t("connect");
    if (message.className !== "") say("");
  });

  cancelBtn.addEventListener("click", resetForm);

  async function start() {
    const state = await L.state();
    TEXT = state.strings;
    lang = state.lang;
    translate();
    $("version").textContent = t("version", { v: state.version });
    render(state.profiles);
    showNotice(state.notice);
    $("app").hidden = false;
    if (state.profiles.length === 0) urlInput.focus();
  }

  start().catch((e) => {
    document.body.textContent = String(e);
  });
})();
