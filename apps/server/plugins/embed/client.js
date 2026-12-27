// "embed" plugin, browser side: the "/embed" block shows a video, a map… or a preview of a link.

const TEXTS = {
  en: {
    placeholder: "Paste a link: YouTube, Vimeo, Spotify, Google Maps, Figma or any page",
    label: "Link to embed",
    embed: "Embed",
    open: "Open",
    change: "Change link",
    invalid: "Invalid address.",
  },
  fr: {
    placeholder: "Collez un lien : YouTube, Vimeo, Spotify, Google Maps, Figma ou n'importe quelle page",
    label: "Lien à intégrer",
    embed: "Intégrer",
    open: "Ouvrir",
    change: "Changer le lien",
    invalid: "Adresse invalide.",
  },
  de: {
    placeholder: "Link einfügen: YouTube, Vimeo, Spotify, Google Maps, Figma oder eine beliebige Seite",
    label: "Link zum Einbetten",
    embed: "Einbetten",
    open: "Öffnen",
    change: "Link ändern",
    invalid: "Ungültige Adresse.",
  },
  es: {
    placeholder: "Pega un enlace: YouTube, Vimeo, Spotify, Google Maps, Figma o cualquier página",
    label: "Enlace para insertar",
    embed: "Insertar",
    open: "Abrir",
    change: "Cambiar el enlace",
    invalid: "Dirección no válida.",
  },
  it: {
    placeholder: "Incolla un link: YouTube, Vimeo, Spotify, Google Maps, Figma o qualsiasi pagina",
    label: "Link da incorporare",
    embed: "Incorpora",
    open: "Apri",
    change: "Cambia link",
    invalid: "Indirizzo non valido.",
  },
};

/** What every embed may do; providers add permissions from the closed list of docs/PLUGINS.md. */
const ALLOW = ["autoplay", "clipboard-write", "encrypted-media", "fullscreen", "picture-in-picture"];

function webUrl(raw) {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function normalizeUrl(raw) {
  const text = raw.trim();
  // Google Maps "Share > Embed a map" gives an <iframe> snippet: keep its address.
  const fromIframe = text.match(/<iframe[^>]*\ssrc="([^"]+)"/i);
  const candidate = fromIframe ? fromIframe[1].replace(/&amp;/g, "&") : /^[\w-]+(\.[\w-]+)+/.test(text) ? `https://${text}` : text;
  return webUrl(candidate)?.href ?? null;
}

const box = {
  border: "1px solid rgba(128,128,128,.3)",
  borderRadius: "8px",
  overflow: "hidden",
};

