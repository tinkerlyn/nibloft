import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import type { PageRole } from "../../src/reuse/sharing";
import type { ShareList } from "../../src/sharing/model";
import type { PageFrame } from "../../src/sync/types";

export const fixtureRoles = [
  { fixture: "owner", role: "full", guest: false },
  { fixture: "editor", role: "editor", guest: false },
  { fixture: "commenter", role: "commenter", guest: false },
  { fixture: "viewer", role: "viewer", guest: false },
  { fixture: "guest", role: "viewer", guest: true },
] as const;

export const generation = "a".repeat(32);
export const pageId = "share-page";
export const title = "Cell Biology";
export const frame = (role: PageRole): PageFrame => ({
  type: "page",
  id: pageId,
  workspaceId: "workspace",
  parentId: null,
  title,
  icon: null,
  pageType: null,
  kind: "page",
  role,
  position: 0,
  tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
});
export const sidebar: MobileCatalogEntry = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null };
export const watermark = (frames: MobileCatalogEntry[], seq = "0", incarnation = generation) => ({
  incarnation,
  seq,
  frameCount: frames.length,
  proof: "a".repeat(43),
});
const inheritedFrom = { id: "parent", title: "Study Notes" };
export const shareList: ShareList = {
  groupShares: [
    { groupId: "study", name: "Study Group", memberCount: 6, role: "editor", inheritedFrom: null },
    { groupId: "lab", name: "Lab Partners", memberCount: 3, role: "viewer", inheritedFrom },
  ],
  shares: [
    { userId: "editor", name: "Amara Osei", email: "amara@example.test", role: "editor", guest: false, inheritedFrom: null },
    { userId: "viewer", name: "Sam Rivera", email: "sam@example.test", role: "viewer", guest: false, inheritedFrom },
    { userId: "guest", name: "Morgan Li", email: "morgan@example.test", role: "commenter", guest: true, inheritedFrom: null },
  ],
  pendingGuests: [{ id: "invitation", email: "guest@example.test", role: "viewer", expiresAt: "2030-01-21T12:00:00.000Z" }],
  guestsAllowed: true,
};
export const groups = [
  { id: "study", name: "Study Group", memberCount: 6 },
  { id: "lab", name: "Lab Partners", memberCount: 3 },
  { id: "research", name: "Research Team", memberCount: 4 },
];
