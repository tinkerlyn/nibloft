import { QueryClient, QueryObserver, type QueryObserverOptions } from "@tanstack/react-query";
import { LOCALES, setLocaleResolver, t, type ButtonConfig } from "@nibloft/shared";
import { Fragment, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ButtonEditor } from "../src/buttons/ButtonEditor";
import { clearApiCooldowns } from "../src/lib/api";
import { endPolicySession, startPolicySession, waitForClientPolicy, watchPolicyAccess } from "../src/lib/client-policy";
import { PublicFormPage } from "../src/pages/PublicFormPage";
import { PublicPage } from "../src/pages/PublicPage";
import { button, byAttr, change, click, field, find, hasButton, must, submit, text, type Item } from "./machineKeysTree";

/*
 * The web tests run without a DOM, so the pages are called as functions, as in backupsAdmin.test.tsx. Here each
 * component keeps its state under its place and key in the tree, as in React: a form that is replaced or gets another
 * key loses what was typed. Queries go through the real query cache and `api`, answered by a stand-in for the server.
 */
const view = vi.hoisted(() => ({
  slots: new Map<string, unknown>(),
  used: new Set<string>(),
  path: "",
  hook: 0,
  effects: [] as (() => void)[],
  cleanups: [] as (() => void)[],
  client: undefined as unknown,
  params: {} as Record<string, string>,
}));
const slot = vi.hoisted(() => <T,>(create: () => T) => {
  const key = `${view.path}#${view.hook++}`;
  view.used.add(key);
  if (!view.slots.has(key)) view.slots.set(key, create());
  return { value: view.slots.get(key) as T, set: (value: T) => void (view.slots.has(key) && view.slots.set(key, value)) };
});
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const state = slot(() => (typeof initial === "function" ? initial() : initial));
    return [state.value, (to: unknown) => state.set(typeof to === "function" ? to(state.value) : to)];
  },
  useRef: (initial: unknown) => slot(() => ({ current: initial })).value,
  useCallback: (run: unknown) => run,
  useContext: (context: { _currentValue: unknown }) => context._currentValue,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useEffect: (run: () => (() => void) | undefined) => {
    const mounted = slot(() => false);
    if (mounted.value) return;
    mounted.set(true);
    view.effects.push(() => {
      const stop = run();
      if (stop) view.cleanups.push(stop);
    });
  },
}));
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const query = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...query,
    useQueryClient: () => view.client,
    useQuery: (options: QueryObserverOptions) => {
      const { value: observer } = slot(() => {
        const created = new query.QueryObserver(view.client as QueryClient, options);
        view.cleanups.push(created.subscribe(() => {}));
        return created as QueryObserver;
      });
      observer.setOptions(options);
      return observer.getCurrentResult();
    },
  };
});
vi.mock("react-router-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router-dom")>()),
  useParams: () => view.params,
  Link: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "alice", role: "member" } }) }));
vi.mock("../src/components/Credits", () => ({ Credits: () => null }));
// Tried again as often as ever, but at once.
vi.mock("../src/lib/busy-read", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/lib/busy-read")>();
  return { ...original, busyRetry: { ...original.busyRetry, retryDelay: () => 0 } };
});
// What a public page shows of its content needs a document as soon as it is loaded: here its body and cover are plain text.
vi.mock("../src/editor/PublicContent", () => ({ PublicContent: ({ content }: { content: unknown }) => JSON.stringify(content) }));
vi.mock("../src/database/DatabaseBlockView", () => ({ PublicDatabase: () => null }));
vi.mock("../src/database/Cell", () => ({ Cell: () => null }));
vi.mock("../src/database/RowProperties", () => ({ PropertyLabel: () => null }));
vi.mock("../src/components/PageCover", () => ({ CoverBanner: ({ cover }: { cover: string }) => cover }));
vi.mock("../src/lib/icons", () => ({ PageGlyph: () => null, pageIcon: () => null }));
vi.mock("../src/components/SidebarLayout", () => ({
  MobileBar: () => null,
  SidebarLayout: ({ sidebar, children }: { sidebar: ReactNode; children: ReactNode }) => [sidebar, children],
}));

