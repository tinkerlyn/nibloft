import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ extra: {} as Record<string, unknown> }));
vi.mock("expo-constants", () => ({ default: { expoConfig: config } }));

const { DOCUMENT_EDITOR_RELEASED, documentEditable, documentEditorCheckBuild, editorGate, loopbackIssuer } = await import("../../../src/document/edit/gate");
type Input = Parameters<typeof documentEditable>[0];

const routes = { snapshot: true, changes: true, updates: true };
const page: NonNullable<Input["page"]> = { kind: "page", pageType: null, role: "editor" };
const loopback = "https://127.0.0.1:4100";
const remote = "https://notes.example.com";
const editable = (input: Partial<Input>): Input => ({ documents: routes, page, issuer: loopback, ...input });

beforeEach(() => {
  config.extra = {};
  vi.stubGlobal("__DEV__", false);
});
afterEach(() => vi.unstubAllGlobals());

it("gives an installed build the editor on every server that advertises the Document routes", () => {
  // Fails if DOCUMENT_EDITOR_RELEASED were turned off: this is no editor check build.
  expect(DOCUMENT_EDITOR_RELEASED).toBe(true);
  expect(documentEditorCheckBuild()).toBe(false);
  expect(editorGate(editable({ issuer: remote }))).toBe(true);
  expect(editorGate(editable({}))).toBe(true);
});

it("gives an installed build no editor on an older server, nor on a page the person may not edit now", () => {
  const installed = (input: Partial<Input>) => editorGate(editable({ issuer: remote, ...input }));
  expect(installed({ documents: undefined })).toBe(false);
  expect(installed({ documents: { snapshot: true, changes: true } })).toBe(false);
  expect(installed({ page: undefined })).toBe(false);
  expect(installed({ page: { ...page, role: "viewer" } })).toBe(false);
  expect(installed({ page: { ...page, role: "commenter" } })).toBe(false);
  expect(installed({ page: { ...page, locked: true } })).toBe(false);
  expect(installed({ page: { ...page, kind: "database" } })).toBe(false);
  expect(installed({ page: { ...page, pageType: "notebook" } })).toBe(false);
});

describe("documentEditable", () => {
  const released = { released: true, editorCheck: false };
  const check = { released: false, editorCheck: true };
  const neither = { released: false, editorCheck: false };

  it("needs every Document route the server advertises", () => {
    for (const switches of [released, check]) {
      expect(documentEditable(editable({}), switches)).toBe(true);
      expect(documentEditable(editable({ documents: undefined }), switches)).toBe(false);
      expect(documentEditable(editable({ documents: { ...routes, snapshot: false } }), switches)).toBe(false);
      expect(documentEditable(editable({ documents: { ...routes, changes: undefined } }), switches)).toBe(false);
      expect(documentEditable(editable({ documents: { snapshot: true, changes: true } }), switches)).toBe(false);
    }
  });

  it("needs edit rights on a Document without a lock", () => {
    for (const switches of [released, check]) {
      expect(documentEditable(editable({ page: { ...page, role: "full" } }), switches)).toBe(true);
      expect(documentEditable(editable({ page: { ...page, kind: "row" } }), switches)).toBe(true);
      expect(documentEditable(editable({ page: { ...page, pageType: "document" } }), switches)).toBe(true);
      expect(documentEditable(editable({ page: undefined }), switches)).toBe(false);
      expect(documentEditable(editable({ page: { ...page, role: "viewer" } }), switches)).toBe(false);
      expect(documentEditable(editable({ page: { ...page, role: "commenter" } }), switches)).toBe(false);
      expect(documentEditable(editable({ page: { ...page, locked: true } }), switches)).toBe(false);
      expect(documentEditable(editable({ page: { ...page, kind: "database" } }), switches)).toBe(false);
      expect(documentEditable(editable({ page: { ...page, pageType: "canvas" } }), switches)).toBe(false);
    }
  });

  it("opens an editor check build only on a loopback server, and a released build on any", () => {
    expect(documentEditable(editable({ issuer: remote }), check)).toBe(false);
    expect(documentEditable(editable({ issuer: undefined }), check)).toBe(false);
    expect(documentEditable(editable({ issuer: "https://[::1]:4100" }), check)).toBe(true);
    expect(documentEditable(editable({ issuer: "https://notes.example.com/@127.0.0.1" }), check)).toBe(false);
    expect(documentEditable(editable({ issuer: remote }), released)).toBe(true);
    expect(documentEditable(editable({}), neither)).toBe(false);
  });
});

