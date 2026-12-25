import { beforeEach, expect, it, vi } from "vitest";
import { SignInLogo, signInLogoUrl } from "./SignInLogo";

const native = vi.hoisted(() => ({
  request: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  setUri: vi.fn(),
  runEffect: vi.fn(),
  uri: undefined as string | undefined,
}));
vi.mock("./logo", () => ({ nibloftLogo: 1 }));
vi.mock("react-native", () => ({ Image: "Image" }));
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: { requestBinary: native.request, cancelRequest: native.cancel } }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: () => [native.uri, native.setUri],
  useEffect: (run: () => (() => void) | undefined) => native.runEffect(run),
}));

const issuer = "https://company.example/notes";
const path = "/api/branding/logo?v=abcd";
const url = issuer + path + "&format=png";
const raster = { status: 200, headers: { "content-type": "image/png" }, base64: "aW1hZ2U=" };

beforeEach(() => {
  vi.clearAllMocks();
  native.uri = undefined;
});

it("accepts only the versioned public logo at the selected instance prefix", () => {
  expect(signInLogoUrl(issuer, path)).toBe(url);
  for (const invalid of [
    null,
    "//external.test/logo",
    "https://external.test/logo",
    path + "\n",
    path + "&next=foo",
    path + "#hash",
    "/api/branding/logo?v=..",
  ]) {
    expect(signInLogoUrl(issuer, invalid)).toBeUndefined();
  }
  expect(signInLogoUrl("https://user:password@company.example", path)).toBeUndefined();
});

function mountLogo(currentUrl?: string) {
  const image = SignInLogo({ url: currentUrl, style: {} });
  const cleanup = native.runEffect.mock.lastCall?.[0]();
  return { image, cleanup };
}

it("uses the bundled mark without making a request when branding is absent", () => {
  expect(mountLogo().image.props.source).toBe(1);
  expect(native.request).not.toHaveBeenCalled();
});

it("requests the logo without credentials and gives the native image inline raster data", async () => {
  native.request.mockResolvedValue(raster);
  expect(mountLogo(url).image.props.source).toBe(1);
  await Promise.resolve();
  expect(native.request).toHaveBeenCalledExactlyOnceWith(expect.any(String), url, {}, 8_000);
  native.uri = native.setUri.mock.lastCall?.[0];
  const image = SignInLogo({ url, style: {} });
  expect(image.props.source).toEqual({ uri: "data:image/png;base64," + raster.base64 });
  image.props.onError();
  expect(native.setUri).toHaveBeenLastCalledWith(undefined);
});

it.each([
  { ...raster, status: 302, headers: { location: "https://external.test/logo" } },
  { ...raster, status: 302, headers: { location: issuer + path } },
  { ...raster, status: 404 },
  { ...raster, headers: { "content-type": "text/html" } },
  { ...raster, headers: { "content-type": "image/svg+xml" } },
  { ...raster, base64: "" },
  { error: "offline" },
  { error: "response_too_large" },
])("keeps the bundled mark for an unusable response %#", async (response) => {
  native.request.mockResolvedValue(response);
  expect(mountLogo(url).image.props.source).toBe(1);
  await Promise.resolve();
  expect(native.request).toHaveBeenCalledOnce();
  expect(native.setUri).not.toHaveBeenCalled();
});

it("cancels the old request and ignores its response after changing instances", async () => {
  native.request.mockResolvedValueOnce(raster).mockResolvedValueOnce({ error: "offline" });
  const { cleanup } = mountLogo(url);
  const oldId = native.request.mock.lastCall?.[0];
  cleanup();
  const newUrl = "https://another.example" + path + "&format=png";
  expect(mountLogo(newUrl).image.props.source).toBe(1);
  await Promise.resolve();
  expect(native.cancel).toHaveBeenCalledWith(oldId);
  expect(native.request).toHaveBeenLastCalledWith(expect.any(String), newUrl, {}, 8_000);
  expect(native.request.mock.lastCall?.[0]).not.toBe(oldId);
  expect(native.setUri).not.toHaveBeenCalled();
});
