import { useMatch, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  AppWindow,
  Bell,
  Database,
  FilePlus,
  Globe,
  Home,
  SquarePen,
  SquarePlus,
  LayoutTemplate,
  Library,
  ListChecks,
  Monitor,
  Moon,
  Plus,
  Settings,
  Sparkles,
  Wand2,
  Sun,
  Trash2,
  User,
  Waypoints,
} from "lucide-react";
import { appPalette, currentLocale, t, type Locale, type PageDetail } from "@nibloft/shared";
import { writableSpace } from "../lib/gallery";
import { useTypedCreation } from "./TypedCreation";
import { PageTypeIcon } from "../page-types/PageTypeIcon";
import { api, createPage } from "../lib/api";
import { useRegisterActions } from "../lib/actions";
import { setLocale } from "../lib/i18n";
import { moduleOn } from "../lib/modules";
import { keys, useRefreshPages, useWorkspaces } from "../lib/queries";
import { featurePlaces } from "../lib/screens";
import { useSession } from "../lib/session";
import { setTheme, type ThemeChoice } from "../lib/theme";
import { getTabs, setTabsEnabled } from "../lib/tabs";
import { captureShortcutLabel } from "./QuickCapture";
import { newItemShortcutLabel, openNewItem } from "../lib/newItem";
import { startTour } from "../lib/onboarding";

/**
 * The palette's actions of the whole app: create in a space, quick capture, go to a part of the app, theme and
 * language.
 */
export function useAppActions({ capture, newSpace, gallery }: { capture: () => void; newSpace: () => void; gallery: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const refresh = useRefreshPages();
  const { user } = useSession();
  const workspaces = useWorkspaces().data ?? [];
  const typed = useTypedCreation();
  const openPage = useMatch("/page/:id")?.params.id;

  useRegisterActions(() => {
    const here = openPage ? qc.getQueryData<PageDetail>(keys.page(openPage))?.workspaceId : undefined;
    const icons = {
      capture: SquarePen,
      gallery: LayoutTemplate,
      "space.new": Plus,
      "go:home": Home,
      "go:reminders": Bell,
      "go:tasks": ListChecks,
      "go:library": Library,
      "go:graph": Waypoints,
      "go:trash": Trash2,
      "go:account": User,
      "go:admin": Settings,
      tour: Sparkles,
      "setup-assistant": Wand2,
      "theme:light": Sun,
      "theme:dark": Moon,
      "theme:system": Monitor,
      "tabs:toggle": AppWindow,
    };
    const run = {
      capture,
      gallery,
      "space.new": newSpace,
      tour: startTour,
      "setup-assistant": () => navigate("/admin/setup"),
      "tabs:toggle": () => setTabsEnabled(!getTabs().enabled),
    };
    const ofFeatures = workspaces.flatMap(({ id, name, features }) =>
      featurePlaces
        .filter((place) => features?.includes(place.feature))
        .map(({ path, title, icon: Icon }) => ({
          id: `go:${path}:${id}`,
          section: "go" as const,
          title: () => t("palette.goTo", { place: `${title()} · ${name}` }),
          keywords: () => t("palette.kwGo"),
          icon: <Icon size={16} />,
          run: () => navigate(`/workspace/${id}/${path}`),
        })),
    );
    const ofApp = appPalette(t, {
      here,
      types: typed.types,
      workspaces,
      role: user?.role,
      gallery: workspaces.some(writableSpace),
      wide: () => !!window.matchMedia?.("(min-width: 768px)").matches,
      tabs: () => getTabs().enabled,
      locale: currentLocale,
    }).map((action) => {
      const { id, type, workspace, path } = action;
      const database = id.startsWith("database.new");
      const Icon = workspace ? (database ? Database : FilePlus) : (icons[id as keyof typeof icons] ?? Globe);
      return {
        ...action,
        when: () => (!path || moduleOn(path)) && (action.when?.() ?? true),
        icon: type ? <PageTypeIcon type={type} className="size-4" /> : <Icon size={16} />,
        shortcut: id === "capture" ? captureShortcutLabel() : undefined,
        run: async () => {
          if (workspace) {
            if (type) return typed.choose(type, { workspaceId: workspace }, (id) => navigate(`/page/${id}`));
            const input = { workspaceId: workspace, parentId: null, title: "" };
            const id = database
              ? (await api<{ database: { id: string } }>("/databases", { method: "POST", body: input })).database.id
              : (await createPage(input)).page.id;
            await refresh();
            navigate(`/page/${id}`);
          } else if (path) navigate(path);
          else if (id.startsWith("language:")) await changeLanguage(id.slice(9) as Locale);
          else if (id.startsWith("theme:")) setTheme(id.slice(6) as ThemeChoice);
          else await run[id as keyof typeof run]();
        },
      };
    });
    // Here and not in `appPalette`, which the iPad lists too: it has no such window yet.
    const item = {
      id: "item.new",
      section: "create" as const,
      title: () => t("newItem.title"),
      keywords: () => t("newItem.keywords"),
      icon: <SquarePlus size={16} />,
      shortcut: newItemShortcutLabel(),
      run: () => openNewItem(),
    };
    return [item, ...ofApp, ...ofFeatures];
  });
  return typed.dialog;
}

/** As in the account page: saved for the account, then everything is drawn again in the new language. */
async function changeLanguage(locale: Locale) {
  await api("/auth/me", { method: "PATCH", body: { locale } });
  await setLocale(locale);
  window.location.reload();
}