/**
 * React Native installs its own `URL` (`Libraries/Blob/URL.js`), which reads the host of `https://[::1]:4100` as `[`
 * and that of `https://notes.example.com/@127.0.0.1` as `127.0.0.1`. The gate reads the issuer as written, so it gives the same
 * answers under Node's `URL`, React Native's and none.
 */
function reactNativeURL(): typeof URL {
  const require = createRequire(createRequire(import.meta.url).resolve("react-native/package.json"));
  const babel = require("@babel/core") as { transformSync(code: string, options: object): { code: string } | null };
  const source = readFileSync(require.resolve("react-native/Libraries/Blob/URL.js"), "utf8");
  const { code } = babel.transformSync(source, {
    babelrc: false,
    configFile: false,
    plugins: [require.resolve("@babel/plugin-transform-flow-strip-types"), require.resolve("@babel/plugin-transform-modules-commonjs")],
  })!;
  const exports: { URL?: typeof URL } = {};
  const stub = (name: string) => (name === "./NativeBlobModule" ? { __esModule: true, default: null } : { URLSearchParams: class {} });
  new Function("require", "exports", code)(stub, exports);
  return exports.URL!;
}

const loopbackIssuers = [
  "https://127.0.0.1",
  "https://127.0.0.1/",
  "https://127.0.0.1:4100",
  "https://127.0.0.1:4100/auth",
  "https://127.12.0.3:9",
  "https://127.255.255.255",
  "https://[::1]",
  "https://[::1]:4100",
  "https://[::1]:8443/",
  // The editor check's fixture serves plain HTTP on loopback.
  "http://127.0.0.1:3000",
  "HTTPS://127.0.0.1",
];
const otherIssuers = [
  undefined,
  "",
  "not a url",
  "127.0.0.1",
  "//127.0.0.1",
  "https://localhost",
  "https://localhost:4100",
  "https://127.0.0.1.example.com",
  "https://127.0.0.1.",
  "https://127.1",
  "https://127.0.0.01",
  "https://127.0.0.256",
  "https://128.0.0.1",
  "https://10.0.0.2",
  "https://0.0.0.0",
  "https://[::2]",
  "https://[::ffff:127.0.0.1]",
  "https://[0:0:0:0:0:0:0:1]",
  "https://notes.example.com/@127.0.0.1",
  "https://notes.example.com/a@127.0.0.1",
  "https://user@127.0.0.1",
  "https://127.0.0.1@notes.example.com",
  "https://127.0.0.1\\@notes.example.com",
  "https://127.0.0.1:4100@notes.example.com",
  "https://127.0.0.1?next=x",
  "https://127.0.0.1#x",
  "https://127.0.0.1:",
  "https://127.0.0.1:123456",
  " https://127.0.0.1",
  "ftp://127.0.0.1",
  "https://notes.example.com",
];

describe("loopbackIssuer", () => {
  const answers = () => [...loopbackIssuers, ...otherIssuers].map((issuer) => [String(issuer), loopbackIssuer(issuer)]);
  const expected = [...loopbackIssuers.map((issuer) => [issuer, true]), ...otherIssuers.map((issuer) => [String(issuer), false])];

  it("takes only loopback addresses as written: [::1] or 127.0.0.0/8, an optional port, then a path or nothing", () => {
    expect(answers()).toEqual(expected);
  });

  it("gives the same answers under React Native's URL, which reads these issuers differently", () => {
    const RNURL = reactNativeURL();
    // The URL the app runs with on the device really does differ from Node's for these two.
    expect(new RNURL("https://[::1]:4100").hostname).toBe("[");
    expect(new RNURL("https://notes.example.com/@127.0.0.1").hostname).toBe("127.0.0.1");
    vi.stubGlobal("URL", RNURL);
    expect(answers()).toEqual(expected);
  });

  it("gives the same answers with no URL at all", () => {
    vi.stubGlobal("URL", undefined);
    expect(answers()).toEqual(expected);
  });
});

it("counts Debug builds and builds made with the editor check switch as editor check builds", () => {
  expect(documentEditorCheckBuild()).toBe(false);
  config.extra = { documentEditorCheck: true };
  expect(documentEditorCheckBuild()).toBe(true);
  config.extra = {};
  vi.stubGlobal("__DEV__", true);
  expect(documentEditorCheckBuild()).toBe(true);
});
