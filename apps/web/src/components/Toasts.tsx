import { useEffect, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { X } from "lucide-react";
import { t } from "@nibloft/shared";

/**
 * Short messages at the bottom of the window ("Quoted in Notes", "Couldn't save the highlight"), gone after a few
 * seconds. `toast()` from anywhere; <Toasts /> is drawn once by the app shell.
 */
export interface ToastInput {
  text: string;
  tone?: "info" | "error";
  /** A link of the app shown after the text ("Open"). */
  link?: { label: string; to: string; onClick?: (e: React.MouseEvent) => void };
  /** Something to do about it, as a button after the text. */
  action?: { label: string; run: () => void };
  /** Stays until `dismissToast`, for something that is going on. */
  lasts?: boolean;
}
interface Toast extends ToastInput {
  id: number;
}

let toasts: Toast[] = [];
let counter = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function toast(input: ToastInput) {
  const item = { ...input, id: ++counter };
  // Three at most: the oldest goes.
  toasts = [...toasts.slice(-2), item];
  emit();
  return item.id;
}

/** Says that something failed, without stopping the person: for errors with no place of their own on the screen. */
export const toastError = (error: unknown) => void toast({ text: error instanceof Error ? error.message : String(error), tone: "error" });

export function dismissToast(id: number) {
  toasts = toasts.filter((x) => x.id !== id);
  emit();
}

const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
const shown = () => toasts;

export function Toasts() {
  const list = useSyncExternalStore(subscribe, shown, shown);
  if (!list.length) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4 print:hidden" role="status" aria-live="polite">
      {list.map((item) => (
        <ToastItem key={item.id} item={item} />
      ))}
    </div>
  );
}

function ToastItem({ item }: { item: Toast }) {
  useEffect(() => {
    if (item.lasts) return;
    // A long text stays longer.
    const time = Math.max(item.action ? 10_000 : item.tone === "error" ? 7000 : 4500, item.text.length * 70);
    const timer = window.setTimeout(() => dismissToast(item.id), time);
    return () => window.clearTimeout(timer);
  }, [item.id, item.tone, item.text, item.lasts, item.action]);
  return (
    <div
      className={`nt-pop-up pointer-events-auto flex max-w-md items-center gap-3 rounded-lg border px-3 py-2 text-sm shadow-lg ${
        item.tone === "error"
          ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
          : "border-neutral-200 bg-white text-neutral-800 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
      }`}
      role={item.tone === "error" ? "alert" : undefined}
      data-toast
    >
      <span className="min-w-0 flex-1 whitespace-pre-line wrap-anywhere">{item.text}</span>
      {item.link && (
        <Link
          to={item.link.to}
          onClick={(e) => {
            item.link?.onClick?.(e);
            dismissToast(item.id);
          }}
          className="shrink-0 font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          {item.link.label}
        </Link>
      )}
      {item.action && (
        <button
          type="button"
          onClick={() => {
            dismissToast(item.id);
            item.action!.run();
          }}
          className="shrink-0 font-medium text-blue-600 hover:underline touch:min-h-11 dark:text-blue-400"
        >
          {item.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => dismissToast(item.id)}
        className="-mr-1 shrink-0 rounded p-0.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
        aria-label={t("common.close")}
      >
        <X size={14} />
      </button>
    </div>
  );
}
