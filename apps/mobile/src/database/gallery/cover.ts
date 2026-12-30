import * as Y from "yjs";
import { attachmentIdOf } from "../../document/read/model";
import { DOCUMENT_FIELD } from "../../reuse/document";
import { pageTypeGlyph } from "../../design/tokens";
import { coverSchema } from "../../reuse/covers";
import type { DatabaseRow } from "../../reuse/database";
import { coverGradients } from "../../page-actions/covers";

export function galleryCover(cover: DatabaseRow["cover"]) {
  const value = coverSchema.safeParse(cover).data;
  if (value?.startsWith("gradient:")) return { gradient: coverGradients[value.slice(9) as keyof typeof coverGradients] };
  if (value?.startsWith("/api/attachments/")) return { attachment: value.slice("/api/attachments/".length) };
  // Linked photos are external, even on a connected device.
  return {};
}

// Only relative attachment sources belong to this account. The document
// reader also supports absolute URLs, which a gallery must never resolve.
export function firstEmbeddedImage(bytes: Uint8Array): string | undefined {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, bytes);
    // Walk in document order without building the entire reader block tree.
    const images = doc.getXmlFragment(DOCUMENT_FIELD).createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === "image");
    for (const image of images) {
      const src = image instanceof Y.XmlElement && image.getAttribute("src");
      if (typeof src !== "string" || !src.startsWith("/")) continue;
      const id = attachmentIdOf(src);
      if (id) return id;
    }
  } catch {
    return undefined;
  } finally {
    doc.destroy();
  }
}

export function galleryIcon({ icon, pageType }: Pick<DatabaseRow, "icon" | "pageType">) {
  const type = pageType ?? "document";
  if (type === "document" && typeof icon === "string" && icon && !/^(custom|icon):/.test(icon) && !icon.startsWith("/") && !icon.includes("://"))
    return { emoji: icon };
  const glyph = Object.hasOwn(pageTypeGlyph, type) ? pageTypeGlyph[type as keyof typeof pageTypeGlyph] : pageTypeGlyph.unknown;
  return { symbol: glyph.sfSymbol };
}

// CSS object-fit: cover with horizontal centering and the row's vertical focal point. A card's picture is 16:9.
export function coverFrame(width: number, image: { width: number; height: number }, position: number, height = (width * 9) / 16) {
  const ratio = Math.max(width / image.width, height / image.height);
  const x = width - image.width * ratio;
  const y = height - image.height * ratio;
  const fraction = Number.isFinite(position) ? Math.min(100, Math.max(0, position)) / 100 : 0.5;
  return { width: image.width * ratio, height: image.height * ratio, left: x / 2, top: y * fraction };
}
