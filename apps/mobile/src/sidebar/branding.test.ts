import { expect, it, vi } from "vitest";
import { useSidebarBranding } from "../account/preferences/sidebarBranding";
import { sidebarIconPath } from "./useSidebarIcons";
import { sidebarLogoUrl, useSidebarLogo } from "./useSidebarLogo";

const state = vi.hoisted(() => ({
  hidden: new Set<string>(),
  notify: vi.fn(),
  request: vi.fn(),
  cache: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  cleanup: () => {},
}));
vi.mock("../../modules/shell", () => ({
  showsSidebarBrand: (key: string) => !state.hidden.has(key),
  setShowsSidebarBrand: (key: string, show: boolean) => (show ? state.hidden.delete(key) : state.hidden.add(key)),
}));
vi.mock("../auth/logo", () => ({ nibloftLogo: 1 }));
vi.mock("react-native", () => ({ Image: { resolveAssetSource: () => ({ uri: "file:///instance-logo.png" }) } }));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: { requestBinary: state.request, cancelRequest: state.cancel } }));
vi.mock("react", () => ({
  useState: () => [undefined, state.cache],
  useEffect: (run: () => (() => void) | undefined) => {
    state.cleanup = run() ?? (() => {});
  },
  useSyncExternalStore: (subscribe: (notify: () => void) => void, read: () => boolean) => {
    subscribe(state.notify);
    return read();
  },
}));

it("updates subscribers immediately and reads the selected account's preference", () => {
  const [visible, setVisible] = useSidebarBranding("first");
  expect(visible).toBe(true);
  setVisible(false);
  expect(state.notify).toHaveBeenCalledOnce();
  expect(useSidebarBranding("second")[0]).toBe(true);
  expect(useSidebarBranding("first")[0]).toBe(false);
  setVisible(true);
  expect(useSidebarBranding("first")[0]).toBe(true);
});

it("uses the bundled mark offline, fetching only the public logo path under the active issuer", async () => {
  const issuer = "https://example.test/notes";
  const path = "/api/branding/logo?v=abcd";
  for (const invalid of ["https://other.example/logo", "//other.example/", "/api/branding/logo?v=../other", "file:///private", "data:image/png;base64,test"]) {
    expect(sidebarLogoUrl(issuer, invalid)).toBeUndefined();
  }
  expect(useSidebarLogo(issuer, path, false)).toBe("file:///instance-logo.png");
  expect(useSidebarLogo(issuer, null, true)).toBe("file:///instance-logo.png");
  expect(state.request).not.toHaveBeenCalled();
  state.request.mockResolvedValue({ status: 200, headers: { "content-type": "image/png" }, base64: "abcd" });
  useSidebarLogo(issuer, path, true);
  await Promise.resolve();
  expect(state.request).toHaveBeenCalledWith(expect.any(String), issuer + path + "&format=png", {}, 8000);
  expect(state.cache).toHaveBeenCalledWith({ url: issuer + path, uri: "data:image/png;base64,abcd" });
});

it("discards a late image after a switch or account change", async () => {
  state.cache.mockClear();
  state.request.mockResolvedValue({ status: 200, headers: { "content-type": "image/png" }, base64: "abcd" });
  useSidebarLogo("https://old.example", "/api/branding/logo?v=abcd", true);
  state.cleanup();
  await Promise.resolve();
  expect(state.cancel).toHaveBeenCalledWith(state.request.mock.lastCall?.[0]);
  expect(state.cache).not.toHaveBeenCalled();
});


it("fetches only same-instance custom icon asset paths", () => {
  const id = "e9c65e61-a15b-48ce-9f4f-622f812d9f63";
  expect(sidebarIconPath("icon:" + id)).toBe(`/api/icons/${id}/image`);
  expect(sidebarIconPath("custom:" + id)).toBe(`/api/icons/${id}/image`);
  for (const value of ["👩🏽‍💻", "custom:../icons", "custom:https://example.com/image", "custom:" + id + "?x=1"]) {
    expect(sidebarIconPath(value)).toBeUndefined();
  }
});
