import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import type { PageDetail, PageSummary } from "@nibloft/shared";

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

export const surfaces: ReadonlyMap<string, LazyExoticComponent<ComponentType<SurfaceProps>>> = new Map([
  ["file", lazy(() => import("./FileSurface"))],
  ["notebook", lazy(() => import("./NotebookSurface"))],
  ["whiteboard", lazy(() => import("./WhiteboardSurface"))],
]);

export const publicSurfaces: ReadonlyMap<string, LazyExoticComponent<ComponentType<PublicSurfaceProps>>> = new Map([
  ["file", lazy(() => import("./PublicFileSurface"))],
  ["notebook", lazy(() => import("./PublicNotebookSurface"))],
  ["whiteboard", lazy(() => import("./PublicWhiteboardSurface"))],
]);
