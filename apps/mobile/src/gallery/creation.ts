import {
  GALLERY_BLUEPRINT_VERSION,
  mobileGalleryCommandSchema,
  type MobileCatalogEntry,
  type MobileDiscovery,
  type MobileGalleryCommand,
} from "../reuse/contracts";
import type { Entry } from "../sync/outbox";
import type { CatalogState, CommandContext, SpaceFrame } from "../sync/types";

export function supportsGallery(commands: MobileDiscovery["operations"]["commands"], nested = false) {
  return commands?.galleryCreate === true && commands.galleryBlueprintVersion === GALLERY_BLUEPRINT_VERSION &&
    (!nested || commands.galleryPlacement === true);
}

export function galleryDestination(frame?: MobileCatalogEntry): frame is SpaceFrame {
  return frame?.type === "space" && frame.kind === "shared" && (frame.role === "owner" || frame.role === "editor");
}

// A gallery intent has no editable projection or dependencies. Never rebase it,
// including after a clock correction or after a new device sign-in.
export function galleryEnvelope(entry: Entry) {
  const parsed = mobileGalleryCommandSchema.safeParse(entry.command);
  if (!parsed.success) return;
  const command = parsed.data;
  if (command.id !== entry.id || command.id === command.payload.id || command.dependsOn.length || Object.keys(command.base).length) return;
  if (entry.state === "queued" && !entry.wire_command) return command;
  const wire = mobileGalleryCommandSchema.safeParse(entry.wire_command);
  if (wire.success && JSON.stringify(wire.data) === JSON.stringify(command)) return wire.data;
}

export type GalleryPlacement = { workspaceId: string; parentId: string | null };
export type GallerySelection = Pick<MobileGalleryCommand["payload"], "id" | "workspaceId" | "locale" | "parentId"> & { templateId: string };
export type GalleryStatus = {
  command: MobileGalleryCommand;
  state: Entry["state"];
  reason: string | null;
  openId?: string;
  pendingId?: string;
};
export type GallerySnapshot = CommandContext & { spaces: SpaceFrame[]; status?: GalleryStatus };

export function gallerySnapshot(catalog: CatalogState, frames: MobileCatalogEntry[], entries: Entry[]): GallerySnapshot {
  const {
    session,
    watermark: { incarnation: generation },
  } = catalog;
  const spaces = frames.filter(galleryDestination).sort((a, b) => a.order - b.order);
  const entry = entries.find(({ command }) => command.type === "gallery.create");
  if (!entry || entry.command.type !== "gallery.create") return { session, generation, spaces };
  const { command, state, receipt, reason } = entry;
  const { id, workspaceId, parentId } = command.payload;
  // receipt_visible clears on the first catalog commit following the reply.
  const confirmed =
    state === "applied" &&
    !entry.receipt_visible &&
    entry.session === session &&
    entry.generation === generation &&
    galleryEnvelope(entry) &&
    receipt?.outcome === "applied" &&
    receipt.id === entry.id &&
    receipt.target.id === id &&
    !Object.keys(receipt.target.fields).length &&
    spaces.some((space) => space.id === workspaceId) &&
    frames.some((page) => page.type === "page" && page.id === id && page.workspaceId === workspaceId && page.parentId === (parentId ?? null) && page.kind === "page");
  const pending = (state === "queued" || state === "sent") && entry.session === session && entry.generation === generation &&
    galleryEnvelope(entry) && spaces.some((space) => space.id === workspaceId);
  return { session, generation, spaces, status: { command, state, reason,
    ...(confirmed && { openId: id }), ...(pending && { pendingId: id }) } };
}
