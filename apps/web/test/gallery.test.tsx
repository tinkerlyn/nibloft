import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TEMPLATES, LOCALES, t, tIn, type GalleryTemplate, type PageDetail, type WorkspaceSummary } from "@nibloft/shared";
import { TemplateGallery, usePageGallery } from "../src/components/TemplateGallery";
import { ApiError } from "../src/lib/api";
import {
  applyGallery,
  availableTemplates,
  blankDocument,
  canBrowse,
  forgetGallery,
  galleryCandidate,
  galleryError,
  galleryMatches,
  galleryRequest,
  pendingGallery,
  startGallery,
  writableSpace,
} from "../src/lib/gallery";
import { useAppActions } from "../src/components/appActions";
import type { Action } from "../src/lib/actions";

const palette = vi.hoisted(() => ({ actions: [] as Action[], role: "member" }));
vi.mock("../src/lib/actions", () => ({
  useRegisterActions: (make: () => Action[]) => {
    palette.actions = make();
  },
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "alice", role: palette.role } }) }));
vi.mock("../src/lib/offline", () => ({ useOfflineQueue: () => ({ pending: false }) }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({}));
vi.mock("../src/lib/theme", () => ({}));
vi.mock("../src/lib/onboarding", () => ({ startTour: vi.fn() }));
vi.mock("../src/components/TypedCreation", () => ({ useTypedCreation: () => ({ types: [], dialog: null }) }));
vi.mock("../src/components/QuickCapture", () => ({ captureShortcutLabel: () => "" }));

const space: WorkspaceSummary = { id: "team", role: "editor", kind: "shared", name: "Team", icon: null };
const page: PageDetail = {
  id: "p",
  title: "Notes",
  workspaceId: space.id,
  role: "editor",
  kind: "page",
  pageType: "document",
  breadcrumb: [],
  parentId: null,
  position: 0,
  icon: null,
  description: "",
  fullWidth: false,
  propertiesView: "all",
  cover: null,
  coverCredit: null,
  coverPosition: 0,
  createdAt: "",
  updatedAt: "",
  home: false,
  locked: false,
  template: false,
};
const starters: GalleryTemplate[] = BUILTIN_TEMPLATES.map((key) => ({
  id: "builtin:" + key,
  source: "builtin",
  name: key,
  category: key === "journal" ? "personal" : "work",
  description: "Résumé",
  icon: null,
  contents: [
    { title: "Tâches", kind: "database", rows: 3, icon: null },
    { title: "Notes", kind: "page", icon: null },
  ],
}));
const custom: GalleryTemplate = { id: "custom", name: "Lab notes", category: null, source: "space", description: "", icon: null, contents: [] };
const templates = [...starters, custom];
const input = { id: starters[0].id, workspaceId: space.id, locale: "fr" as const };
const other = { ...space, id: "other", name: "Other" };
const childTarget = { ...input, parentId: page.id };
const siblingTarget = { ...input, parentId: "sibling" };
const render = (content: React.ReactNode, spaces: WorkspaceSummary[] = [space]) => {
  const qc = new QueryClient();
  qc.setQueryData(["workspaces"], spaces);
  for (const locale of LOCALES) qc.setQueryData(["gallery", "alice", locale], { templates, locale });
  return renderToStaticMarkup(
    <MemoryRouter>
      <QueryClientProvider client={qc}>{content}</QueryClientProvider>
    </MemoryRouter>,
  );
};
afterEach(() => {
  vi.unstubAllGlobals();
  palette.role = "member";
  for (const target of [input, { pageId: page.id }, childTarget, siblingTarget]) {
    const action = pendingGallery("alice", target);
    if (action) forgetGallery("alice", action);
  }
});

describe("gallery listing and selection", () => {
  it("finds every word across the title, description and child pages regardless of accents", () => {
    expect(templates.filter((tpl) => galleryMatches(tpl, "work", "  TACHES résumé ProJ  "))).toEqual([starters[0]]);
    expect(templates.filter((tpl) => galleryMatches(tpl, "personal"))).toEqual([starters[4]]);
    expect(templates.filter((tpl) => galleryMatches(tpl, "space", "notes"))).toEqual([custom]);
    expect(templates.filter((tpl) => galleryMatches(tpl, "builtin"))).toEqual(starters);
    expect(templates.filter((tpl) => galleryMatches(tpl, "all", "missing"))).toEqual([]);
  });

  it("renders all seven starters and the readable space card, with no action before selection", () => {
    const html = render(<TemplateGallery account="alice" onClose={() => {}} />);
    expect(html.match(/data-gallery-card=/g)).toHaveLength(8);
    expect(html).toContain("Lab notes");
    expect(html).not.toContain("data-gallery-use");
    for (const locale of LOCALES) expect(tIn(locale, "gallery.rows", { count: 3 })).toContain("3");
  });

  it("reopens the original preview with its row counts and a fixed destination for an exact retry", () => {
    startGallery("alice", input);
    const html = render(<TemplateGallery account="alice" workspaceId={space.id} onClose={() => {}} />, [space, other]);
    expect(html).toContain('data-gallery-details="builtin:project"');
    expect(html).toContain("3 rows");
    expect(html).toContain(t("gallery.retry"));
    expect(html).toMatch(/<option value="team" selected/);
    expect(html).toMatch(/<select[^>]+disabled/);
  });

  it("keeps a pending root copy in its original space when opening the gallery in another space", () => {
    const first = startGallery("alice", input);
    const html = render(<TemplateGallery account="alice" workspaceId={other.id} onClose={() => {}} />, [space, other]);
    expect(html).toMatch(/<option value="other" selected/);
    expect(html).not.toMatch(/<select[^>]+disabled/);
    expect(html).not.toContain("data-gallery-details");
    const second = startGallery("alice", { ...input, workspaceId: other.id });
    expect(second.key).not.toBe(first.key);
    forgetGallery("alice", second);
    expect(pendingGallery("alice", input)).toEqual(first);
  });

  it("restores a pending subpage only under the matching parent and space", () => {
    const attempt = startGallery("alice", childTarget);
    const open = (id: string, workspaceId: string) =>
      render(<TemplateGallery account="alice" workspaceId={workspaceId} parent={{ id, title: "Parent", breadcrumb: [] }} onClose={() => {}} />, [space, other]);
    expect(open(page.id, space.id)).toContain(t("gallery.retry"));
    expect(open("sibling", space.id)).not.toContain("data-gallery-details");
    expect(open(page.id, other.id)).not.toContain("data-gallery-details");
    expect(startGallery("alice", siblingTarget).key).not.toBe(attempt.key);
  });

  it("can finish an older top-level receipt from its original space only", () => {
    const name = "nibloft-gallery:" + JSON.stringify(["alice", null]);
    const saved = { key: crypto.randomUUID(), body: input, started: Date.now() };
    const storage = new Map([[name, JSON.stringify(saved)]]);
    vi.stubGlobal("sessionStorage", { getItem: (key: string) => storage.get(key), removeItem: (key: string) => storage.delete(key) });
    expect(pendingGallery("alice", { workspaceId: other.id })).toBeUndefined();
    expect(pendingGallery("alice", input)).toEqual(saved);
    forgetGallery("alice", saved);
    expect(storage.has(name)).toBe(false);
  });

  it("omits a template above a subpage destination while keeping the built-in cards", () => {
    const html = render(
      <TemplateGallery
        account="alice"
        workspaceId={space.id}
        parent={{ id: page.id, title: page.title, breadcrumb: [{ id: custom.id }] }}
        onClose={() => {}}
      />,
    );
    expect(html.match(/data-gallery-card=/g)).toHaveLength(starters.length);
    expect(html).not.toContain("Lab notes");
  });

  it("never substitutes a remaining writable space for a lost one or enables a read-only destination", () => {
    startGallery("alice", input);
    const lost = render(<TemplateGallery account="alice" workspaceId={space.id} onClose={() => {}} />, [other]);
    expect(lost).toContain(t("gallery.stale"));
    expect(lost).toMatch(/<button[^>]+ disabled=[^>]+data-gallery-use/);
    expect(lost).not.toMatch(/<option value="other" selected/);
    const readOnly = render(<TemplateGallery account="alice" workspaceId={space.id} onClose={() => {}} />, [{ ...space, role: "viewer" }]);
    expect(readOnly).not.toContain('value="team"');
    expect(readOnly).toMatch(/<button[^>]+ disabled=[^>]+data-gallery-use/);
  });
});

describe("creation entry points", () => {
  it("opens the web gallery from the palette without dispatching generic page creation", async () => {
    const gallery = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    function Host() {
      return useAppActions({ capture: vi.fn(), newSpace: vi.fn(), hasSync: false, gallery });
    }
    render(<Host />);
    const item = palette.actions.find((a) => a.id === "gallery")!;
    expect(item.section).toBe("create");
    await item.run();
    expect(gallery).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(palette.actions.some((a) => a.id === "page.new")).toBe(true);
    for (const role of ["viewer", "commenter"] as const) {
      render(<Host />, [{ ...space, role }]);
      expect(palette.actions.some((a) => a.id === "gallery")).toBe(false);
    }
    palette.role = "guest";
    render(<Host />);
    expect(palette.actions.some((a) => a.id === "gallery")).toBe(false);
  });

  it("requires a member or admin and a shared writable space for a root", () => {
    expect([canBrowse(), canBrowse("guest"), canBrowse("member"), canBrowse("admin")]).toEqual([false, false, true, true]);
    expect(writableSpace({ ...space, kind: "account", role: "owner" })).toBe(false);
    expect(writableSpace({ ...space, role: "owner" })).toBe(true);
    expect(writableSpace(space)).toBe(true);
    expect(render(<TemplateGallery account="alice" onClose={() => {}} />, [])).toContain(t("gallery.noSpace"));
  });

  it("accepts a synced blank document even with no custom templates, excluding its own source tree", () => {
    expect(galleryCandidate(page, true)).toBe(true);
    expect(availableTemplates(starters, page)).toEqual(starters);
    expect(availableTemplates(templates, { ...page, breadcrumb: [{ ...page, id: custom.id }] })).toEqual(starters);
    expect(availableTemplates(templates, { ...page, id: custom.id })).toEqual(starters);
    expect(galleryCandidate(page, false)).toBe(false);
    for (const change of [
      { locked: true },
      { template: true },
      { home: true },
      { pageType: "file" },
      { role: "viewer" },
      { kind: "row" },
      { kind: "database" },
    ] as const)
      expect(galleryCandidate({ ...page, ...change }, true)).toBe(false);
    const paragraph = { type: { name: "paragraph" }, childCount: 0 };
    expect(blankDocument({ childCount: 0, firstChild: null })).toBe(true);
    expect(blankDocument({ childCount: 1, firstChild: paragraph })).toBe(true);
    expect(blankDocument({ childCount: 2, firstChild: paragraph })).toBe(false);
    expect(blankDocument({ childCount: 1, firstChild: { ...paragraph, childCount: 1 } })).toBe(false);
    expect(blankDocument({ childCount: 1, firstChild: { ...paragraph, type: { name: "heading" } } })).toBe(false);
  });

  it.each([
    { name: "direct share beneath someone else's Home or Inbox", direct: true, eligible: false },
    { name: "ordinary direct share", direct: true, eligible: true },
    { name: "blank subpage under a row", direct: false, eligible: true },
  ])("uses the server decision for entry and Apply for $name", ({ direct, eligible }) => {
    const target = { ...page, parentId: direct ? "hidden" : "row" };
    const qc = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false } } });
    qc.setQueryData(["workspaces"], direct ? [] : [space]);
    qc.setQueryData(["shared"], direct ? [target] : []);
    qc.setQueryData(["pages", space.id], []);
    qc.setQueryData(["gallery-destination", target.id, "alice", target.workspaceId, target.parentId, target.role], { eligible });
    qc.setQueryData(["gallery", "alice", "en"], { templates, locale: "en" });
    startGallery("alice", { id: starters[0].id, pageId: target.id, locale: "en" });
    function Entry() {
      const result = usePageGallery(target, true);
      return (
        <>
          {result.eligible && <button data-open-gallery />}
          <TemplateGallery account="alice" destination={{ page: target, eligible: result.eligible }} onClose={() => {}} />
        </>
      );
    }
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <QueryClientProvider client={qc}>
          <Entry />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html.includes("data-open-gallery")).toBe(eligible);
    expect(html).toContain("data-gallery-use");
    expect(/<button[^>]+ disabled=[^>]+data-gallery-use/.test(html)).toBe(!eligible);
  });

  it("fails closed without a current decision for this destination and editor", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false } } });
    const queryKey = ["gallery-destination", page.id, "alice", page.workspaceId, page.parentId, page.role];
    qc.setQueryData(queryKey, { eligible: true });
    function Entry({ target, blank }: { target: PageDetail; blank: boolean }) {
      return usePageGallery(target, blank).eligible ? t("gallery.browse") : null;
    }
    const entry = (target: PageDetail, blank = true) =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <Entry target={target} blank={blank} />
        </QueryClientProvider>,
      );
    expect(entry(page)).toBe(t("gallery.browse"));
    expect(entry(page, false)).toBe("");
    expect(entry({ ...page, id: "another" })).toBe("");
    expect(entry({ ...page, parentId: "new-parent" })).toBe("");
    expect(entry({ ...page, workspaceId: "other" })).toBe("");
    expect(entry({ ...page, role: "viewer" })).toBe("");
    palette.role = "guest";
    expect(entry(page)).toBe("");
    palette.role = "member";
    const refresh = qc.fetchQuery({
      queryKey,
      queryFn: async () => {
        throw new ApiError(404, "not_found", "");
      },
    });
    expect(entry(page)).toBe("");
    await expect(refresh).rejects.toMatchObject({ status: 404 });
    expect(entry(page)).toBe("");
  });

  it("keeps the original page fixed and disables use when it becomes locked", () => {
    startGallery("alice", { id: custom.id, pageId: page.id, locale: "de" });
    const html = render(<TemplateGallery account="alice" destination={{ page: { ...page, locked: true }, eligible: false }} onClose={() => {}} />);
    expect(html).toContain(t("error.pageLocked"));
    expect(html).toContain(t("gallery.spaceHelp"));
    expect(html).not.toContain("data-gallery-space");
    expect(html).toMatch(/<button[^>]+ disabled=[^>]+data-gallery-use/);
  });
});

