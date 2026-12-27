// "nextcloud" plugin, browser side: a file picker (copies files into pages and "File" columns) and a link block.

const TEXTS = {
  en: {
    title: "Nextcloud",
    files: "Files",
    search: "Search in Nextcloud",
    empty: "This folder is empty.",
    noResult: "No file matches.",
    loading: "Loading…",
    insert: "Insert",
    insertN: "Insert {n} files",
    insertLink: "Insert the link",
    copying: "Copying…",
    cancel: "Cancel",
    close: "Close",
    connectedAs: "Connected as {name}",
    disconnect: "Disconnect",
    notConfigured: "The administrator hasn't set the Nextcloud address yet, in Administration › Plugins.",
    connectIntro: "Connect your Nextcloud account to pick your files. Nibloft only sees what your account can see, and you can disconnect at any time.",
    connect: "Connect to Nextcloud",
    waiting: "Allow Nibloft in the Nextcloud tab that just opened, then come back here.",
    usePassword: "Use an app password instead",
    login: "Nextcloud login",
    appPassword: "App password",
    appPasswordHelp: "Create one in Nextcloud: Settings › Security › Devices & sessions.",
    connectSubmit: "Connect",
    choose: "Choose a file or folder in Nextcloud",
    change: "Change",
    open: "Open in Nextcloud",
    folder: "Folder",
    selectFolder: "Choose this folder",
  },
  fr: {
    title: "Nextcloud",
    files: "Fichiers",
    search: "Rechercher dans Nextcloud",
    empty: "Ce dossier est vide.",
    noResult: "Aucun fichier ne correspond.",
    loading: "Chargement…",
    insert: "Insérer",
    insertN: "Insérer {n} fichiers",
    insertLink: "Insérer le lien",
    copying: "Copie en cours…",
    cancel: "Annuler",
    close: "Fermer",
    connectedAs: "Connecté en tant que {name}",
    disconnect: "Se déconnecter",
    notConfigured: "L'administrateur n'a pas encore indiqué l'adresse de Nextcloud, dans Administration › Plugins.",
    connectIntro:
      "Connectez votre compte Nextcloud pour choisir vos fichiers. Nibloft ne voit que ce que votre compte peut voir, et vous pouvez vous déconnecter à tout moment.",
    connect: "Se connecter à Nextcloud",
    waiting: "Autorisez Nibloft dans l'onglet Nextcloud qui vient de s'ouvrir, puis revenez ici.",
    usePassword: "Utiliser plutôt un mot de passe d'application",
    login: "Identifiant Nextcloud",
    appPassword: "Mot de passe d'application",
    appPasswordHelp: "Créez-en un dans Nextcloud : Paramètres › Sécurité › Appareils et sessions.",
    connectSubmit: "Connecter",
    choose: "Choisir un fichier ou un dossier dans Nextcloud",
    change: "Changer",
    open: "Ouvrir dans Nextcloud",
    folder: "Dossier",
    selectFolder: "Choisir ce dossier",
  },
  de: {
    title: "Nextcloud",
    files: "Dateien",
    search: "In Nextcloud suchen",
    empty: "Dieser Ordner ist leer.",
    noResult: "Keine passende Datei.",
    loading: "Wird geladen…",
    insert: "Einfügen",
    insertN: "{n} Dateien einfügen",
    insertLink: "Link einfügen",
    copying: "Wird kopiert…",
    cancel: "Abbrechen",
    close: "Schließen",
    connectedAs: "Verbunden als {name}",
    disconnect: "Trennen",
    notConfigured: "Der Administrator hat die Adresse von Nextcloud noch nicht unter Administration › Plugins eingetragen.",
    connectIntro:
      "Verbinde dein Nextcloud-Konto, um deine Dateien auszuwählen. Nibloft sieht nur, was dein Konto sehen kann, und du kannst die Verbindung jederzeit trennen.",
    connect: "Mit Nextcloud verbinden",
    waiting: "Erlaube Nibloft den Zugriff in dem Nextcloud-Tab, der sich gerade geöffnet hat, und komm dann hierher zurück.",
    usePassword: "Stattdessen ein App-Passwort verwenden",
    login: "Nextcloud-Anmeldename",
    appPassword: "App-Passwort",
    appPasswordHelp: "Erstelle eines in Nextcloud: Einstellungen › Sicherheit › Geräte & Sitzungen.",
    connectSubmit: "Verbinden",
    choose: "Datei oder Ordner in Nextcloud auswählen",
    change: "Ändern",
    open: "In Nextcloud öffnen",
    folder: "Ordner",
    selectFolder: "Diesen Ordner auswählen",
  },
  es: {
    title: "Nextcloud",
    files: "Archivos",
    search: "Buscar en Nextcloud",
    empty: "Esta carpeta está vacía.",
    noResult: "Ningún archivo coincide.",
    loading: "Cargando…",
    insert: "Insertar",
    insertN: "Insertar {n} archivos",
    insertLink: "Insertar el enlace",
    copying: "Copiando…",
    cancel: "Cancelar",
    close: "Cerrar",
    connectedAs: "Conectado como {name}",
    disconnect: "Desconectar",
    notConfigured: "El administrador aún no ha indicado la dirección de Nextcloud en Administración › Plugins.",
    connectIntro:
      "Conecta tu cuenta de Nextcloud para elegir tus archivos. Nibloft solo ve lo que tu cuenta puede ver, y puedes desconectarla en cualquier momento.",
    connect: "Conectar con Nextcloud",
    waiting: "Autoriza a Nibloft en la pestaña de Nextcloud que acaba de abrirse y vuelve aquí.",
    usePassword: "Usar en su lugar una contraseña de aplicación",
    login: "Usuario de Nextcloud",
    appPassword: "Contraseña de aplicación",
    appPasswordHelp: "Crea una en Nextcloud: Ajustes › Seguridad › Dispositivos y sesiones.",
    connectSubmit: "Conectar",
    choose: "Elegir un archivo o una carpeta en Nextcloud",
    change: "Cambiar",
    open: "Abrir en Nextcloud",
    folder: "Carpeta",
    selectFolder: "Elegir esta carpeta",
  },
  it: {
    title: "Nextcloud",
    files: "File",
    search: "Cerca in Nextcloud",
    empty: "Questa cartella è vuota.",
    noResult: "Nessun file corrisponde.",
    loading: "Caricamento…",
    insert: "Inserisci",
    insertN: "Inserisci {n} file",
    insertLink: "Inserisci il link",
    copying: "Copia in corso…",
    cancel: "Annulla",
    close: "Chiudi",
    connectedAs: "Collegato come {name}",
    disconnect: "Scollega",
    notConfigured: "L'amministratore non ha ancora indicato l'indirizzo di Nextcloud in Amministrazione › Plugin.",
    connectIntro:
      "Collega il tuo account Nextcloud per scegliere i tuoi file. Nibloft vede solo ciò che il tuo account può vedere e puoi scollegarlo in qualsiasi momento.",
    connect: "Collega a Nextcloud",
    waiting: "Autorizza Nibloft nella scheda di Nextcloud che si è appena aperta, poi torna qui.",
    usePassword: "Usa invece una password per app",
    login: "Nome utente Nextcloud",
    appPassword: "Password per app",
    appPasswordHelp: "Creane una in Nextcloud: Impostazioni › Sicurezza › Dispositivi e sessioni.",
    connectSubmit: "Collega",
    choose: "Scegli un file o una cartella in Nextcloud",
    change: "Modifica",
    open: "Apri in Nextcloud",
    folder: "Cartella",
    selectFolder: "Scegli questa cartella",
  },
};

