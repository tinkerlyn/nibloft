import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import type { PageDetail, PageSummary } from "@nibloft/shared";
import { code } from "../lib/screens";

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

export type SurfaceCode = ReturnType<typeof code<{ default: ComponentType<SurfaceProps> }>>;

export const surfaces: ReadonlyMap<string, SurfaceCode> = new Map<string, SurfaceCode>([
  ["file", code(() => import("./FileSurface"))],
  ["notebook", code(() => import("./NotebookSurface"))],
  ["whiteboard", code(() => import("./WhiteboardSurface"))],
]);

/** Loads the code of a type's body before the page is opened. Never fails (lib/screens.ts). */
export const preloadSurface = (type: string | null | undefined) => surfaces.get(type ?? "")?.preload();

export const publicSurfaces: ReadonlyMap<string, LazyExoticComponent<ComponentType<PublicSurfaceProps>>> = new Map([
  ["file", lazy(() => import("./PublicFileSurface"))],
  ["notebook", lazy(() => import("./PublicNotebookSurface"))],
  ["whiteboard", lazy(() => import("./PublicWhiteboardSurface"))],
]);
