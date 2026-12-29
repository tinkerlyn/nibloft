import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { createPortal, flushSync } from "react-dom";
import { Sparkles } from "lucide-react";
import { t, type PageDetail } from "@nibloft/shared";
import { useOnline } from "../lib/api";
import { policyRequest } from "../lib/client-policy";
import { mayUseDraft } from "../lib/draft-access";
import { surfaceLiveEvent, type SurfaceLiveEvent } from "../lib/live";
import { checkAuthorization, hasPageAccessLoss, subscribeAuthorizationFence } from "../lib/offline-authorization";
import { getSessionUser, useSession } from "../lib/session";
import { sessionChanging, sessionStamp, stableSession, subscribeToSessionChange } from "../lib/session-change";
import { inferenceClient, InferenceError } from "./client";
import { createInferenceController } from "./controller";
import { code } from "../lib/screens";
import { lazyPart } from "../components/LazyPart";

const InferenceDialog = lazyPart(code(() => import("./InferenceDialog")), (m) => m.InferenceDialog, { closes: (props) => props.controller.close });
let absentForSession: string | undefined;

function sessionFetch(account: string, current: () => boolean): typeof fetch {
  return async (url, init) => {
    const signal = init?.signal;
    if (!signal) throw new InferenceError(401, "unauthorized");
    let reply: Promise<Response> | undefined;
    await stableSession(async () => {
      checkAuthorization();
      if (!current() || signal.aborted) throw new InferenceError(401, "unauthorized");
      if (!navigator.onLine) throw new InferenceError(0, "offline");
      if (url === "/api/ai/v1/quotes" || url === "/api/ai/v1/requests") {
        const reportPolicy = policyRequest();
        const session = await fetch("/api/auth/me?offline-access=1", { credentials: "same-origin", cache: "no-store", redirect: "error", signal });
        if (session.status === 401) {
          if (!signal.aborted) reportPolicy("unauthorized", 401);
          throw new InferenceError(401, "unauthorized");
        }
        if (!session.ok || session.headers.has("x-nibloft-offline")) throw new InferenceError(0, "unavailable");
        const identity = (await session.json()) as { user?: { id?: string; role?: string } };
        if (identity.user?.id !== account || identity.user.role === "guest" || !current() || signal.aborted) {
          throw new InferenceError(401, "unauthorized");
        }
        if (!navigator.onLine) throw new InferenceError(0, "offline");
      }
      // Initiate fetch while holding the session lock. Release it before waiting on the provider.
      reply = fetch(url, init);
      void reply.catch(() => {});
    }, signal);
    return reply!;
  };
}

function documentRange(root: HTMLElement, range: Range) {
  const marker = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest(".nibloft-content")?.closest("[data-inference-selection]");
  const start = marker(range.startContainer);
  if (!start || !root.contains(start) || start !== marker(range.endContainer)) return false;
  return !Array.from(start.querySelectorAll(".nibloft-content [data-synced-inner], .nibloft-content [contenteditable=false]")).some((node) =>
    range.intersectsNode(node),
  );
}

/** What was selected, as it reads on the page: a range alone joins its paragraphs without a line between them. */
export function captureSelection(selected: Selection) {
  const range = selected.getRangeAt(0).cloneRange();
  const written = range.toString();
  const text = selected.toString();
  return {
    range,
    // Words changed since are taken as they are now.
    text: () => (range.toString() === written && text ? text : range.toString()),
  };
}

export function usePageInference(page: PageDetail, menu: HTMLElement | null, closeMenu: () => void, menuRoles = false) {
  const { user, signingOut } = useSession();
  const account = signingOut || user?.role === "guest" ? undefined : user?.id;
  const stamp = sessionStamp();
  const session = JSON.stringify([account, stamp]);
  const { id, workspaceId, role } = page;
  const resource = useMemo(() => ({ id, workspaceId }), [id, workspaceId]);
  const online = useOnline();
  const selection = useRef<({ root: HTMLElement } & ReturnType<typeof captureSelection>) | undefined>(undefined);
  const controller = useMemo(() => {
    const current = () => !!account && sessionStamp() === stamp && !sessionChanging() && getSessionUser()?.id === account && !hasPageAccessLoss(resource.id);
    return createInferenceController({
      client: inferenceClient(resource.id, sessionFetch(account ?? "", current), policyRequest),
      current,
      onAbsent: () => {
        absentForSession = session;
      },
    });
  }, [account, resource, stamp, session]);
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const active = !!menu || state.open || state.dialog?.step === "pending";
  const previousRole = useRef(role);

  useLayoutEffect(() => {
    if (previousRole.current !== role) {
      selection.current = undefined;
      controller.accessChanged();
      previousRole.current = role;
    }
  }, [controller, role]);

  useLayoutEffect(
    () => () => {
      selection.current = undefined;
      controller.reset();
    },
    [controller],
  );

  useLayoutEffect(() => {
    if (!active || !account || absentForSession === session) return;
    const reset = () => {
      selection.current = undefined;
      controller.reset();
    };
    const accessChanged = () => {
      selection.current = undefined;
      controller.accessChanged();
    };
    const live = (event: Event) => {
      const detail = (event as CustomEvent<SurfaceLiveEvent>).detail;
      if (detail?.type === "access" || (detail?.type === "page" && detail.pageId === id)) accessChanged();
    };
    const stopSession = subscribeToSessionChange(reset);
    const stopFence = subscribeAuthorizationFence(accessChanged, id);
    const pageHide = () => flushSync(reset);
    window.addEventListener(surfaceLiveEvent, live);
    window.addEventListener("pagehide", pageHide);
    return () => {
      stopSession();
      stopFence();
      window.removeEventListener(surfaceLiveEvent, live);
      window.removeEventListener("pagehide", pageHide);
    };
  }, [account, active, controller, id, session]);

  useEffect(() => {
    controller.setOnline(online);
    if (!menu) selection.current = undefined;
    if (menu && account && online && absentForSession !== session) void controller.discover();
  }, [account, controller, menu, online, session]);

  const pending = state.dialog?.step === "pending";
  return {
    rememberSelection(root: HTMLElement | null) {
      selection.current = undefined;
      if (!root || !account || !online || page.locked || absentForSession === session) return;
      const selected = window.getSelection();
      if (!selected || selected.rangeCount !== 1 || selected.isCollapsed) return;
      if (documentRange(root, selected.getRangeAt(0))) selection.current = { root, ...captureSelection(selected) };
    },
    item:
      account && ((online && state.models.length > 0) || pending) ? (
        <button
          type="button"
          role={menuRoles ? "menuitem" : undefined}
          className="flex min-h-10 w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 focus-visible:outline-2 dark:hover:bg-neutral-800"
          onClick={() => {
            const picked = selection.current;
            selection.current = undefined;
            const input =
              !pending && online && !page.locked && mayUseDraft(id, false) && picked && documentRange(picked.root, picked.range) ? picked.text() : "";
            menu?.focus();
            closeMenu();
            controller.open(input);
          }}
        >
          <Sparkles size={15} className="shrink-0 text-neutral-500" aria-hidden="true" />
          {t("inference.title")}
        </button>
      ) : null,
    dialog:
      account && state.open
        ? createPortal(<InferenceDialog state={state} controller={controller} />, document.body)
        : null,
  };
}
