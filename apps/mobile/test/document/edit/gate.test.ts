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

it("keeps the release switch off", () => {
  expect(DOCUMENT_EDITOR_RELEASED).toBe(false);
});

it("gives an installed build no editor on a real server", () => {
  // Fails if DOCUMENT_EDITOR_RELEASED were turned on: everything else allows editing on this server.
  expect(editorGate(editable({ issuer: remote }))).toBe(false);
  expect(editorGate(editable({}))).toBe(false);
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
    expect(documentEditable(editable({ issuer: remote }), released)).toBe(true);
    expect(documentEditable(editable({}), neither)).toBe(false);
  });
});

it("takes only loopback addresses as a loopback issuer", () => {
  for (const issuer of ["https://127.0.0.1", "https://127.0.0.1:4100", "https://127.12.0.3:9", "https://[::1]:8443", "http://127.0.0.1:3000"]) {
    expect(loopbackIssuer(issuer), issuer).toBe(true);
  }
  for (const issuer of [
    undefined,
    "",
    "not a url",
    "https://localhost:4100",
    "https://127.0.0.1.example.com",
    "https://128.0.0.1",
    "https://10.0.0.2",
    "https://127.0.0.256",
    "https://[::2]",
    "ftp://127.0.0.1",
    "https://notes.example.com",
  ]) {
    expect(loopbackIssuer(issuer), String(issuer)).toBe(false);
  }
});

it("counts Debug builds and builds made with the editor check switch as editor check builds", () => {
  expect(documentEditorCheckBuild()).toBe(false);
  config.extra = { documentEditorCheck: true };
  expect(documentEditorCheckBuild()).toBe(true);
  expect(editorGate(editable({}))).toBe(true);
  expect(editorGate(editable({ issuer: remote }))).toBe(false);
  config.extra = {};
  vi.stubGlobal("__DEV__", true);
  expect(documentEditorCheckBuild()).toBe(true);
});