const CELL_COPY_MAX_BYTES = 50 * 1024 * 1024;
const CELL_COPY_FAILED = {
  en: "Could not copy the files from Nextcloud.",
  fr: "Impossible de copier les fichiers depuis Nextcloud.",
  de: "Die Dateien konnten nicht aus Nextcloud kopiert werden.",
  es: "No se pudieron copiar los archivos desde Nextcloud.",
  it: "Impossibile copiare i file da Nextcloud.",
};
const CELL_COPY_TOO_MANY = {
  en: "Pick at most 20 files at a time.",
  fr: "Choisissez au plus 20 fichiers à la fois.",
  de: "Wähle höchstens 20 Dateien auf einmal aus.",
  es: "Selecciona como máximo 20 archivos a la vez.",
  it: "Seleziona al massimo 20 file alla volta.",
};

const CSS = `
.nc-list { max-height: 50vh; overflow-y: auto; border: 1px solid rgba(128,128,128,.25); border-radius: 8px; }
.nc-row { display: flex; align-items: center; gap: 10px; padding: 6px 10px; cursor: pointer; font-size: 14px; }
.nc-row + .nc-row { border-top: 1px solid rgba(128,128,128,.12); }
.nc-row:hover { background: rgba(128,128,128,.10); }
.nc-row.nc-selected { background: rgba(59,130,246,.14); }
.nc-thumb { width: 32px; height: 32px; flex: none; border-radius: 4px; object-fit: cover; display: flex; align-items: center; justify-content: center; font-size: 20px; }
.nc-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nc-sub { font-size: 12px; opacity: .6; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nc-meta { font-size: 12px; opacity: .6; white-space: nowrap; }
.nc-input { width: 100%; box-sizing: border-box; border: 1px solid rgba(128,128,128,.4); border-radius: 6px; padding: 7px 10px; font-size: 14px; background: transparent; color: inherit; outline: none; }
.nc-input:focus { border-color: #3b82f6; }
.nc-crumbs { display: flex; flex-wrap: wrap; gap: 2px; align-items: center; font-size: 13px; margin: 10px 0 8px; }
.nc-crumbs button { background: none; border: 0; padding: 2px 4px; border-radius: 4px; color: inherit; cursor: pointer; }
.nc-crumbs button:hover { background: rgba(128,128,128,.12); }
.nc-link { background: none; border: 0; padding: 0; color: #3b82f6; cursor: pointer; font-size: 13px; }
.nc-link:hover { text-decoration: underline; }
.nc-error { color: #dc2626; font-size: 13px; margin-top: 8px; }
.nc-card { display: flex; align-items: center; gap: 10px; border: 1px solid rgba(128,128,128,.3); border-radius: 8px; padding: 8px 12px; }
.nc-card a { color: inherit; text-decoration: none; font-weight: 500; }
.nc-card a:hover { text-decoration: underline; }
.nc-choose { display: flex; align-items: center; gap: 8px; width: 100%; border: 1px dashed rgba(128,128,128,.45); border-radius: 8px; padding: 10px 12px; background: none; color: inherit; opacity: .75; cursor: pointer; font-size: 14px; text-align: left; }
.nc-choose:hover { opacity: 1; background: rgba(128,128,128,.08); }
`;

