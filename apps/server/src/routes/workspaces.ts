import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import {
  atLeast,
  createWorkspaceInput,
  reorderWorkspacesInput,
  setMemberInput,
  setWorkspaceGroupInput,
  updateWorkspaceInput,
  type TrashedPage,
  type UserDirectoryEntry,
  type WorkspaceRole,
  type WorkspaceGroupMember,
  type WorkspaceMember,
  type WorkspaceSummary,
} from "@nibloft/shared";
import { and, count, desc, eq, isNotNull, ne } from "drizzle-orm";
import { effectiveWorkspaceMembers, groups, pages, users, workspaceGroupMembers, workspaceMembers, workspaces } from "../db/schema.js";
import { scopeAllows } from "../api-tokens.js";
import type { DbLike } from "../db/index.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getPageRole, getWorkspaceRole, requireWorkspaceRole } from "../permissions.js";
import { resolvePageType } from "@nibloft/shared";
import { listWorkspacePages, toSummary } from "../pages.js";
import { t } from "@nibloft/shared";
import { homePageOf } from "../home.js";
import { findGroup, memberCounts, requireGroup } from "../groups.js";
import { audit, personTarget } from "../audit.js";
import { reorderSpaces } from "../sidebar-actions.js";
import { avatarUrl, findUserByEmail, knownUserIds, userLookupInput } from "../users.js";
import { expectSpaceRole, spaceAdminWrite } from "../mobile/parity/space-admin/write.js";

const spaceTarget = (w: { id: string; name: string }) => ({ type: "workspace" as const, id: w.id, label: w.name });

function auditWorkspaceWrite(db: DbLike, req: FastifyRequest, entry: Parameters<typeof audit>[2]) {
  audit(db, req, entry, { atomic: !!req.mobilePrincipal });
}

const ANY_ROLE = ["owner", "editor", "commenter", "viewer"] as const;

type SpaceCreationResult = { workspace: WorkspaceSummary } | { workspace: { id: string }; accessLost: true };

const getWorkspace = (db: DbLike, id: string) => db.select().from(workspaces).where(eq(workspaces.id, id)).get();

function requireSharedOwner(db: DbLike, userId: string, workspaceId: string) {
  requireWorkspaceRole(db, userId, workspaceId, ["owner"]);
  const ws = getWorkspace(db, workspaceId)!;
  if (ws.kind === "personal") throw new HttpError(400, "personal_workspace", t("error.personalWorkspace"));
  return ws;
}

const ownerCount = (db: DbLike, workspaceId: string, exceptUserId: string) =>
  db
    .select({ n: count() })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, "owner"), ne(workspaceMembers.userId, exceptUserId)))
    .get()?.n ?? 0;

function directSpaceRole(db: DbLike, workspaceId: string, userId: string): WorkspaceRole | undefined {
  return db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .get()?.role;
}

function spaceGroupRole(db: DbLike, workspaceId: string, groupId: string) {
  return db
    .select({ role: workspaceGroupMembers.role })
    .from(workspaceGroupMembers)
    .where(and(eq(workspaceGroupMembers.workspaceId, workspaceId), eq(workspaceGroupMembers.groupId, groupId)))
    .get()?.role;
}

