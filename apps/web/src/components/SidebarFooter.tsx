import { useEffect, useId, useRef, useState } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import { AlertTriangle, ChevronsUpDown, LogOut, RefreshCw, ShieldCheck, Trash2, User } from "lucide-react";
import { t, type PublicUser } from "@nibloft/shared";
import { BrandLogo, useBranding } from "../lib/branding";
import { useSidebarBranding } from "../lib/sidebarBranding";
import { signOut } from "../lib/session-actions";
import { syncErrorText, type SyncLink } from "../pages/SyncPage";
import { Avatar } from "./Avatar";
import { useCloseSidebar } from "./SidebarLayout";
import { useUpdateStatus } from "./UpdateNotice";

const item = "flex min-h-9.5 w-full items-center gap-2.5 rounded-md px-2.5 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 touch:min-h-11";
const link = `${item} aria-[current=page]:bg-neutral-100 aria-[current=page]:font-medium dark:aria-[current=page]:bg-neutral-800`;

/** Shared with the instance branding preview, without the account menu or its actions. */
export function SidebarAccountLabel({ user, brandName, warning }: { user: Pick<PublicUser, "name" | "avatarUrl">; brandName?: string; warning?: boolean }) {
  return (
    <>
      <span className="relative shrink-0">
        <Avatar name={user.name} url={user.avatarUrl} size={28} />
        {warning && <span className="absolute right-0 bottom-0 size-2 rounded-full bg-amber-500 ring-2 ring-neutral-50 dark:ring-neutral-950" />}
      </span>
      <span className="min-w-0">
        <span className="block truncate leading-4">{user.name}</span>
        {brandName && (
          <span className="mt-0.5 flex items-center gap-1 text-xs leading-3.5 text-neutral-600 dark:text-neutral-400" data-sidebar-brand>
            <BrandLogo className="size-3.5 shrink-0 rounded-[3px] dark:ring-1 dark:ring-white/15" />
            <span className="truncate">{brandName}</span>
          </span>
        )}
      </span>
      <ChevronsUpDown size={15} className="ml-auto shrink-0 text-neutral-500" />
    </>
  );
}

export function SidebarFooter({ user, showTrash, syncLinks }: { user: PublicUser; showTrash: boolean; syncLinks?: SyncLink[] }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const closeSidebar = useCloseSidebar();
  const navigate = useNavigate();
  const branding = useBranding();
  const showBrand = useSidebarBranding(user.id);
  const credit = branding.customName || branding.logoUrl ? t("branding.poweredBy") : null;
  const admin = user.role === "admin";
  const update = useUpdateStatus(admin).data;
  const updateWarning = admin && update?.available && !update.dismissed && update.latest ? t("update.available", { version: update.latest.version }) : null;
  const syncError = syncLinks?.find((link) => link.lastError)?.lastError;
  const syncWarning = syncError && syncErrorText(syncError);
  const warning = syncWarning || updateWarning;

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      const target = event.target as Node;
      if (!trigger.current?.contains(target) && !panel.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  function followLink() {
    setOpen(false);
    closeSidebar();
  }

  async function logout() {
    if (await signOut()) navigate("/login", { replace: true });
  }

  return (
    <div
      className="relative flex shrink-0 items-center gap-1 border-t border-neutral-200 p-2 dark:border-neutral-800"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          // Leave the mobile drawer open when dismissing just the account options.
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={[user.name, t("account.title"), warning, showBrand && branding.name].filter(Boolean).join(" · ")}
        title={[warning, user.name, showBrand && branding.name].filter(Boolean).join(" · ")}
        onClick={(event) => {
          // Safari doesn't focus buttons on click. Keep Escape and Tab within reach.
          event.currentTarget.focus({ preventScroll: true });
          setOpen(!open);
        }}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-sm font-medium hover:bg-neutral-200/50 aria-expanded:bg-neutral-200/70 dark:hover:bg-neutral-800/60 dark:aria-expanded:bg-neutral-800"
      >
        <SidebarAccountLabel user={user} brandName={showBrand ? branding.name : undefined} warning={!!warning} />
      </button>
      <div
        ref={panel}
        id={panelId}
        hidden={!open}
        className="nt-pop-up absolute inset-x-2 bottom-[calc(100%+4px)] z-30 max-h-[calc(100dvh-6rem-env(safe-area-inset-bottom))] overflow-y-auto rounded-xl border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
      >
        {credit && (
          <div className="px-2.5 py-1.5 text-xs text-neutral-600 dark:text-neutral-400" data-powered-by>
            {showBrand && <span className="block font-medium wrap-anywhere">{branding.name}</span>}
            {credit}
          </div>
        )}
        <NavLink to="/account" onClick={followLink} className={link}>
          <User size={17} /> {t("account.title")}
        </NavLink>
        {syncLinks && (
          <NavLink to="/sync" onClick={followLink} className={link}>
            <RefreshCw size={17} /> {t("sync.title")}
            {syncWarning && (
              <span className="ml-auto text-amber-500" title={syncWarning} data-sync-warning>
                <AlertTriangle size={14} aria-label={syncWarning} />
              </span>
            )}
          </NavLink>
        )}
        {admin && (
          <NavLink to="/admin" onClick={followLink} className={link}>
            <ShieldCheck size={17} /> {t("admin.title")}
            {updateWarning && (
              <span className="ml-auto text-amber-500" title={updateWarning} data-update-warning>
                <AlertTriangle size={14} aria-label={updateWarning} />
              </span>
            )}
          </NavLink>
        )}
        <hr className="mx-1 my-1 border-neutral-200 dark:border-neutral-700" />
        <button type="button" onClick={logout} className={item}>
          <LogOut size={17} /> {t("auth.logout")}
        </button>
      </div>
      {showTrash && (
        <NavLink
          to="/trash"
          onClick={followLink}
          title={t("trash.title")}
          aria-label={t("trash.title")}
          className="flex size-11 shrink-0 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-200/50 hover:text-neutral-900 aria-[current=page]:bg-neutral-200/70 aria-[current=page]:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800/60 dark:hover:text-neutral-100 dark:aria-[current=page]:bg-neutral-800 dark:aria-[current=page]:text-neutral-100"
        >
          <Trash2 size={18} />
        </NavLink>
      )}
    </div>
  );
}