function draw(node: ReactNode, path: string): Item[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap((child: ReactNode, i) => draw(child, `${path}/${isValidElement(child) && child.key !== null ? child.key : i}`));
  if (!isValidElement(node)) return [];
  const { type, props, key } = node as ReactElement<Record<string, any>>;
  if (typeof type === "string") return [{ tag: type, props, children: draw(props.children, `${path}/${type}:${key}`) }];
  if (typeof type === "function") {
    const own = `${path}/${(type as { name: string }).name}:${key}`;
    view.path = own;
    view.hook = 0;
    return draw((type as (p: unknown) => ReactNode)(props), own);
  }
  return type === Fragment || "_currentValue" in (type as object) ? draw(props.children, path) : [];
}

let shown: ReactElement;
/** The page as it is now, once its effects have run. State of components no longer on it is dropped. */
function ui(): Item[] {
  for (;;) {
    view.used.clear();
    const tree = draw(shown, "");
    for (const key of view.slots.keys()) if (!view.used.has(key)) view.slots.delete(key);
    if (!view.effects.length) return tree;
    for (const run of view.effects.splice(0)) run();
  }
}
const screen = () => text(ui());
const until = (expected: string) => vi.waitFor(() => expect(screen()).toContain(expected));

type Answer = () => Response | Promise<Response>;
const server = new Map<string, Answer>();
const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
  const request = `${init?.method ?? "GET"} ${String(url)}`;
  const answer = server.get(request);
  if (!answer) throw new Error(`Unexpected request: ${request}`);
  return answer();
});
const requests = (request: string) => fetchMock.mock.calls.filter(([url, init]) => `${init?.method ?? "GET"} ${String(url)}` === request);
const refuse =
  (status: number, error: string, message = "Raw server text") =>
  () =>
    Response.json({ error, message }, { status });
const missing = refuse(404, "not_found", "Not found.");
const locks: [string, Answer, () => string][] = [
  ["expired", refuse(410, "link_expired"), () => t("public.expiredHelp")],
  ["behind a password", refuse(401, "password_required"), () => t("public.passwordTitle")],
];
const passing: [string, Answer, () => string][] = [
  ["a lost connection", () => Promise.reject(new TypeError("disconnected")), () => t("offline.unavailable")],
  ["too many requests", refuse(429, "too_many_requests", "Wait a minute."), () => "Wait a minute."],
  ["a server failure", refuse(500, "internal", "Something went wrong."), () => "Something went wrong."],
];
/** A server that is busy is asked three more times. */
const timesAsked = (name: string) => (name === "too many requests" ? 4 : 1);
/** Asks again for exactly this query, answered this way from now on. */
async function again(request: string, answer: Answer, ...queryKey: string[]) {
  clearApiCooldowns();
  server.set(request, answer);
  await (view.client as QueryClient).invalidateQueries({ queryKey, exact: true });
}

const password = () => must(ui(), (el) => el.props.type === "password", "password");
/** Opens a locked address whose content can't be read right after the password was accepted, then sends the password again. */
async function unlockTwice(address: string, element: ReactElement, content: Answer, opened: string) {
  server.set(`GET ${address}`, refuse(401, "password_required"));
  server.set(`POST ${address}/unlock`, () => Response.json({ ok: true }));
  shown = element;
  await until(t("public.passwordTitle"));
  change(password(), "synthetic");
  server.set(`GET ${address}`, refuse(500, "internal", "Something went wrong."));
  submit(must(ui(), byAttr("data-link-password"), "password form"));
  await until("Something went wrong.");
  await vi.waitFor(() => expect(button(ui(), t("public.unlock")).props.disabled).toBe(false));
  expect(password().props.value).toBe("synthetic");

  server.set(`GET ${address}`, content);
  submit(must(ui(), byAttr("data-link-password"), "password form"));
  await until(opened);
  expect(requests(`POST ${address}/unlock`)).toHaveLength(2);
  expect(screen()).not.toContain(t("public.passwordTitle"));
}

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("fetch", fetchMock);
  // The defaults of src/main.tsx.
  view.client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, networkMode: "always" } } });
  view.params = { token: "token" };
  clearApiCooldowns();
});
afterEach(() => {
  view.cleanups.splice(0).forEach((stop) => stop());
  view.slots.clear();
  (view.client as QueryClient).clear();
  endPolicySession();
  server.clear();
  fetchMock.mockClear();
  setLocaleResolver(() => "en");
  vi.unstubAllGlobals();
});

