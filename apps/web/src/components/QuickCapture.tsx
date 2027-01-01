import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { t, type CaptureInput, type PageSummary } from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import { openNewItem } from "../lib/newItem";
import { useRefreshPages } from "../lib/queries";
import { localNow } from "../buttons/ButtonAction";
import { Button, CancelButton, ErrorText, Modal } from "./ui";
import { CaptureDestination, CaptureDestinationPicker, useCaptureTarget, useSaveCaptureTarget } from "./CaptureSettings";

export const isMac = () => /Mac|iPhone|iPad/.test(navigator.platform);
export const captureShortcutLabel = () => (isMac() ? "⌘⌥N" : "Ctrl Alt N");

/** Opens quick capture with Ctrl+Alt+N (Cmd+Option+N on a Mac). */
export function useCaptureShortcut(open: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.code === "KeyN") {
        e.preventDefault();
        open();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
}

function useCapture() {
  const qc = useQueryClient();
  const refresh = useRefreshPages();
  return async (input: Partial<CaptureInput> & { destinationId?: string }) => {
    // The local time: a database the notes go to may preset "today" in a column.
    const { page } = await api<{ page: PageSummary }>("/capture", { method: "POST", body: { ...input, now: localNow() } });
    await Promise.all([
      refresh(),
      qc.invalidateQueries({ queryKey: ["page", page.parentId] }),
      qc.invalidateQueries({ queryKey: ["database", page.parentId] }),
    ]);
    return page;
  };
}

export function QuickCaptureDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal title={t("capture.capture")} onClose={onClose}>
      <CaptureForm onClose={onClose} fields />
    </Modal>
  );
}

function CaptureForm({
  onClose,
  initial,
  onCaptured,
  fields,
}: {
  onClose(): void;
  initial?: CaptureInput;
  onCaptured?(page: PageSummary): void;
  /** Where the "New item" window can be opened: offers it for a destination that is a database. */
  fields?: boolean;
}) {
  const capture = useCapture();
  const info = useCaptureTarget();
  const save = useSaveCaptureTarget();
  const [unreachable, setUnreachable] = useState(false);
  const [text, setText] = useState(initial?.text ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<PageSummary | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const destination = unreachable ? null : info.data?.page;
  const valid = !!(text.trim() || initial?.title?.trim() || initial?.url?.trim());

  async function submit() {
    if (!valid || !destination || saving || save.isPending) return;
    setSaving(true);
    setError(null);
    try {
      const page = await capture({ ...initial, text, destinationId: destination.id });
      if (onCaptured) {
        onCaptured(page);
        return;
      }
      setAdded(page);
      setText("");
      box.current?.focus();
    } catch (e) {
      if (e instanceof ApiError && ["capture_destination_required", "capture_destination_unavailable"].includes(e.code)) {
        setUnreachable(true);
      } else {
        setError(t("capture.failed", { error: e instanceof Error ? e.message : String(e) }));
      }
    } finally {
      setSaving(false);
    }
  }

  const autoCapture = useEffectEvent(() => void submit());
  const prompted = useRef(false);
  useEffect(() => {
    if (!initial || !info.data || prompted.current) return;
    prompted.current = true;
    if (destination) autoCapture();
  }, [initial, info.data, destination]);

  return (
    <form
      data-quick-capture
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {info.isPending && <p className="mb-2 text-sm text-neutral-500">{t("common.loading")}</p>}
      {info.data && !destination && (
        <div className="mb-3 space-y-2">
          {(unreachable || info.data.target) && (
            <p role="status" className="text-sm text-amber-700 dark:text-amber-400">
              {t("capture.unreachable")}
            </p>
          )}
          <CaptureDestinationPicker
            pageId={null}
            disabled={save.isPending}
            onChange={(id) => {
              if (id)
                save.mutate(
                  { pageId: id },
                  {
                    onSuccess: () => {
                      setUnreachable(false);
                      setError(null);
                      box.current?.focus();
                    },
                  },
                );
            }}
          />
        </div>
      )}
      <ErrorText error={save.error ?? info.error} />
      {initial?.title && <p className="mb-2 truncate text-sm font-medium">{initial.title}</p>}
      {initial?.url && <p className="mb-2 truncate text-sm text-neutral-500">{initial.url}</p>}
      <textarea
        ref={box}
        autoFocus={!!destination}
        rows={4}
        value={text}
        aria-label={t("capture.capture")}
        placeholder={t("capture.placeholder")}
        className="w-full resize-none rounded-md border border-neutral-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
      />
      <p className="mt-1 text-xs text-neutral-500">
        {destination && <CaptureDestination page={destination} />}
        {t("capture.hint")}
      </p>
      {fields && destination?.kind === "database" && (
        <button
          type="button"
          className="mt-1 text-xs text-neutral-500 underline hover:text-neutral-800 dark:hover:text-neutral-200"
          onClick={() => {
            // What was typed goes along: the first line is the title, as it would be here.
            const [title = "", ...rest] = text.trim().split("\n");
            openNewItem({ databaseId: destination.id, title: title.slice(0, 500), text: rest.join("\n").trim() });
            onClose();
          }}
        >
          {t("newItem.allFields")}
        </button>
      )}
      {error && <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-4 flex items-center justify-between gap-2">
        <span className="min-w-0 text-sm text-neutral-500" aria-live="polite">
          {added && (
            <span key={added.id} className="nt-pop flex items-center gap-1.5" data-capture-added>
              <Check size={14} className="shrink-0 text-green-600" />
              <span className="truncate">{t("capture.added")}</span>
              <Link to={`/page/${added.id}`} onClick={onClose} className="shrink-0 underline">
                {t("capture.open")}
              </Link>
            </span>
          )}
        </span>
        <span className="flex shrink-0 gap-2">
          <CancelButton onClose={onClose} label={t("common.close")} />
          <Button type="submit" disabled={saving || save.isPending || !valid || !destination}>
            {t("capture.add")}
          </Button>
        </span>
      </div>
    </form>
  );
}

/** Keeps shared text, title and URL available while the person chooses a destination. */
export function CapturePage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const initial = { title: params.get("title") ?? undefined, text: params.get("text") ?? "", url: params.get("url") ?? undefined };
  if (!initial.url && /^https?:\/\/\S+$/.test(initial.text.trim())) Object.assign(initial, { url: initial.text.trim(), text: "" });
  return (
    <div className="mx-auto max-w-xl px-5 py-12">
      <h1 className="mb-4 text-xl font-semibold">{t("capture.capture")}</h1>
      <CaptureForm initial={initial} onClose={() => navigate("/", { replace: true })} onCaptured={(page) => navigate(`/page/${page.parentId ?? page.id}`, { replace: true })} />
    </div>
  );
}
