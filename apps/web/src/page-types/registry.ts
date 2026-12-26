import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import type { PageDetail, PageSummary } from "@nibloft/shared";
import { code, screen } from "../lib/screens";

export interface SurfaceProps {
  page: PageDetail;
}

export interface PublicSurfaceProps {
  page: PageSummary;
  token: string;
  body: unknown;
}

export interface PublicFileBody {
  pageType: "file";
  filename: string;
  mimeType: string;
  size: number;
  pageCount?: number;
  url: string;
}

const parts = new Map<string, ReturnType<typeof code<{ default: ComponentType<SurfaceProps> }>>>([
  ["file", code(() => import("./FileSurface"))],
  ["notebook", code(() => import("./NotebookSurface"))],
  ["whiteboard", code(() => import("./WhiteboardSurface"))],
]);

export const surfaces: ReadonlyMap<string, ComponentType<SurfaceProps>> = new Map([...parts].map(([type, part]) => [type, screen(part, (m) => m.default)]));

/** Loads the code of a type's body before the page is opened. Never fails (lib/screens.ts). */
export const preloadSurface = (type: string | null | undefined) => parts.get(type ?? "")?.preload();

export const publicSurfaces: ReadonlyMap<string, LazyExoticComponent<ComponentType<PublicSurfaceProps>>> = new Map([
  ["file", lazy(() => import("./PublicFileSurface"))],
  ["notebook", lazy(() => import("./PublicNotebookSurface"))],
  ["whiteboard", lazy(() => import("./PublicWhiteboardSurface"))],
]);
