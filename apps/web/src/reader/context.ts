import { createContext, useContext } from "react";
import type { FileAnnotation, FileInfo, ReaderSettings } from "@nibloft/shared";
import type { PDFDocumentProxy, PDFPageProxy, TextLayer } from "pdfjs-dist";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import type { AnnotationStore, Author } from "./annotations";
import type { Rotation } from "./geometry";
import type { RenderQueue } from "./renderQueue";

export type Tool = "select" | "highlight" | "pen" | "region";

/** What every page of the reader needs, given once by the reader. */
export interface ReaderContextValue {
  attachmentId: string;
  info: FileInfo;
  doc: PDFDocumentProxy;
  getPage: (index: number) => Promise<PDFPageProxy>;
  /** The text of a page (kept once read: "Find" and quotes use it). */
  textContent: (index: number) => Promise<TextContent>;
  /** The text layers drawn now, by page. */
  textLayers: Map<number, TextLayer>;
  queue: RenderQueue;
  rotations: Rotation[];
  me: Author;
  settings: ReaderSettings;
  store: AnnotationStore;
  /** The annotations shown, by page (every page an annotation is on). */
  byPage: Map<number, FileAnnotation[]>;
  /** The annotations that aren't saved (drawn marked as such). */
  unsaved: ReadonlySet<string>;
  tool: Tool;
  /** The annotation shown for a moment (a link to it, a click in the list). */
  flashId: string | null;
  /** The annotation whose popover is open. */
  activeId: string | null;
  /** Matches of "Find" on each page, as [start, end) of the page's text (text.ts); the current one apart. */
  matches: Map<number, [number, number][]>;
  currentMatch: { page: number; index: number } | null;
  /** A page tells where the current match is, once its text is drawn (fractions of the page as shown). */
  onMatchRect: (page: number, rect: [number, number, number, number]) => void;
  /** A page tells that it is drawn (renderScale.ts). */
  onPageDrawn: () => void;
  /** Goes to a place of the document (a link inside the PDF). */
  goTo: (page: number, offset?: number) => void;
}

export const ReaderContext = createContext<ReaderContextValue | null>(null);
export const useReader = () => useContext(ReaderContext)!;
