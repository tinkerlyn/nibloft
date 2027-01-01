// The GitHub repositories of a space, in its settings: connecting one, what is said about its token, and disconnecting.
import { t, type SpaceFeatureInfo } from "@nibloft/shared";
import type { GitHubConnection } from "@nibloft/shared/github";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { GitHubTokens } from "../src/components/GitHubTokens";
import { SpaceFeatures } from "../src/components/SpaceFeatures";
import { ApiError } from "../src/lib/api";
import type { TinyNode } from "./tinyDom";

const { asked, server } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return {
    asked: [] as [string, unknown?][],
    server: { connections: [] as unknown[], projects: [] as unknown[], tokens: [] as unknown[], refuse: undefined as unknown },
  };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) => {
    asked.push(method === "GET" ? [`GET ${path}`] : [`${method} ${path}`, body]);
    if (method !== "GET" && server.refuse) throw server.refuse;
    if (path.startsWith("/auth/me/github-tokens")) return { tokens: method === "GET" ? server.tokens : [] };
    if (path.endsWith("/github/projects")) return { projects: server.projects };
    return path.includes("github") ? { connections: server.connections } : { trackers: [] };
  },
}));

const DAY = 86_400_000;
const FEATURE = "/features/product_management";
type Details = NonNullable<GitHubConnection["details"]>;
const connection = (more: Partial<Details> = {}): GitHubConnection => ({
  id: "one",
  repository: "acme/website",
  details: {
    ...{ private: true, titles: true, problem: null, nextAt: null, askedAt: "2027-01-10T10:00:00Z", answeredAt: "2027-01-10T10:00:00Z", projects: [] },
    token: { owner: "Anna", isOwn: true, expiresAt: new Date(Date.now() + 90 * DAY).toISOString() },
    ...more,
  },
});
const feature = { id: "product_management", name: "Product management", description: "", enabled: true, allowed: true, settings: [], values: {} };

beforeAll(() => Promise.all([import("../src/trackers/Trackers"), import("../src/trackers/GitHub")]));
let root: Root;
let shown: TinyNode;
beforeEach(() => {
  asked.length = 0;
  Object.assign(server, { connections: [connection()], projects: [], tokens: [], refuse: undefined });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));