describe("copy receipts and account changes", () => {
  it("keeps the same UUID and bytes after double submission, a lost response and a language change", async () => {
    const signal = new AbortController().signal;
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("disconnected"))
      .mockResolvedValueOnce(Response.json({ pageId: "new" }));
    vi.stubGlobal("fetch", fetch);
    const first = startGallery("alice", input);
    expect(first.key).toMatch(/^[a-f0-9-]{36}$/);
    expect(startGallery("alice", input)).toEqual(first);
    await expect(applyGallery(first, signal)).rejects.toMatchObject({ status: 0 });
    expect(pendingGallery("bob", input)).toBeUndefined();
    expect(pendingGallery("alice", { pageId: page.id })).toBeUndefined();
    const retry = startGallery("alice", { ...input, locale: "it" });
    expect(retry).toEqual(first);
    await expect(applyGallery(retry, signal)).resolves.toBe("new");
    for (const [path, options] of fetch.mock.calls) {
      expect(path).toBe("/api/gallery/use");
      expect(options.headers["Idempotency-Key"]).toBe(first.key);
      expect(options.body).toBe(JSON.stringify(input));
    }
    forgetGallery("alice", retry);
    expect(startGallery("alice", input).key).not.toBe(first.key);
  });

  it("replays a loading editor with its original page, locale and receipt, rejecting a different target response", async () => {
    const body = { id: custom.id, pageId: page.id, locale: "es" as const };
    const signal = new AbortController().signal;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: "document_loading" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ pageId: "other" }))
      .mockResolvedValueOnce(Response.json({ pageId: page.id }));
    vi.stubGlobal("fetch", fetch);
    const action = startGallery("alice", body);
    await expect(applyGallery(action, signal)).rejects.toMatchObject({ code: "document_loading" });
    expect(pendingGallery("alice", input)).toBeUndefined();
    const retry = pendingGallery("alice", { pageId: page.id })!;
    await expect(applyGallery(retry, signal)).rejects.toThrow(t("gallery.uncertain"));
    await expect(applyGallery(retry, signal)).resolves.toBe(page.id);
    for (const [, options] of fetch.mock.calls) {
      expect(options.headers["Idempotency-Key"]).toBe(action.key);
      expect(options.body).toBe(JSON.stringify(body));
    }
  });

  it("offers exact retry for uncertain results and a loading room, with specific errors for refusals", () => {
    for (const status of [0, 408, 502]) expect(galleryError(new ApiError(status, "error", "")).retry).toBe(true);
    expect(galleryError(new ApiError(409, "document_loading", ""))).toEqual({ retry: true, message: t("contentAdmin.documentLoading") });
    expect(galleryError(new ApiError(409, "page_not_empty", ""))).toEqual({ retry: false, message: t("gallery.notEmpty") });
    expect(galleryError(new ApiError(423, "locked", ""))).toEqual({ retry: false, message: t("error.pageLocked") });
    expect(galleryError(new ApiError(404, "not_found", ""))).toEqual({ retry: false, message: t("gallery.unavailable") });
    expect(galleryError(new ApiError(409, "idempotency_key_reused", "")).message).toBe(t("gallery.conflict"));
  });

  it("rejects a different live account, a closed dialog or a session change before returning a navigation target", async () => {
    const controller = new AbortController();
    const me = (id: string) => Response.json({ user: { id, role: "member" } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(me("bob")).mockResolvedValueOnce(me("alice")).mockResolvedValueOnce(me("alice")));
    const send = vi.fn();
    await expect(galleryRequest("alice", () => true, controller.signal, send)).rejects.toMatchObject({ status: 403 });
    expect(send).not.toHaveBeenCalled();
    let active = true;
    await expect(
      galleryRequest(
        "alice",
        () => active,
        controller.signal,
        async () => {
          active = false;
          return "wrong";
        },
      ),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      galleryRequest(
        "alice",
        () => true,
        controller.signal,
        async () => {
          controller.abort();
          return "closed";
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
