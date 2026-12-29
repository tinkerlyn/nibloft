import { createElement, useCallback, useEffect, useEffectEvent, useState, type ComponentType } from "react";
import { useMatch } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { t, type WhatsNew as News } from "@nibloft/shared";
import { api } from "../lib/api";
import { useOnboarding, useTourRequests } from "../lib/onboarding";
import { dialogs } from "../lib/screens";
import { useSession } from "../lib/session";
import { toast } from "./Toasts";

type Dialogs = typeof import("../dialogs");

/**
 * Dialogs whose code isn't part of what the app starts with (dialogs.ts). By the time someone opens one, that code is
 * normally there (`preloadDialogs`, `preloadRest`) and it is drawn at once. If not, nothing is drawn until all of it
 * can be, and Escape gives it up. When its file can't be loaded a message says so, unless nobody asked for the dialog
 * (`quiet`), and the next click asks for it again. The tab is never reloaded for one: the page behind it may be in the
 * middle of an edit.
 */
function useDialogs(onClose: () => void, quiet = false) {
  const [loaded, setLoaded] = useState(dialogs.loaded);
  const failed = useEffectEvent(() => {
    if (quiet) return;
    toast({ text: t("offline.screenFailed"), tone: "error" });
    onClose();
  });
  const cancel = useEffectEvent((event: KeyboardEvent) => {
    if (quiet || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  });
  useEffect(() => {
    if (loaded) return;
    let open = true;
    dialogs.get().then(
      (module) => open && setLoaded(module),
      () => open && failed(),
    );
    // Before the page behind: there, Escape leaves the focus mode of a drawing.
    window.addEventListener("keydown", cancel, true);
    return () => {
      open = false;
      window.removeEventListener("keydown", cancel, true);
    };
  }, [loaded, quiet]);
  return loaded;
}

function late<P extends { onClose: () => void }>(pick: (module: Dialogs) => ComponentType<P>) {
  return function LateDialog({ quiet, ...props }: P & { quiet?: boolean }) {
    const loaded = useDialogs(props.onClose, quiet);
    return loaded ? createElement(pick(loaded), props as unknown as P) : null;
  };
}

export const ArrangePage = late((m) => m.ArrangePage);
export const FileImportDialog = late((m) => m.FileImportDialog);
export const HistoryDialog = late((m) => m.HistoryDialog);
export const LinkItem = late((m) => m.LinkItem);
export const MoveCard = late((m) => m.MoveCard);
export const PrintDialog = late((m) => m.PrintDialog);
export const ShareDialog = late((m) => m.ShareDialog);
export const TemplateGallery = late((m) => m.TemplateGallery);
const TourDialog = late((m) => m.TourDialog);
const WhatsNewDialog = late((m) => m.WhatsNewDialog);

/** Until its code is there, a field nobody sees takes what is typed, and the palette starts with it. */
export function SearchDialog({ onClose }: { onClose: () => void }) {
  const loaded = useDialogs(onClose);
  const [typed, setTyped] = useState("");
  if (loaded) return <loaded.SearchDialog onClose={onClose} initial={{ query: typed }} />;
  return <input autoFocus className="sr-only" aria-label={t("palette.label")} value={typed} onChange={(e) => setTyped(e.target.value)} />;
}

/** Opens the command palette (search and actions) with Ctrl+K (Cmd+K on a Mac). */
export function useSearchShortcut(open: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        open();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
}

/**
 * Loads the dialogs as soon as the person points at a button, reaches one with the keyboard, or holds the key a shortcut
 * starts with: any of them may open one. Once is enough: after a failure, opening one asks again.
 */
export function preloadDialogs() {
  const stop = new AbortController();
  const ahead = (event: Event) => {
    const { key } = event as KeyboardEvent;
    if (key ? key !== "Control" && key !== "Meta" : !(event.target as Element | null)?.closest?.("button")) return;
    stop.abort();
    void dialogs.preload();
  };
  for (const type of ["pointerover", "focusin", "keydown"]) document.addEventListener(type, ahead, { passive: true, signal: stop.signal });
  return () => stop.abort();
}

/** "What's new": shown once after an update, with the release notes of the versions this user hasn't seen. */
export function WhatsNew() {
  const [closed, setClosed] = useState(false);
  const data = useQuery({
    queryKey: ["whats-new"],
    queryFn: () => api<News>("/whats-new"),
    staleTime: Infinity,
    retry: false,
  }).data;
  if (closed || !data?.releases.length) return null;
  const close = () => {
    setClosed(true);
    void api("/whats-new/seen", { method: "POST", body: {} }).catch(() => {});
  };
  return <WhatsNewDialog data={data} onClose={close} quiet />;
}

/**
 * The guided tour: a few cards on what Nibloft can do, shown once to each new account (and the first administrator
 * once the setup assistant is done). Skipped or finished, it doesn't come back by itself; My account and the palette
 * open it again.
 */
export function OnboardingTour() {
  const { user } = useSession();
  const guest = user?.role === "guest";
  const onboarding = useOnboarding(!!user && !guest);
  const onSetup = useMatch("/admin/setup");
  const [requested, setRequested] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  useTourRequests(useCallback(() => (setRequested(true), setDismissed(false)), []));
  const data = onboarding.data;
  // The administrator of a new server sets it up first; the tour follows.
  const automatic = !!data?.tour && !data.setup && !onSetup;
  if (guest || dismissed || !(requested || automatic)) return null;
  return (
    <TourDialog
      demoPageId={data?.demoPageId ?? null}
      quiet={!requested}
      onClose={() => {
        setDismissed(true);
        setRequested(false);
      }}
    />
  );
}
