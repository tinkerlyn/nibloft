import type { Features } from "../features/context";
import { placesIn } from "../features/places";
import {
  actionSections,
  appPalette,
  canTrashFromPage,
  documentPalette,
  splitPalette,
  surfacePalette,
  type MessageKey,
  type PaletteAction,
} from "../reuse/palette";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export function visiblePageAction(id: string, offline: boolean) {
  return id !== "page.trash" || !offline;
}

type PaletteSupport = {
  duplicate: boolean;
  trash: boolean;
  favorite: boolean;
  trashSupported: boolean;
  tasksSupported: boolean;
  allowDiscovery: boolean;
  sharing: boolean;
  comments: boolean;
  move: boolean;
  editable: boolean;
  creatable: readonly string[];
  theme: boolean;
  language: boolean;
};

export function paletteSupport(support: PaletteSupport) {
  return (action: PaletteAction) => {
    if (action.id === "page:duplicate") return support.duplicate;
    if (action.id === "page:trash") return support.trash;
    if (action.id === "page:favorite") return support.favorite;
    // Listed only where their feature is on.
    if (action.id.startsWith("go:place:")) return true;
    if (action.id === "go:trash") return support.trashSupported;
    if (action.id === "go:tasks") return support.tasksSupported;
    if (action.id === "go:library" || action.id === "go:graph") return support.allowDiscovery;
    if (action.id === "page:share") return support.sharing;
    if (action.id === "page:comments") return support.comments;
    if (action.id === "page:move") return support.move;
    if (action.id === "page:copy-link") return true;
    if (action.id.startsWith("page.new") || action.id.startsWith("page:subpage")) {
      return support.editable && support.creatable.includes(action.type ?? "document");
    }
    if (action.id.startsWith("theme:")) return support.theme;
    if (action.id.startsWith("language:")) return support.language;
    return [
      "gallery",
      "capture",
      "go:home",
      "go:reminders",
      "go:account",
      "tabs:toggle",
      "split:open",
      "split:close",
      "split:focus",
      "split:pin",
      "tab:new",
      "tab:close",
      "history:back",
      "history:forward",
      "newWindow",
      "palette:open",
    ].includes(action.id);
  };
}

type CommandKey = {
  input: string;
  modifiers: ("command" | "shift" | "alternate")[];
  menu: "file" | "go" | "page" | "window";
};

const keys: Record<string, CommandKey> = {
  "palette:open": { input: "k", modifiers: ["command"], menu: "go" },
  "tab:new": { input: "t", modifiers: ["command"], menu: "file" },
  "tab:close": { input: "w", modifiers: ["command"], menu: "file" },
  "page:duplicate": { input: "d", modifiers: ["command"], menu: "page" },
  "page:trash": { input: "\b", modifiers: ["command"], menu: "page" },
  "history:back": { input: "[", modifiers: ["command"], menu: "go" },
  "history:forward": { input: "]", modifiers: ["command"], menu: "go" },
  "split:open": { input: "\\", modifiers: ["command", "shift"], menu: "window" },
  "split:close": { input: "\\", modifiers: ["command", "shift"], menu: "window" },
  "split:focus": { input: "\\", modifiers: ["command", "alternate"], menu: "window" },
};

export type WorkspaceActions = {
  app: Parameters<typeof appPalette>[1];
  page?: Parameters<typeof documentPalette>[1];
  document: Parameters<typeof documentPalette>[2];
  surface: Parameters<typeof surfacePalette>[2];
  split: Pick<Parameters<typeof splitPalette>[1], "shown" | "canOpen">;
  canClose: boolean;
  canBack: boolean;
  canForward: boolean;
  features: Features;
};

const command = (id: string, title: () => string, when?: () => boolean): PaletteAction => ({ id, title, section: "go", when });

export function availableCommands(t: Translate, options: WorkspaceActions, supports: (action: PaletteAction) => boolean) {
  const { app, page, document, surface, split, canClose, canBack, canForward, features } = options;
  const pageActions = page ? (page.pageType && page.pageType !== "document" ? surfacePalette(t, page, surface) : documentPalette(t, page, document)) : [];
  const ofFeatures = app.workspaces.flatMap(({ id, name }) =>
    placesIn(features, id).map(
      (place): PaletteAction => ({
        id: "go:" + place.id,
        section: "go",
        title: () => t("palette.goTo", { place: `${t(place.title)} · ${name}` }),
        keywords: () => t("palette.kwGo"),
      }),
    ),
  );
  const actions = [
    ...appPalette(t, app),
    ...ofFeatures,
    ...pageActions,
    ...(page
      ? [
          {
            ...command(
              "page:trash",
              () => t("page.trash"),
              () => canTrashFromPage(page),
            ),
            section: "page" as const,
          },
        ]
      : []),
    ...splitPalette(t, { ...split, closeKey: "⇧⌘\\", switchKey: "⌥⌘\\" }),
    command("tab:new", () => t("tabs.new")),
    command(
      "tab:close",
      () => t("tabs.close"),
      () => canClose,
    ),
    command(
      "history:back",
      () => t("common.back"),
      () => canBack,
    ),
    command(
      "history:forward",
      () => t("mobileSidebar.forward"),
      () => canForward,
    ),
    command("newWindow", () => t("mobileCommands.newWindow")),
    command("palette:open", () => t("mobileCommands.title")),
  ].filter((action) => (action.when?.() ?? true) && supports(action));
  return actionSections.flatMap((section) => actions.filter((action) => action.section === section));
}

export function nativeCommands(actions: readonly PaletteAction[]) {
  return actions.flatMap(({ id, title, shortcut }) => {
    const key = keys[id];
    if (!key || (id === "split:open" && !shortcut)) return [];
    return [{ id: "command:" + id, title: title(), ...key, destructive: id === "page:trash" }];
  });
}

export function paletteShortcut(action: PaletteAction) {
  if (action.shortcut) return action.shortcut;
  if (action.id === "split:open") return;
  const key = keys[action.id];
  if (!key) return;
  return (
    (key.modifiers.includes("shift") ? "⇧" : "") + (key.modifiers.includes("alternate") ? "⌥" : "") + "⌘" + (key.input === "\b" ? "⌫" : key.input.toUpperCase())
  );
}
