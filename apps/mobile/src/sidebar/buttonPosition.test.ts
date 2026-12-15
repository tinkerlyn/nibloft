import { expect, it, vi } from "vitest";
import { setSidebarButton, useSidebarButton } from "./buttonPosition";

const settings = vi.hoisted(() => ({
  values: {} as Record<string, unknown>,
  changed: vi.fn(),
  unwatch: vi.fn(),
  unsubscribe: () => {},
}));

vi.mock("react-native", () => ({
  Settings: {
    get: (key: string) => settings.values[key],
    set: (patch: Record<string, unknown>) => Object.assign(settings.values, patch),
    watchKeys: () => 1,
    clearWatch: settings.unwatch,
  },
}));
vi.mock("react", () => ({
  useSyncExternalStore(subscribe: (callback: () => void) => () => void, read: () => string) {
    settings.unsubscribe = subscribe(settings.changed);
    return read();
  },
}));

it("defaults to Edge and updates a mounted shell when the local preference changes", () => {
  expect(useSidebarButton()).toBe("edge");
  setSidebarButton("toolbar");
  expect(settings.changed).toHaveBeenCalledOnce();
  settings.unsubscribe();
  expect(settings.unwatch).toHaveBeenCalledWith(1);
  expect(useSidebarButton()).toBe("toolbar");
  settings.unsubscribe();
  setSidebarButton("edge");
  expect(settings.changed).toHaveBeenCalledOnce();
  expect(useSidebarButton()).toBe("edge");
  settings.unsubscribe();
});