/** Nothing that tells why, that only the signed-in should learn, or that the page didn't word itself. */
function expectOrdinary() {
  const page = screen();
  for (const other of ["Not found.", "Raw server text", t("policy.publicFormsOff"), t("policy.publicLinksOff"), t("login.submit")])
    expect(page).not.toContain(other);
  expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes("/auth/"))).toEqual([]);
}

describe("a public form", () => {
  const read = "GET /api/forms/token";
  const send = "POST /api/forms/token";
  const form = {
    title: "Booking",
    submitLabel: "Book",
    color: "default",
    revision: "one",
    fields: [
      { id: "name", label: "Name", type: "text", required: true },
      { id: "notes", label: "Notes", type: "long_text", required: false },
    ],
  };
  const typed = () => [field(ui(), "Name").props.value, field(ui(), "Notes").props.value];
  const sendForm = () => submit(must(ui(), byAttr("data-button-form"), "form"));
  const ready = () => vi.waitFor(() => expect(button(ui(), t("button.submit")).props.disabled).toBe(false));

  async function openAndType() {
    server.set(read, () => Response.json(form));
    shown = <PublicFormPage />;
    await until("Booking");
    change(field(ui(), "Name"), "Ada");
    change(field(ui(), "Notes"), "Window seat");
  }

  it.each(LOCALES.flatMap((locale) => ["not_found", "public_forms_off"].map((code) => [locale, code] as const)))(
    "says in %s that it is not open when the server answers 404 %s",
    async (locale, code) => {
      setLocaleResolver(() => locale);
      server.set(read, refuse(404, code));
      shown = <PublicFormPage />;
      await until(t("publicForm.notFound"));
      expectOrdinary();
      expect(find(ui(), byAttr("data-button-form"))).toBeUndefined();
    },
  );

  it.each(LOCALES)("keeps the answers when it closes before they are sent, and sends them again only when asked (%s)", async (locale) => {
    setLocaleResolver(() => locale);
    await openAndType();
    server.set(send, missing);
    sendForm();
    await until(t("publicForm.notFound"));
    await ready();
    expectOrdinary();
    expect(typed()).toEqual(["Ada", "Window seat"]);
    expect(requests(send)).toHaveLength(1);
    expect(requests(read)).toHaveLength(1);

    // The same address can work again later.
    server.set(send, () => Response.json({ ok: true }));
    sendForm();
    await until(t("publicForm.thanks"));
    expect(requests(send).map(([, init]) => JSON.parse(String(init?.body)))).toEqual(
      Array.from({ length: 2 }, () => expect.objectContaining({ form: { name: "Ada", notes: "Window seat" }, revision: "one" })),
    );
  });

  it.each([
    ["an older server's refusal", refuse(404, "public_forms_off"), () => t("publicForm.notFound")],
    ["an invalid answer", refuse(400, "invalid_input", "Name is required."), () => "Name is required."],
    ["a republished form", refuse(409, "form_changed", "This form has changed."), () => "This form has changed."],
    ["an expired link", refuse(410, "link_expired", "This link has expired."), () => "This link has expired."],
    ["too many requests", refuse(429, "too_many_requests", "Wait a minute."), () => "Wait a minute."],
    ["a server failure", refuse(500, "internal", "Something went wrong."), () => "Something went wrong."],
    ["a 404 that is not the server's own", () => new Response("<html>", { status: 404 }), () => t("common.errorStatus", { status: 404 })],
    ["a lost connection", () => Promise.reject(new TypeError("disconnected")), () => t("offline.unavailable")],
  ] as [string, Answer, () => string][])("keeps the answers and says what happened after %s", async (_name, answer, message) => {
    await openAndType();
    server.set(send, answer);
    sendForm();
    await until(message());
    await ready();
    if (message() !== t("publicForm.notFound")) expect(screen()).not.toContain(t("publicForm.notFound"));
    expect(typed()).toEqual(["Ada", "Window seat"]);
    expect(requests(send)).toHaveLength(1);
  });

  it("keeps an open form and its answers when reading it again finds it closed", async () => {
    await openAndType();
    server.set(read, missing);
    await (view.client as QueryClient).invalidateQueries();
    await until(t("publicForm.notFound"));
    expectOrdinary();
    expect(typed()).toEqual(["Ada", "Window seat"]);
    expect(requests(send)).toHaveLength(0);
  });

  it.each(passing)("still says that an open form closed after %s, with its answers, until it can be read again", async (_name, failure, message) => {
    await openAndType();
    await again(read, missing, "public-form", "token");
    await until(t("publicForm.notFound"));
    await again(read, failure, "public-form", "token");
    expect(requests(read)).toHaveLength(3);
    expect(screen()).toContain(t("publicForm.notFound"));
    expect(screen()).not.toContain(message());
    expect(typed()).toEqual(["Ada", "Window seat"]);

    await again(read, () => Response.json(form), "public-form", "token");
    expect(screen()).not.toContain(t("publicForm.notFound"));
    expect(typed()).toEqual(["Ada", "Window seat"]);
    expect(requests(send)).toHaveLength(0);
  });

  it.each(locks.flatMap(([state, lock, message]) => passing.map(([name, failure]) => [state, name, lock, failure, message] as const)))(
    "does not show a form that is %s again after %s, until it can be read again",
    async (_state, _name, lock, failure, message) => {
      await openAndType();
      await again(read, lock, "public-form", "token");
      await until(message());
      await again(read, failure, "public-form", "token");
      expect(requests(read)).toHaveLength(3);
      expect(screen()).toContain(message());
      expect(screen()).not.toContain("Booking");
      expect(find(ui(), byAttr("data-button-form"))).toBeUndefined();

      await again(read, () => Response.json(form), "public-form", "token");
      await until("Booking");
      expect(find(ui(), byAttr("data-button-form"))).toBeDefined();
      expect(requests(send)).toHaveLength(0);
    },
  );

  it("can be unlocked again when it can't be read right after its password", () =>
    unlockTwice("/api/forms/token", <PublicFormPage />, () => Response.json(form), "Booking"));

  it.each([
    ["a server failure", refuse(500, "internal", "Something went wrong."), () => "Something went wrong."],
    ["a lost connection", () => Promise.reject(new TypeError("disconnected")), () => t("offline.unavailable")],
  ] as [string, Answer, () => string][])("does not call it closed when it can't be opened because of %s", async (_name, answer, message) => {
    server.set(read, answer);
    shown = <PublicFormPage />;
    await until(message());
    expect(screen()).not.toContain(t("publicForm.notFound"));
  });
});

