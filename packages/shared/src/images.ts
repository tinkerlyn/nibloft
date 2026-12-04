/**
 * Attached images come in smaller, compressed copies (`/api/attachments/<id>?w=640`): the widths they are made at.
 * A width in between is rounded up to the next one, so that a few copies serve every screen.
 */
export const IMAGE_WIDTHS = [320, 640, 1280, 1920] as const;

/** Attached files the server can resize: its own links, signed in or through a public link. */
const RESIZABLE_URL = /^\/api\/(?:public\/[^/?#]+\/)?attachments\/[A-Za-z0-9-]+$/;

/**
 * `srcset` for an image the server can resize, so that the browser loads the copy that fits where the image is shown
 * (with `sizes`) instead of the original; undefined for any other image (links to other sites, gradients, uploads in
 * progress).
 */
export function imageSrcSet(src: string): string | undefined {
  if (!RESIZABLE_URL.test(src)) return undefined;
  return IMAGE_WIDTHS.map((w) => `${src}?w=${w} ${w}w`).join(", ");
}
