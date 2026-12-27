import type { ComponentType } from "react";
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

export type PublicSurfaceCode = ReturnType<typeof code<{ default: ComponentType<PublicSurfaceProps> }>>;

export const publicSurfaces: ReadonlyMap<string, PublicSurfaceCode> = new Map<string, PublicSurfaceCode>([
  ["file", code(() => import("./PublicFileSurface"))],
  ["notebook", code(() => import("./PublicNotebookSurface"))],
  ["whiteboard", code(() => import("./PublicWhiteboardSurface"))],
]);