describe("a public link", () => {
  const read = "GET /api/public/token";
  const readPage = (id: string) => `GET /api/public/token/pages/${id}`;
  const summary = (id: string, title: string) => ({ id, title, parentId: id === "root" ? null : "root", kind: "page", pageType: "document", icon: null });
  const pageOf = (id: string, title: string) => () =>
    Response.json({ page: { ...summary(id, title), cover: `Cover of ${title}`, coverPosition: 50, content: { type: "doc", text: `Body of ${title}` } } });
  const site = () => Response.json({ root: summary("root", "Handbook"), pages: [summary("sub", "Travel")] });

  async function openSite() {
    server.set(read, site);
    server.set(readPage("root"), pageOf("root", "Handbook"));
    shown = <PublicPage />;
    await vi.waitFor(() => expect(text(must(ui(), (el) => el.tag === "h1", "title"))).toBe("Handbook"));
  }

  it.each(LOCALES.flatMap((locale) => ["not_found", "public_links_off"].map((code) => [locale, code] as const)))(
    "says in %s that it is unavailable when the server answers 404 %s",
    async (locale, code) => {
      setLocaleResolver(() => locale);
      server.set(read, refuse(404, code));
      shown = <PublicPage />;
      await until(t("public.unavailableHelp"));
      expect(screen()).toContain(t("public.unavailable"));
      expectOrdinary();
    },
  );

  it.each([
    ["is turned off", missing, () => t("public.unavailableHelp")],
    ["expires", refuse(410, "link_expired"), () => t("public.expiredHelp")],
  ] as [string, Answer, () => string][])("shows the same when it %s between two of its pages", async (_name, answer, message) => {
    await openSite();
    server.set(read, answer);
    server.set(readPage("sub"), answer);
    view.params = { token: "token", pageId: "sub" };
    await until(message());
    expectOrdinary();
    expect(requests(read)).toHaveLength(2);
  });

  const refusals: typeof locks = [["unavailable", missing, () => t("public.unavailableHelp")], ...locks];
  it.each(refusals.flatMap(([state, refusal, message]) => passing.map(([name, failure]) => [state, name, refusal, failure, message] as const)))(
    "stays %s after %s, until the link can be read again",
    async (_state, name, refusal, failure, message) => {
      await openSite();
      expect(screen()).toContain("Travel");
      await again(read, refusal, "public", "token");
      await until(message());
      await again(read, failure, "public", "token");
      expect(requests(read)).toHaveLength(2 + timesAsked(name));
      expect(screen()).toContain(message());
      for (const stale of ["Handbook", "Travel"]) expect(screen()).not.toContain(stale);

      await again(read, site, "public", "token");
      await until("Body of Handbook");
      expect(screen()).toContain("Travel");
      expect(screen()).not.toContain(message());
    },
  );

  it.each(locks)("closes the whole link when one of its pages is %s, even if the link itself can't be read", async (_state, lock, message) => {
    await openSite();
    server.set(read, refuse(500, "internal"));
    server.set(readPage("sub"), lock);
    view.params = { token: "token", pageId: "sub" };
    await until(message());
    await vi.waitFor(() => expect(requests(read)).toHaveLength(2));
    await vi.waitFor(() => expect((view.client as QueryClient).isFetching()).toBe(0));
    expect(screen()).toContain(message());
    for (const stale of ["Handbook", "Travel"]) expect(screen()).not.toContain(stale);

    server.set(read, site);
    server.set(readPage("sub"), pageOf("sub", "Travel"));
    await (view.client as QueryClient).invalidateQueries({ queryKey: ["public", "token"] });
    await until("Body of Travel");
    expect(screen()).not.toContain(t("page.notFound"));
  });

  it.each(passing)("shows nothing of a page that went missing, also after %s, and keeps the others", async (name, failure) => {
    const gone = () => {
      expect(screen()).toContain(t("page.notFound"));
      for (const stale of ["Cover of Travel", "Body of Travel"]) expect(screen()).not.toContain(stale);
      expect(find(ui(), (el) => el.tag === "h1")).toBeUndefined();
      // The list of pages.
      expect(screen()).toContain("Handbook");
    };
    await openSite();
    server.set(readPage("sub"), pageOf("sub", "Travel"));
    view.params = { token: "token", pageId: "sub" };
    await until("Body of Travel");
    expect(screen()).toContain("Cover of Travel");

    await again(readPage("sub"), missing, "public", "token", "sub");
    gone();
    await again(readPage("sub"), failure, "public", "token", "sub");
    expect(requests(readPage("sub"))).toHaveLength(2 + timesAsked(name));
    gone();

    view.params = { token: "token" };
    await until("Body of Handbook");
    expect(screen()).not.toContain(t("page.notFound"));

    view.params = { token: "token", pageId: "sub" };
    ui();
    await again(readPage("sub"), pageOf("sub", "Travel"), "public", "token", "sub");
    await until("Body of Travel");
    expect(screen()).not.toContain(t("page.notFound"));
  });

  it("can be unlocked again when it can't be read right after its password", async () => {
    server.set(readPage("root"), pageOf("root", "Handbook"));
    await unlockTwice("/api/public/token", <PublicPage />, site, "Body of Handbook");
  });

  it("does not carry a typed password over to another link", async () => {
    for (const token of ["token", "other"]) server.set(`GET /api/public/${token}`, refuse(401, "password_required"));
    view.params = { token: "other" };
    shown = <PublicPage />;
    await until(t("public.passwordTitle"));
    view.params = { token: "token" };
    ui();
    await until(t("public.passwordTitle"));
    change(password(), "synthetic");
    expect(password().props.value).toBe("synthetic");
    view.params = { token: "other" };
    expect(password().props.value).toBe("");
  });

  it("keeps the page on screen when asking again for the link fails for now", async () => {
    await openSite();
    server.set(read, refuse(500, "internal"));
    await (view.client as QueryClient).invalidateQueries({ queryKey: ["public", "token"], exact: true });
    expect(screen()).toContain("Handbook");
    expect(screen()).not.toContain(t("public.unavailable"));
  });

  it("still says that one page is missing while the link itself works", async () => {
    await openSite();
    server.set(readPage("elsewhere"), missing);
    view.params = { token: "token", pageId: "elsewhere" };
    await until(t("page.notFound"));
    await vi.waitFor(() => expect(requests(read)).toHaveLength(2));
    expect(screen()).toContain(t("page.notFound"));
    expect(screen()).not.toContain(t("public.unavailableHelp"));
  });

  it("does not call it unavailable because of a server failure", async () => {
    server.set(read, refuse(500, "internal", "Something went wrong."));
    shown = <PublicPage />;
    await until("Something went wrong.");
    expect(screen()).not.toContain(t("public.unavailableHelp"));
  });
});