function iconOf(entry) {
  if (entry.folder) return "📁";
  const type = entry.mimeType ?? "";
  if (type.startsWith("image/")) return "🖼️";
  if (type.startsWith("video/")) return "🎞️";
  if (type.startsWith("audio/")) return "🎵";
  if (type === "application/pdf") return "📕";
  if (/sheet|excel|csv/.test(type)) return "📊";
  if (/presentation|powerpoint/.test(type)) return "📽️";
  if (/zip|compressed|tar|7z|rar/.test(type)) return "🗜️";
  if (type.startsWith("text/") || /document|word|opendocument\.text/.test(type)) return "📝";
  return "📄";
}

const SIZE_UNITS = {
  en: ["B", "KB", "MB", "GB"],
  fr: ["o", "Ko", "Mo", "Go"],
  de: ["B", "KB", "MB", "GB"],
  es: ["B", "KB", "MB", "GB"],
  it: ["B", "KB", "MB", "GB"],
};

function formatSize(bytes, locale) {
  if (!bytes) return "";
  const units = SIZE_UNITS[locale] ?? SIZE_UNITS.en;
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) ((n /= 1024), i++);
  return `${n.toLocaleString(locale, { maximumFractionDigits: i ? 1 : 0 })} ${units[i]}`;
}

const parentOf = (path) => path.slice(0, path.lastIndexOf("/")) || "/";