async function draw(features: Partial<SpaceFeatureInfo> = {}) {
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <SpaceFeatures workspaceId="a" features={[{ ...feature, ...features } as SpaceFeatureInfo]} />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const text = () => shown.textContent;

it("loads nothing of it while the feature is off or forbidden", async () => {
  await draw({ enabled: false });
  await draw({ allowed: false });
  expect(asked).toEqual([]);
});

it("says whose token it is and until when, and warns before the end and when it stopped", async () => {
  await draw();
  expect(text()).toContain("acme/website");
  expect(text()).toContain("Anna");
  expect(text()).toContain(t("github.visible"));
  expect(text()).not.toContain(t("github.endsSoon"));
  await act(async () => root.unmount());

  root = createRoot(shown as unknown as Element);
  server.connections = [connection({ token: { owner: "Anna", isOwn: true, expiresAt: new Date(Date.now() + 5 * DAY).toISOString() }, titles: false })];
  await draw();
  expect(text()).toContain(t("github.endsSoon"));
  expect(text()).not.toContain(t("github.visible"));
  await act(async () => root.unmount());

  root = createRoot(shown as unknown as Element);
  server.connections = [connection({ problem: "token", nextAt: "2027-01-11T10:00:00Z" })];
  await draw();
  expect(text()).toContain(t("github.problem.token"));
  expect(text()).toContain(t("github.linksKeep"));
});

it("says while it waits for GitHub's first answer, and that there is no repository", async () => {
  server.connections = [connection({ askedAt: null, answeredAt: null })];
  await draw();
  expect(text()).toContain(t("github.first"));
  await act(async () => root.unmount());
  root = createRoot(shown as unknown as Element);
  server.connections = [];
  await draw();
  expect(text()).toContain(t("github.empty"));
  // Nothing goes on asking once nothing is waited for.
  expect(asked.filter(([what]) => what === `GET ${FEATURE}/spaces/a/github`)).toHaveLength(2);
});

type Props = { onClick: () => void; onChange: (event: unknown) => void; onSubmit: (event: unknown) => void; type?: string; disabled?: boolean };
const all = (name: string) =>
  shown
    .all()
    .filter((node) => node.nodeName.toLowerCase() === name)
    .map((node) => ({ node, props: (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as Props }));
const click = async (label: string) => {
  await act(async () =>
    all("button")
      .find(({ node }) => node.textContent === label)!
      .props.onClick(),
  );
  await settle();
};

it("disconnects after asking only", async () => {
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await draw();
  await click(t("github.disconnect"));
  expect(confirm).toHaveBeenCalledWith(t("github.confirmDisconnect", { repository: "acme/website" }));
  expect(asked.some(([what]) => what.startsWith("DELETE"))).toBe(false);
  confirm.mockReturnValue(true);
  server.connections = [];
  await click(t("github.disconnect"));
  expect(asked.at(-1)).toEqual([`DELETE ${FEATURE}/github/one`, undefined]);
  expect(text()).toContain(t("github.empty"));
});

it("says why the server refused", async () => {
  vi.stubGlobal("confirm", () => true);
  server.refuse = new ApiError(404, "not_found", "Not found.");
  await draw();
  await click(t("github.disconnect"));
  expect(text()).toContain("Not found.");
});

it("changes what links show, and keeps the choice the server answers with", async () => {
  await draw();
  server.connections = [connection({ titles: false })];
  const box = all("input")
    .filter(({ props }) => props.type === "checkbox")
    .at(-1)!;
  await act(async () => box.props.onChange({ target: { checked: true } }));
  await settle();
  expect(asked.at(-1)).toEqual([`PATCH ${FEATURE}/github/one`, { titles: false }]);
  expect(text()).not.toContain(t("github.visible"));
});

it("says why somebody else's hidden titles can't be shown, and lets every owner hide them", async () => {
  const token = { owner: "Ada", isOwn: false, expiresAt: null };
  const box = () =>
    all("input")
      .filter(({ props }) => props.type === "checkbox")
      .at(-1)!.props;
  server.connections = [connection({ token, titles: false })];
  await draw();
  expect(box().disabled).toBe(true);
  expect(text()).toContain(t("github.titlesLocked"));
  await act(async () => root.unmount());
  root = createRoot(shown as unknown as Element);
  server.connections = [connection({ token, titles: true })];
  await draw();
  expect(box().disabled).toBe(false);
  expect(text()).not.toContain(t("github.titlesLocked"));
});

const statuses = [
  { id: "doing", name: "In progress", color: "blue", group: "in_progress" },
  { id: "done", name: "Done", color: "green", group: "done" },
];
const choices = [
  { id: "web", title: "Website", key: "WEB", statuses },
  { id: "app", title: "App", key: "APP", statuses },
  { id: "old", title: "", key: null, statuses: [] },
];
const choose = async (label: string, value: string) => {
  const list = all("select").find(
    ({ node, props }) => (props as unknown as Record<string, string>)["aria-label"] === label || node.parentNode?.textContent.startsWith(label),
  )!;
  await act(async () => list.props.onChange({ target: { value } }));
  await settle();
};
const put = (id: string) => `PUT ${FEATURE}/github/one/projects/${id}`;

it("lists the projects whose keys count, with what a pull request does to the status", async () => {
  server.projects = choices;
  await draw();
  expect(text()).toContain(t("github.projects.none"));
  expect(text()).toContain(t("github.projects.help"));
  server.connections = [connection({ projects: [{ id: "web", title: "Website", key: "WEB", opened: null, merged: null }] })];
  await choose(t("github.projects.add"), "web");
  expect(asked.at(-1)).toEqual([put("web"), { opened: null, merged: null }]);
  expect(text()).not.toContain(t("github.projects.none"));
  // What is listed isn't offered again.
  const offered = all("select").at(-1)!.node.textContent;
  expect(offered).toBe(`${t("github.projects.add")}App · APP${t("common.untitled")}`);
  server.connections = [connection({ projects: [{ id: "web", title: "Website", key: "WEB", opened: null, merged: "done" }] })];
  await choose(t("github.merged"), "done");
  expect(asked.at(-1)).toEqual([put("web"), { opened: null, merged: "done" }]);
  await choose(t("github.opened"), "doing");
  expect(asked.at(-1)).toEqual([put("web"), { opened: "doing", merged: "done" }]);
  await choose(t("github.merged"), "");
  expect(asked.at(-1)).toEqual([put("web"), { opened: null, merged: null }]);
  server.connections = [connection()];
  await act(async () =>
    all("button")
      .find(({ props }) => (props as unknown as Record<string, string>)["aria-label"] === t("github.projects.remove", { name: "Website" }))!
      .props.onClick(),
  );
  await settle();
  expect(asked.at(-1)).toEqual([`DELETE ${FEATURE}/github/one/projects/web`, undefined]);
  expect(text()).toContain(t("github.projects.none"));
});

it("says when a project has no key, a status is gone, or the space has no projects", async () => {
  await draw();
  expect(text()).toContain(t("github.projects.missing"));
  await act(async () => root.unmount());
  root = createRoot(shown as unknown as Element);
  server.projects = choices;
  server.connections = [connection({ projects: [{ id: "old", title: "", key: null, opened: null, merged: "deleted" }] })];
  await draw();
  expect(text()).toContain(t("github.projects.noKey"));
  expect(text()).toContain(t("github.statusGone"));
  server.refuse = new ApiError(400, "github_status", "Not that status.");
  await choose(t("github.opened"), "");
  expect(text()).toContain("Not that status.");
});

it("somebody's account lists the tokens they entered, and deletes one after asking", async () => {
  const show = async () => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <GitHubTokens />
        </QueryClientProvider>,
      ),
    );
    await settle();
  };
  await show();
  expect(text()).toBe("");
  await act(async () => root.unmount());
  root = createRoot(shown as unknown as Element);
  server.tokens = [{ connectionId: "one", repository: "acme/website", space: "Web" }];
  await show();
  expect(text()).toContain("acme/website");
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  await click(t("github.own.delete"));
  expect(confirm).toHaveBeenCalledWith(t("github.own.confirm", { repository: "acme/website", space: "Web" }));
  expect(asked.some(([what]) => what.startsWith("DELETE"))).toBe(false);
  confirm.mockReturnValue(true);
  await click(t("github.own.delete"));
  expect(asked.at(-1)).toEqual(["DELETE /auth/me/github-tokens/one", undefined]);
  expect(text()).toBe("");
});