export const workspaceRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;

  // Only workspaces the user is a member of (by themselves or through a group) are ever listed.
  app.get("/", async (req) => {
    const user = requireUser(req);
    const rows = db
      .selectDistinct({ id: workspaces.id, name: workspaces.name, kind: workspaces.kind, icon: workspaces.icon, createdAt: workspaces.createdAt })
      .from(effectiveWorkspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, effectiveWorkspaceMembers.workspaceId))
      .where(eq(effectiveWorkspaceMembers.userId, user.id))
      .orderBy(workspaces.createdAt)
      .all();
    // In the user's own order; spaces never placed come after: the personal space first, then shared spaces.
    const order = new Map(user.spaceOrder.map((id, i) => [id, i]));
    const rank = (r: (typeof rows)[number]) => order.get(r.id) ?? order.size + (r.kind === "personal" ? 0 : 1);
    const result: WorkspaceSummary[] = rows
      .map((r, i) => ({ r, i }))
      .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
      .map(({ r }) => r)
      // With a personal token: its spaces only, with the role it has there.
      .filter((r) => scopeAllows(r.id))
      .flatMap(({ id, name, kind, icon }) => {
        const role = getWorkspaceRole(db, user.id, id);
        return role ? [{ id, name, kind, role, icon }] : [];
      });
    return { workspaces: result };
  });

  // The user's order of their spaces in the sidebar; only their own view changes.
  app.post("/order", async (req) => {
    const user = requireUser(req);
    const { workspaceIds } = parseBody(reorderWorkspacesInput, req.body);
    reorderSpaces(db, user.id, workspaceIds);
    return { ok: true };
  });

  app.post("/", async (req, reply) =>
    spaceAdminWrite<SpaceCreationResult>(
      req,
      reply,
      (db) => {
        const user = requireUser(req);
        const input = parseBody(createWorkspaceInput, req.body);
        const id = randomUUID();
        db.insert(workspaces).values({ id, name: input.name, kind: "shared", createdBy: user.id }).run();
        db.insert(workspaceMembers).values({ workspaceId: id, userId: user.id, role: "owner" }).run();
        auditWorkspaceWrite(db, req, { action: "workspace.created", target: { type: "workspace", id, label: input.name } });
        const workspace: WorkspaceSummary = { id, name: input.name, kind: "shared", role: "owner", icon: null };
        return { workspace };
      },
      (db, result) => {
        const { id } = result.workspace;
        if (getWorkspaceRole(db, requireUser(req).id, id)) return result;
        return { workspace: { id }, accessLost: true };
      },
    ),
  );

  app.patch<{ Params: { id: string } }>("/:id", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      const user = requireUser(req);
      const input = parseBody(updateWorkspaceInput, req.body);
      // The personal space keeps its name (shown in the reader's language) but may have an icon.
      if (input.name !== undefined) requireSharedOwner(db, user.id, req.params.id);
      else requireWorkspaceRole(db, user.id, req.params.id, ["owner"]);
      db.update(workspaces)
        .set({ ...(input.name !== undefined && { name: input.name }), ...(input.icon !== undefined && { icon: input.icon }) })
        .where(eq(workspaces.id, req.params.id))
        .run();
      return { ok: true };
    }),
  );

  // Deletes the workspace and every page in it.
  app.delete<{ Params: { id: string } }>("/:id", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      const user = requireUser(req);
      const ws = requireSharedOwner(db, user.id, req.params.id);
      db.delete(workspaces).where(eq(workspaces.id, req.params.id)).run();
      auditWorkspaceWrite(db, req, { action: "workspace.deleted", target: spaceTarget(ws) });
      return { ok: true };
    }),
  );

  // Deletes every page of the workspace, trash included, for good. The workspace and its members stay.
  app.delete<{ Params: { id: string } }>("/:id/content", async (req) => {
    const user = requireUser(req);
    requireWorkspaceRole(db, user.id, req.params.id, ["owner"]);
    const deleted = db.delete(pages).where(eq(pages.workspaceId, req.params.id)).run().changes;
    const ws = getWorkspace(db, req.params.id);
    if (ws) audit(db, req, { action: "workspace.emptied", target: spaceTarget(ws), details: { pages: deleted } });
    return { ok: true, deleted };
  });

  app.get<{ Params: { id: string } }>("/:id/members", async (req) => {
    const user = requireUser(req);
    requireWorkspaceRole(db, user.id, req.params.id, ANY_ROLE);
    const members: WorkspaceMember[] = db
      .select({ userId: users.id, name: users.name, email: users.email, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, req.params.id))
      .orderBy(users.name)
      .all();
    // Groups the space is opened to: everyone in them has that role.
    const rows = db
      .select({ groupId: groups.id, name: groups.name, role: workspaceGroupMembers.role })
      .from(workspaceGroupMembers)
      .innerJoin(groups, eq(groups.id, workspaceGroupMembers.groupId))
      .where(eq(workspaceGroupMembers.workspaceId, req.params.id))
      .orderBy(groups.name)
      .all();
    const counts = memberCounts(
      db,
      rows.map((r) => r.groupId),
    );
    const groupMembers: WorkspaceGroupMember[] = rows.map((r) => ({ ...r, memberCount: counts.get(r.groupId) ?? 0 }));
    return { members, groups: groupMembers };
  });

  // The space picker can find a directory entry or a verified exact match, as in the browser's person chooser.
  app.get<{ Params: { id: string } }>("/:id/member-lookup", { exposeHeadRoute: false, preHandler: app.personLookupLimit }, async (req) => {
    const actor = requireUser(req);
    requireSharedOwner(db, actor.id, req.params.id);
    const { email } = parseBody(userLookupInput, req.query);
    const known = knownUserIds(db, actor);
    const found = findUserByEmail(db, email, { includeUnverified: true });
    if (!found || found.disabled || found.role === "guest" || (!found.emailVerified && known && !known.has(found.id))) {
      throw new HttpError(404, "unknown_person", t("error.unknownEmail"));
    }
    const user: UserDirectoryEntry = { id: found.id, name: found.name, email: found.email, avatarUrl: avatarUrl(found) };
    return { user };
  });

  // Opens the space to a group, or changes its role (never owner: owners are named one by one).
  app.put<{ Params: { id: string } }>("/:id/groups", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      const user = requireUser(req);
      const input = parseBody(setWorkspaceGroupInput, req.body);
      const ws = requireSharedOwner(db, user.id, req.params.id);
      const group = requireGroup(db, input.groupId);
      const was = spaceGroupRole(db, req.params.id, input.groupId);
      expectSpaceRole(req, was, "group");
      if (was !== input.role) {
        auditWorkspaceWrite(db, req, {
          action: "workspace.member_set",
          target: spaceTarget(ws),
          details: { group: group.name, role: input.role, ...(was && { from: was }) },
        });
      }
      db.insert(workspaceGroupMembers)
        .values({ workspaceId: req.params.id, groupId: input.groupId, role: input.role })
        .onConflictDoUpdate({ target: [workspaceGroupMembers.workspaceId, workspaceGroupMembers.groupId], set: { role: input.role } })
        .run();
      return { ok: true };
    }),
  );

  app.delete<{ Params: { id: string; groupId: string } }>("/:id/groups/:groupId", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      const user = requireUser(req);
      const ws = requireSharedOwner(db, user.id, req.params.id);
      expectSpaceRole(req, spaceGroupRole(db, req.params.id, req.params.groupId), "group");
      const removed = db
        .delete(workspaceGroupMembers)
        .where(and(eq(workspaceGroupMembers.workspaceId, req.params.id), eq(workspaceGroupMembers.groupId, req.params.groupId)))
        .run().changes;
      if (removed) {
        auditWorkspaceWrite(db, req, {
          action: "workspace.member_removed",
          target: spaceTarget(ws),
          details: { group: findGroup(db, req.params.groupId)?.name ?? req.params.groupId },
        });
      }
      return { ok: true };
    }),
  );

  // Adds a member or changes their role.
  app.put<{ Params: { id: string } }>("/:id/members", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      const user = requireUser(req);
      const input = parseBody(setMemberInput, req.body);
      const ws = requireSharedOwner(db, user.id, req.params.id);
      const target = db.select().from(users).where(eq(users.id, input.userId)).get();
      if (!target || target.disabled) throw new HttpError(404, "user_not_found", t("error.userNotFound"));
      // A guest is never in a space: pages are shared with them one by one.
      if (target.role === "guest") throw new HttpError(400, "guest_not_member", t("error.guestNoSpace"));
      if (input.role !== "owner" && ownerCount(db, req.params.id, input.userId) === 0) {
        throw new HttpError(409, "last_owner", t("error.lastOwner"));
      }
      const was = directSpaceRole(db, req.params.id, input.userId);
      expectSpaceRole(req, was, "member");
      if (was !== input.role) {
        auditWorkspaceWrite(db, req, {
          action: "workspace.member_set",
          target: spaceTarget(ws),
          details: { member: `${target.name} <${target.email}>`, role: input.role, ...(was && { from: was }) },
        });
      }
      db.insert(workspaceMembers)
        .values({ workspaceId: req.params.id, userId: input.userId, role: input.role })
        .onConflictDoUpdate({ target: [workspaceMembers.workspaceId, workspaceMembers.userId], set: { role: input.role } })
        .run();
      return { ok: true };
    }),
  );

  // Removes a member. Owners can remove anyone; any member can leave.
  app.delete<{ Params: { id: string; userId: string } }>("/:id/members/:userId", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      const user = requireUser(req);
      if (req.params.userId === user.id) {
        requireWorkspaceRole(db, user.id, req.params.id, ANY_ROLE);
        if (getWorkspace(db, req.params.id)!.kind === "personal") throw new HttpError(400, "personal_workspace", t("error.leavePersonal"));
        // In the space only through a group: leaving the group is what takes them out.
        if (!directSpaceRole(db, req.params.id, user.id)) throw new HttpError(409, "member_through_group", t("error.memberThroughGroup"));
      } else {
        requireSharedOwner(db, user.id, req.params.id);
      }
      if (ownerCount(db, req.params.id, req.params.userId) === 0) {
        throw new HttpError(409, "last_owner", t("error.lastOwner"));
      }
      expectSpaceRole(req, directSpaceRole(db, req.params.id, req.params.userId), "member");
      const removed = db
        .delete(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, req.params.id), eq(workspaceMembers.userId, req.params.userId)))
        .run().changes;
      if (removed) {
        auditWorkspaceWrite(db, req, {
          action: "workspace.member_removed",
          target: spaceTarget(getWorkspace(db, req.params.id)!),
          details: { member: personTarget(db, req.params.userId).label ?? req.params.userId, ...(req.params.userId === user.id && { left: true }) },
        });
      }
      return { ok: true };
    }),
  );

  app.get<{ Params: { id: string } }>("/:id/pages", async (req) => {
    const user = requireUser(req);
    requireWorkspaceRole(db, user.id, req.params.id, ANY_ROLE);
    // The home page is reached from "Home", not from the tree.
    const home = homePageOf(db, user.id);
    return {
      pages: listWorkspacePages(db, req.params.id)
        .filter((p) => p.id !== home)
        .map(toSummary),
    };
  });

  // Pages put in the trash in this workspace that the user is allowed to restore or delete.
  app.get<{ Params: { id: string } }>("/:id/trash", async (req) => {
    const user = requireUser(req);
    if (!getWorkspace(db, req.params.id)) throw notFound();
    const rows = db
      .select()
      .from(pages)
      .where(and(eq(pages.workspaceId, req.params.id), isNotNull(pages.deletedAt)))
      .orderBy(desc(pages.deletedAt))
      .all();
    const pagesOut: TrashedPage[] = rows
      .filter((p) => atLeast(getPageRole(db, user.id, p.id, { includeTrashed: true }), "full"))
      .map((p) => ({ id: p.id, pageType: resolvePageType(p.kind, p.pageType), title: p.title, icon: p.icon, deletedAt: p.deletedAt!.toISOString() }));
    return { pages: pagesOut };
  });
};