export function activate(nibloft) {
  const text = TEXTS[nibloft.locale] ?? TEXTS.en;
  const { React } = nibloft;
  const h = React.createElement;

  function UrlForm({ onSubmit, initial }) {
    const [value, setValue] = React.useState(initial ?? "");
    const [error, setError] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const submit = async (e) => {
      e.preventDefault();
      const url = normalizeUrl(value);
      if (!url) return setError(text.invalid);
      setBusy(true);
      try {
        await onSubmit(url);
      } finally {
        setBusy(false);
      }
    };
    return h(
      "form",
      {
        onSubmit: submit,
        style: { ...box, padding: "10px", display: "flex", flexDirection: "column", gap: "6px", background: "rgba(128,128,128,.06)" },
      },
      h(
        "div",
        { style: { display: "flex", gap: "6px" } },
        h("input", {
          autoFocus: true,
          value,
          onChange: (e) => (setValue(e.target.value), setError(null)),
          placeholder: text.placeholder,
          "aria-label": text.label,
          style: {
            flex: 1,
            minWidth: 0,
            padding: "6px 8px",
            borderRadius: "6px",
            border: "1px solid rgba(128,128,128,.35)",
            background: "transparent",
            color: "inherit",
            font: "inherit",
            fontSize: "14px",
          },
        }),
        h(
          "button",
          {
            type: "submit",
            disabled: busy,
            style: {
              padding: "6px 12px",
              borderRadius: "6px",
              border: "none",
              background: "#2563eb",
              color: "white",
              font: "inherit",
              fontSize: "14px",
              cursor: "pointer",
            },
          },
          busy ? "…" : text.embed,
        ),
      ),
      error && h("div", { style: { color: "#dc2626", fontSize: "13px" } }, error),
    );
  }

  function Toolbar({ data, setData }) {
    const btn = {
      padding: "2px 8px",
      borderRadius: "4px",
      border: "1px solid rgba(128,128,128,.35)",
      background: "rgba(255,255,255,.9)",
      color: "#333",
      fontSize: "12px",
      cursor: "pointer",
    };
    return h(
      "div",
      { className: "nibloft-hover-only", style: { position: "absolute", top: "6px", right: "6px", display: "flex", gap: "4px" } },
      h("a", { href: data.url, target: "_blank", rel: "noopener noreferrer", style: { ...btn, textDecoration: "none" } }, text.open),
      h("button", { type: "button", style: btn, onClick: () => setData({ editing: true, url: data.url }) }, text.change),
    );
  }

  function LinkCard({ data }) {
    return h(
      "a",
      {
        href: data.url,
        target: "_blank",
        rel: "noopener noreferrer",
        style: { ...box, display: "flex", textDecoration: "none", color: "inherit", minHeight: "96px" },
      },
      h(
        "div",
        { style: { flex: 1, minWidth: 0, padding: "12px 14px", display: "flex", flexDirection: "column", gap: "4px" } },
        h(
          "div",
          { style: { fontWeight: 600, fontSize: "14px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
          data.title || data.url,
        ),
        data.description &&
          h(
            "div",
            {
              style: { fontSize: "13px", opacity: 0.7, overflow: "hidden", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" },
            },
            data.description,
          ),
        h(
          "div",
          { style: { fontSize: "12px", opacity: 0.55, marginTop: "auto", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
          data.site ? `${data.site} · ${data.url}` : data.url,
        ),
      ),
      data.image &&
        h("img", {
          src: data.image,
          alt: "",
          referrerPolicy: "no-referrer",
          style: { width: "30%", maxWidth: "220px", objectFit: "cover", flexShrink: 0 },
          onError: (e) => (e.currentTarget.style.display = "none"),
        }),
    );
  }

  function Embed({ data, setData, editable, findEmbed }) {
    const url = webUrl(data.url)?.href;
    if (!url || data.editing) {
      if (!editable) return null;
      return h(UrlForm, {
        initial: data.url,
        onSubmit: async (url) => {
          const provider = findEmbed?.(url);
          if (provider) return setData({ url, kind: "frame", provider: provider.name });
          // The preview is stored in the page, so shared and public readers see it without another request.
          let meta = {};
          try {
            meta = await nibloft.api(`/preview?url=${encodeURIComponent(url)}`);
          } catch {
            meta = {};
          }
          setData({
            url,
            kind: "link",
            title: meta.title ?? url,
            description: meta.description ?? "",
            image: meta.image ?? null,
            site: meta.site ?? null,
          });
        },
      });
    }
    // Page editors control saved block data. Rebuild the frame from a supported link every time it is rendered.
    // A tab opened before an update may not pass findEmbed yet: it shows the link until it reloads.
    const provider = data.kind === "frame" ? findEmbed?.(url) : null;
    const content =
      provider
        ? h("iframe", {
            src: provider.src,
            title: provider.name,
            loading: "lazy",
            allow: [...ALLOW, ...(provider.permissions ?? [])].join("; "),
            allowFullScreen: true,
            referrerPolicy: "strict-origin-when-cross-origin",
            sandbox: "allow-scripts allow-same-origin allow-popups allow-presentation allow-forms",
            style: { display: "block", width: "100%", border: "none", ...(provider.height ? { height: `${provider.height}px` } : { aspectRatio: provider.ratio ?? "16/9" }) },
          })
        : h(LinkCard, { data: { ...data, url } });
    return h("div", { style: { position: "relative", ...(provider ? box : {}) } }, content, editable && h(Toolbar, { data: { ...data, url }, setData }));
  }

  nibloft.registerBlock("embed", Embed);
}
