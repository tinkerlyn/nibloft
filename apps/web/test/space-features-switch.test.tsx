// The settings of a space, drawn and used: who asks for the switches, and what a switch makes the app read again.
import type { SpaceFeatureInfo, WorkspaceSummary } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { featureOn, setSpaceFeatures } from "../src/lib/features";
import { spaceFeatures } from "../src/lib/screens";
import { WorkspacePage } from "../src/pages/WorkspacePage";
import type { TinyNode } from "./tinyDom";

const { asked, server } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { asked: [] as string[], server: { role: "owner", enabled: true } };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { method = "GET", body }: { method?: string; body?: { enabled: boolean } } = {}) => {
    asked.push(`${method} ${path}`);
    if (method === "PATCH") server.enabled = body!.enabled;
    const space = { id: "a", name: "A", icon: null, kind: "shared", role: server.role, features: server.enabled ? ["probe"] : undefined } as WorkspaceSummary;
    const probe = { id: "probe", name: "Probe", description: "", enabled: server.enabled, allowed: true, settings: [], values: {} } as SpaceFeatureInfo;
    if (path === "/workspaces") return { workspaces: [space] };
    if (path.startsWith("/workspaces/a/features")) return { features: [probe] };
    if (path === "/workspaces/a/members") return { members: [], groups: [] };
    return { users: [], groups: [] };
  },
}));
vi.mock("../src/lib/session", async (original) => ({
  ...(await original<object>()),
  useSession: () => ({ user: { id: "alice", name: "Alice", role: "member" } }),
}));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useWorkspacePolicy: () => {} }));
vi.mock("../src/team-workspaces/queries", async (original) => ({
  ...(await original<object>()),
  useTeamSessionScope: () => "",
  useGrantDirectory: () => ({ loading: false }),
}));
vi.mock("../src/components/IconPicker", () => ({ IconPicker: () => null }));
vi.mock("../src/components/PersonChooser", () => ({ PersonChooser: () => null, pickedGroup: () => null }));
vi.mock("../src/components/YourStorage", () => ({ YourStorage: () => null }));
vi.mock("../src/pages/HistoryRetentionSettings", () => ({ HistoryRetentionSettings: () => null }));

let root: Root;
let shown: TinyNode;
let client: QueryClient;
beforeEach(async () => {
  asked.length = 0;
  Object.assign(server, { role: "owner", enabled: true });
  setSpaceFeatures([]);
  await spaceFeatures.preload();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 30)));
const draw = async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/workspace/a"]}>
          <Routes>
            <Route path="/workspace/:id" element={<WorkspacePage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
};
const reads = (path: string) => asked.filter((line) => line === `GET ${path}`).length;

it("a switch is known to the whole app at once: the list of spaces is read again", async () => {
  await draw();
  expect([reads("/workspaces"), reads("/workspaces/a/features"), featureOn("probe", "a")]).toEqual([1, 1, true]);
  const propsOf = (node: TinyNode) =>
    (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as { role?: string; onChange: (event: unknown) => void };
  const props = shown
    .all()
    .map(propsOf)
    .find(({ role }) => role === "switch")!;
  await act(async () => props.onChange({ target: { checked: false } }));
  await settle();
  expect(asked).toContain("PATCH /workspaces/a/features/probe");
  expect([reads("/workspaces"), reads("/workspaces/a/features"), featureOn("probe", "a")]).toEqual([2, 2, false]);
});

it("only owners ask for the switches", async () => {
  server.role = "editor";
  await draw();
  expect([reads("/workspaces"), reads("/workspaces/a/features")]).toEqual([1, 0]);
});
