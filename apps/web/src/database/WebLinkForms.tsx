import { useState, type FormEvent, type InputHTMLAttributes } from "react";
import { normalizeHref, t, WEB_LINK_TITLE_MAX, WEB_LINK_URL_MAX, type WebLink } from "@nibloft/shared";
import { Button } from "../components/ui";
import { Popover } from "./Popover";
import { webLinkName } from "./WebLinks";

/** One field and a button. It stays open when what was typed is refused, and says why. */
function OneField({
  label,
  button,
  hint,
  onSend,
  onClose,
  initial = "",
  ...input
}: {
  label: string;
  initial?: string;
  button: string;
  hint?: string;
  /** What it throws is said. */
  onSend: (text: string) => Promise<unknown>;
  onClose: () => void;
} & Pick<InputHTMLAttributes<HTMLInputElement>, "placeholder" | "maxLength" | "inputMode" | "required">) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onSend(text.trim());
      onClose();
    } catch (refusal) {
      setError((refusal as Error).message);
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(event) => void send(event)} className="space-y-2 px-1 pb-1">
      <input
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        autoComplete="off"
        aria-label={label}
        aria-invalid={!!error}
        {...input}
        className="w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      {hint && <p className="text-xs text-neutral-500">{hint}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={busy}>
          {button}
        </Button>
      </div>
    </form>
  );
}

/** The address of a new web link: "example.com" is enough. Its title comes by itself a moment later. */
export function WebLinkForm({ onAdd, onClose }: { onAdd: (url: string) => Promise<unknown>; onClose: () => void }) {
  const add = async (text: string) => {
    const url = normalizeHref(text);
    if (!url || !/^https?:/i.test(url)) throw new Error(t("link.invalid"));
    await onAdd(url);
  };
  return (
    <OneField
      label={t("link.urlPlaceholder")}
      placeholder={t("link.urlPlaceholder")}
      inputMode="url"
      maxLength={WEB_LINK_URL_MAX}
      required
      button={t("common.add")}
      onSend={add}
      onClose={onClose}
    />
  );
}

/** The same in a panel of its own, opened from the menu of a page. */
export function AddWebLink({ anchor, ...form }: { anchor: HTMLElement; onAdd: (url: string) => Promise<unknown>; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={form.onClose} width={380} align="end">
      <div role="dialog" aria-label={t("links.webAdd")} data-add-web-link>
        <div className="px-1 pb-1 font-medium">{t("links.webAdd")}</div>
        <WebLinkForm {...form} />
      </div>
    </Popover>
  );
}

interface NameProps {
  link: WebLink;
  anchor: HTMLElement;
  onRename: (title: string) => Promise<unknown>;
  onClose: () => void;
}

/** Another title for a web link. */
export function WebLinkName({ link, anchor, onRename, onClose }: NameProps) {
  const label = t("pageFiles.newName", { name: webLinkName(link) });
  return (
    <Popover anchor={anchor} onClose={onClose} width={380} align="end">
      <div role="dialog" aria-label={label} data-web-link-name>
        <OneField
          label={label}
          initial={link.title ?? ""}
          maxLength={WEB_LINK_TITLE_MAX}
          hint={t("links.webOwnTitle")}
          button={t("common.rename")}
          onSend={onRename}
          onClose={onClose}
        />
      </div>
    </Popover>
  );
}
