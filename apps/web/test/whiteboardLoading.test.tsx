import { t, type PageDetail } from "@nibloft/shared";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import NotebookSurface from "../src/page-types/NotebookSurface";
import WhiteboardSurface from "../src/page-types/WhiteboardSurface";

const status = { state: "syncing", pending: 0, canEdit: true };
const store = { isReady: () => false, getStatus: () => status, subscribeStatus: () => () => {}, getRecovery: () => [] };
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "ann" } }) }));
vi.mock("../src/surface/store", () => ({ useSurfaceStatus: () => status }));
vi.mock("../src/surface/sync/useSurfaceStore", () => ({ useSurfaceStore: () => store }));
vi.mock("../src/surface/notebook/NotebookSurface", () => ({ default: () => null }));
vi.mock("../src/surface/whiteboard/WhiteboardSurface", () => ({ default: () => null }));
vi.mock("../src/page-types/SurfaceFrame", () => ({ SurfaceFrame: ({ children }: { children: ReactNode }) => children }));

it("says which kind of page is being opened while its content is on its way", () => {
  const page = { id: "p", workspaceId: "w", role: "editor", locked: false } as PageDetail;
  expect(renderToStaticMarkup(<NotebookSurface page={page} />)).toContain(t("notebook.loading"));
  const board = renderToStaticMarkup(<WhiteboardSurface page={page} />);
  expect(board).toContain(t("whiteboard.loading"));
  expect(board).not.toContain(t("notebook.loading"));
});