it.each([
  ["form", "/api/forms/token", () => <PublicFormPage />, "publicForm.notFound"],
  ["link", "/api/public/token", () => <PublicPage />, "public.unavailableHelp"],
] as const)("says so on the password page of a %s that was turned off meanwhile, and keeps other refusals", async (_name, address, element, message) => {
  const unlock = async (answer: Answer, expected: string) => {
    server.set(`POST ${address}/unlock`, answer);
    submit(must(ui(), byAttr("data-link-password"), "password form"));
    await until(expected);
  };
  server.set(`GET ${address}`, refuse(401, "password_required"));
  shown = element();
  await until(t("public.passwordTitle"));
  change(password(), "synthetic");
  await unlock(refuse(403, "bad_password", "Wrong password."), "Wrong password.");
  expect(screen()).not.toContain(t(message));
  await unlock(missing, t(message));
  expectOrdinary();
  expect(password().props.value).toBe("synthetic");
});

it.each(LOCALES)("tells the signed-in manager of a form once why it can't be published, and leaves its removal (%s)", async (locale) => {
  setLocaleResolver(() => locale);
  const forms = "/api/buttons/public-link";
  const link = { token: "token", url: "https://example.test/f/token", hasPassword: false, expiresAt: null, expired: false, stale: true, canRepublish: true };
  let off = false;
  const policy = (features = {}) => Response.json({ revision: 1, instanceRevision: 1, limits: {}, features, storage: null });
  server.set("GET /api/auth/me/policy", () => policy());
  server.set("GET /api/auth/workspaces/space/policy", () => policy({ publicForms: !off }));
  server.set(`GET ${forms}?pageId=page&blockId=block`, () => Response.json({ link }));
  server.set(`PUT ${forms}`, () => {
    off = true;
    return refuse(403, "public_forms_off")();
  });
  server.set(`DELETE ${forms}`, () => Response.json({ ok: true }));
  const recheck = vi.fn();
  view.cleanups.push(watchPolicyAccess(vi.fn(), recheck));
  startPolicySession("alice", false);
  const config: ButtonConfig = {
    label: "Book",
    color: "default",
    form: { title: "Booking", fields: [{ id: "name", label: "Name", type: "text", required: true }] },
    steps: [],
  };
  shown = (
    <ButtonEditor
      initial={config}
      rowDatabaseId={null}
      pageId="page"
      onSave={() => {}}
      onClose={() => {}}
      defaultLabel="Button"
      publicSource={{ pageId: "page", blockId: "block", workspaceId: "space" }}
    />
  );
  const panel = () => must(ui(), byAttr("data-public-form"), "public form").children;
  await vi.waitFor(() => expect(hasButton(panel(), t("button.publicRepublish"))).toBe(true));
  await waitForClientPolicy();

  click(button(panel(), t("button.publicRepublish")));
  await vi.waitFor(() => expect(hasButton(panel(), t("button.publicRepublish"))).toBe(false));
  await vi.waitFor(() => expect(text(panel()).split(t("policy.publicFormsOff"))).toHaveLength(2));
  expect(text(panel())).not.toContain("Raw server text");
  expect(recheck).toHaveBeenCalledOnce();

  click(button(panel(), t("button.publicRemove")));
  await vi.waitFor(() => expect(hasButton(panel(), t("button.publicRemove"))).toBe(false));
  expect(requests(`DELETE ${forms}`)).toHaveLength(1);
});