export function activate(nibloft) {
  const { React } = nibloft;
  const { useEffect, useRef, useState } = React;
  const h = React.createElement;
  const { Modal, Button, showDialog } = nibloft.ui;
  const T = TEXTS[nibloft.locale] ?? TEXTS.en;
  const fmt = (text, vars) => text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
  const message = (e) => (e instanceof Error ? e.message : String(e));

  if (!document.getElementById("nibloft-nextcloud-css")) {
    const style = document.createElement("style");
    style.id = "nibloft-nextcloud-css";
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  /** Connecting an account: the Nextcloud login page in a new tab, or an app password typed here. */
  function Connect({ onConnected, signal }) {
    const [waiting, setWaiting] = useState(false);
    const [manual, setManual] = useState(false);
    const [login, setLogin] = useState("");
    const [password, setPassword] = useState("");
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const mounted = useRef(false);
    const current = () => mounted.current && !signal?.aborted;
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);

    useEffect(() => {
      if (!waiting) return;
      let stop = false;
      const timer = setInterval(async () => {
        try {
          const res = await nibloft.api("/login/poll", { method: "POST" });
          if (res.connected && !stop && current()) onConnected();
        } catch (e) {
          if (!stop && current()) (setError(message(e)), setWaiting(false));
        }
      }, 2000);
      return () => ((stop = true), clearInterval(timer));
    }, [waiting]);

    async function start() {
      if (!current()) return;
      setError(null);
      // Opened right away, during the click, so that the browser doesn't block it.
      const tab = window.open("about:blank", "_blank");
      try {
        const { url } = await nibloft.api("/login", { method: "POST" });
        if (!current()) return tab?.close();
        if (tab) tab.location.href = url;
        else window.open(url, "_blank");
        setWaiting(true);
      } catch (e) {
        tab?.close();
        if (current()) setError(message(e));
      }
    }

    async function submit(e) {
      e.preventDefault();
      if (!current()) return;
      setBusy(true);
      setError(null);
      try {
        await nibloft.api("/login/password", { method: "POST", body: { login, password } });
        if (current()) onConnected();
      } catch (err) {
        if (current()) setError(message(err));
      } finally {
        if (current()) setBusy(false);
      }
    }

    return h(
      "div",
      { "data-nextcloud-connect": "" },
      h("p", { style: { fontSize: 14, marginBottom: 14, opacity: 0.85 } }, T.connectIntro),
      waiting
        ? h("p", { style: { fontSize: 14, marginBottom: 12 }, "data-nextcloud-waiting": "" }, "⏳ ", T.waiting)
        : h(Button, { type: "button", onClick: start }, "☁️ ", T.connect),
      h("div", { style: { marginTop: 14 } }, h("button", { type: "button", className: "nc-link", onClick: () => setManual(!manual) }, T.usePassword)),
      manual &&
        h(
          "form",
          { onSubmit: submit, style: { marginTop: 10, display: "grid", gap: 8 } },
          h("input", {
            className: "nc-input",
            placeholder: T.login,
            value: login,
            onChange: (e) => setLogin(e.target.value),
            autoComplete: "username",
            name: "nc-login",
          }),
          h("input", {
            className: "nc-input",
            type: "password",
            placeholder: T.appPassword,
            value: password,
            onChange: (e) => setPassword(e.target.value),
            autoComplete: "off",
            name: "nc-password",
          }),
          h("div", { className: "nc-sub" }, T.appPasswordHelp),
          h("div", null, h(Button, { type: "submit", disabled: busy || !login || !password }, T.connectSubmit)),
        ),
      error && h("div", { className: "nc-error" }, error),
    );
  }

  function Row({ entry, selected, showFolder, onOpen, onToggle, selectable }) {
    const [broken, setBroken] = useState(false);
    const thumb =
      entry.preview && entry.fileId && !broken
        ? h("img", {
            className: "nc-thumb",
            src: `/api/plugins/nextcloud/preview?fileId=${encodeURIComponent(entry.fileId)}`,
            loading: "lazy",
            alt: "",
            onError: () => setBroken(true),
          })
        : h("span", { className: "nc-thumb" }, iconOf(entry));
    const meta = [entry.folder ? "" : formatSize(entry.size, nibloft.locale), entry.modified ? new Date(entry.modified).toLocaleDateString(nibloft.locale) : ""]
      .filter(Boolean)
      .join(" · ");
    return h(
      "div",
      {
        className: `nc-row${selected ? " nc-selected" : ""}`,
        "data-nextcloud-entry": entry.path,
        onClick: () => (entry.folder ? onOpen(entry.path) : selectable && onToggle(entry)),
      },
      selectable
        ? h("input", {
            type: "checkbox",
            checked: selected,
            onClick: (e) => e.stopPropagation(),
            onChange: () => onToggle(entry),
            "aria-label": entry.name,
          })
        : h("span", { style: { width: 13 } }),
      thumb,
      h(
        "div",
        { style: { flex: 1, minWidth: 0 } },
        h("div", { className: "nc-name" }, entry.name),
        showFolder && h("div", { className: "nc-sub" }, parentOf(entry.path)),
      ),
      h("span", { className: "nc-meta" }, meta),
    );
  }

  /**
   * "copy" creates page attachments, "cell" returns raw Files and "link" returns a Nextcloud entry.
   */
  function Picker({ mode, pageId, multiple, close, cell }) {
    const [status, setStatus] = useState(null);
    const [path, setPath] = useState("/");
    const [query, setQuery] = useState("");
    const [entries, setEntries] = useState(null);
    /** The open folder itself, to link to it. */
    const [folder, setFolder] = useState(null);
    const [selected, setSelected] = useState([]);
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const seq = useRef(0);
    const copying = useRef(null);
    const mounted = useRef(false);
    const current = () => mounted.current && !cell?.signal.aborted;
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
        copying.current?.abort();
      };
    }, []);

    function cancel() {
      copying.current?.abort();
      close();
    }

    const loadStatus = () =>
      nibloft
        .api("/status")
        .then((result) => {
          if (current()) setStatus(result);
        })
        .catch((e) => {
          if (current()) setError(message(e));
        });
    useEffect(() => void loadStatus(), []);

    useEffect(() => {
      if (!status?.connected) return;
      const n = ++seq.current;
      const q = query.trim();
      setError(null);
      const timer = setTimeout(
        async () => {
          try {
            const res = q ? await nibloft.api(`/search?q=${encodeURIComponent(q)}`) : await nibloft.api(`/files?path=${encodeURIComponent(path)}`);
            if (current() && n === seq.current) (setEntries(res.entries), setFolder(res.folder ?? null));
          } catch (e) {
            if (!current() || n !== seq.current) return;
            setEntries([]);
            setError(message(e));
            // The app password was revoked in Nextcloud: back to the connection.
            if (/nextcloud_not_connected/.test(e?.code ?? "")) loadStatus();
          }
        },
        q ? 300 : 0,
      );
      setEntries(null);
      return () => clearTimeout(timer);
    }, [status?.connected, path, query]);

    const isSelected = (entry) => selected.some((s) => s.path === entry.path);
    const toggle = (entry) =>
      setSelected((list) => (list.some((s) => s.path === entry.path) ? list.filter((s) => s.path !== entry.path) : multiple ? [...list, entry] : [entry]));

    async function confirm(chosen = selected) {
      if (mode === "link") return close(chosen[0]);
      if (cell && (cell.signal.aborted || copying.current)) return;
      setBusy(true);
      setError(null);
      if (cell) {
        const controller = new AbortController();
        copying.current = controller;
        const signal = AbortSignal.any([cell.signal, controller.signal]);
        const { databaseId, rowId, propertyId } = cell;
        try {
          // Keep the existing picker limit; send at most one download at a time.
          if (chosen.length > 20) throw new Error(CELL_COPY_TOO_MANY[nibloft.locale] ?? CELL_COPY_TOO_MANY.en);
          const files = [];
          let maxBytes = CELL_COPY_MAX_BYTES;
          for (const entry of chosen) {
            signal.throwIfAborted();
            const response = await nibloft.fetch("/file-cell-source", {
              method: "POST",
              body: { databaseId, rowId, propertyId, path: entry.path, maxBytes },
              signal,
            });
            if (response.redirected || response.headers.has("x-nibloft-offline") || response.headers.get("content-type") !== "application/octet-stream") {
              await response.body?.cancel().catch(() => {});
              throw new Error(CELL_COPY_FAILED[nibloft.locale] ?? CELL_COPY_FAILED.en);
            }
            const blob = await response.blob();
            signal.throwIfAborted();
            maxBytes -= blob.size;
            files.push(new File([blob], entry.name, { type: entry.mimeType ?? "application/octet-stream" }));
          }
          close(files);
        } catch (error) {
          if (!signal.aborted) {
            setError(message(error));
            setBusy(false);
          }
        } finally {
          copying.current = null;
        }
        return;
      }
      try {
        const { attachments } = await nibloft.api("/import", { method: "POST", body: { pageId, paths: chosen.map((s) => s.path) } });
        close(attachments);
      } catch (e) {
        setError(message(e));
        setBusy(false);
      }
    }

    async function disconnect() {
      await nibloft.api("/login", { method: "DELETE" }).catch(() => null);
      if (!current()) return;
      setSelected([]);
      setEntries(null);
      loadStatus();
    }

    let body;
    if (!status) body = h("p", { style: { fontSize: 14, opacity: 0.6 } }, error ?? T.loading);
    else if (!status.configured) body = h("p", { style: { fontSize: 14 } }, T.notConfigured);
    else if (!status.connected) body = h(Connect, { onConnected: loadStatus, signal: cell?.signal });
    else {
      const parts = path.split("/").filter(Boolean);
      const searching = !!query.trim();
      body = h(
        "div",
        null,
        h("input", { className: "nc-input", type: "search", placeholder: T.search, value: query, onChange: (e) => setQuery(e.target.value), autoFocus: true }),
        !searching &&
          h(
            "div",
            { className: "nc-crumbs" },
            h("button", { type: "button", onClick: () => setPath("/") }, "☁️ ", T.files),
            ...parts.map((part, i) => [
              h("span", { key: `s${i}`, style: { opacity: 0.4 } }, "›"),
              h("button", { key: `b${i}`, type: "button", onClick: () => setPath(`/${parts.slice(0, i + 1).join("/")}`) }, part),
            ]),
          ),
        searching && h("div", { style: { height: 10 } }),
        h(
          "div",
          { className: "nc-list", "data-nextcloud-list": "" },
          entries === null
            ? h("div", { className: "nc-row", style: { opacity: 0.6, cursor: "default" } }, T.loading)
            : entries.length === 0
              ? h("div", { className: "nc-row", style: { opacity: 0.6, cursor: "default" } }, searching ? T.noResult : T.empty)
              : entries.map((entry) =>
                  h(Row, {
                    key: entry.path,
                    entry,
                    selected: isSelected(entry),
                    showFolder: searching,
                    selectable: mode === "link" || !entry.folder,
                    onOpen: (p) => (setQuery(""), setPath(p)),
                    onToggle: toggle,
                  }),
                ),
        ),
        error && h("div", { className: "nc-error" }, error),
      );
    }

    const connected = status?.connected;
    const label = mode === "link" ? T.insertLink : busy ? T.copying : selected.length > 1 ? fmt(T.insertN, { n: selected.length }) : T.insert;
    return h(
      Modal,
      { title: T.title, onClose: cancel, onRequestClose: cell ? () => copying.current?.abort() : undefined, wide: true },
      body,
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: 8, marginTop: 14, flexWrap: "wrap" } },
        h(
          "div",
          { style: { flex: 1, minWidth: 0, fontSize: 12, opacity: 0.75 } },
          connected && [
            fmt(T.connectedAs, { name: status.account }),
            " · ",
            h("button", { key: "d", type: "button", className: "nc-link", disabled: !!cell && busy, onClick: disconnect }, T.disconnect),
          ],
        ),
        connected &&
          mode === "link" &&
          folder &&
          path !== "/" &&
          !query.trim() &&
          selected.length === 0 &&
          h(Button, { type: "button", variant: "ghost", onClick: () => confirm([folder]) }, T.selectFolder),
        h(Button, { type: "button", variant: "ghost", onClick: cancel }, connected ? T.cancel : T.close),
        connected && h(Button, { type: "button", disabled: busy || selected.length === 0, onClick: () => confirm(), "data-nextcloud-insert": "" }, label),
      ),
    );
  }

  const pick = (mode, props = {}) => showDialog((close) => h(Picker, { mode, close, multiple: false, ...props }), props.cell?.signal);

  nibloft.registerFileSource({
    label: "Nextcloud",
    icon: "☁️",
    keywords: "nextcloud cloud drive",
    pick: ({ pageId, multiple }) => pick("copy", { pageId, multiple }),
    pickForCell: (cell) => pick("cell", { cell, multiple: cell.multiple }),
  });

  /** A file or folder that opens in Nextcloud (for people who have access to it there). */
  function LinkBlock({ data, setData, editable }) {
    const choose = async () => {
      const entry = await pick("link");
      if (!entry) return;
      setData({ name: entry.name, path: entry.path, folder: !!entry.folder, size: entry.size ?? 0, mimeType: entry.mimeType ?? null, url: entry.url ?? null });
    };
    if (!data.path) {
      return editable ? h("button", { type: "button", className: "nc-choose", onClick: choose, "data-nextcloud-choose": "" }, "☁️ ", T.choose) : null;
    }
    const sub = [data.folder ? T.folder : formatSize(data.size, nibloft.locale), parentOf(data.path)].filter(Boolean).join(" · ");
    return h(
      "div",
      { className: "nc-card", "data-nextcloud-link": "" },
      h("span", { style: { fontSize: 22 } }, iconOf(data)),
      h(
        "div",
        { style: { flex: 1, minWidth: 0 } },
        data.url ? h("a", { href: data.url, target: "_blank", rel: "noopener noreferrer", title: T.open }, data.name) : h("span", null, data.name),
        h("div", { className: "nc-sub" }, "Nextcloud · ", sub),
      ),
      editable && h(Button, { type: "button", variant: "ghost", className: "nibloft-hover-only", onClick: choose }, T.change),
    );
  }

  nibloft.registerBlock("link", LinkBlock);
}
