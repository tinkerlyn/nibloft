import fs from "node:fs";
import path from "node:path";
import { t } from "@nibloft/shared";
import { and, count, countDistinct, eq, inArray, ne } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { deleteUserSessions } from "../../../auth/sessions.js";
import type { DbLike } from "../../../db/index.js";
import { effectiveWorkspaceMembers, users, workspaceMembers, workspaceOwnership, workspaces } from "../../../db/schema.js";
import { audit } from "../../../audit.js";
import { HttpError, unauthorized } from "../../../http.js";
import { avatarsDir, type UserRow } from "../../../users.js";

/** Both account deletion routes use the same safeguards and transaction. */
export function deleteAccount(req: FastifyRequest, authenticated: UserRow, authorize?: (tx: DbLike) => void) {
  const avatar = req.server.db.transaction(
    (tx) => {
      authorize?.(tx);
      const user = tx.select().from(users).where(eq(users.id, authenticated.id)).get();
      if (!user || user.disabled) throw unauthorized();
      if (!req.mobilePrincipal && user.passwordHash !== authenticated.passwordHash) {
        throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
      }
      const others = tx.select({ n: count() }).from(users).where(ne(users.id, user.id)).get()?.n ?? 0;
      if (user.role === "admin" && others > 0) {
        const otherAdmins =
          tx
            .select({ n: count() })
            .from(users)
            .where(and(eq(users.role, "admin"), eq(users.disabled, false), ne(users.id, user.id)))
            .get()?.n ?? 0;
        if (otherAdmins === 0) throw new HttpError(409, "last_admin", t("error.lastAdminDelete"));
      }

      const mine = tx
        .select({ id: workspaces.id, name: workspaces.name, role: workspaceMembers.role, teamId: workspaceOwnership.teamId })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .leftJoin(workspaceOwnership, eq(workspaceOwnership.workspaceId, workspaces.id))
        .where(eq(workspaceMembers.userId, user.id))
        .all();
      // Others in the space, by themselves or through a group.
      const members = (workspaceId: string, role?: "owner") =>
        tx
          .select({ n: countDistinct(effectiveWorkspaceMembers.userId) })
          .from(effectiveWorkspaceMembers)
          .where(
            and(
              eq(effectiveWorkspaceMembers.workspaceId, workspaceId),
              ne(effectiveWorkspaceMembers.userId, user.id),
              ...(role ? [eq(effectiveWorkspaceMembers.role, role)] : []),
            ),
          )
          .get()?.n ?? 0;
      const toDelete: string[] = [];
      const blocking: { id: string; name: string }[] = [];
      for (const ws of mine) {
        if (!ws.teamId && members(ws.id) === 0) toDelete.push(ws.id);
        // A team space belongs to the team even when only one person holds a grant.
        else if (ws.role === "owner" && members(ws.id, "owner") === 0) blocking.push({ id: ws.id, name: ws.name });
      }
      if (blocking.length) {
        throw new HttpError(
          409,
          "sole_owner",
          t("error.soleOwner", { names: blocking.map(({ name }) => name).join(", ") }),
          req.mobilePrincipal ? { spaces: blocking } : undefined,
        );
      }

      // Written before the account goes: the line keeps the person's name.
      audit(tx, req, { action: "account.deleted", details: { spacesDeleted: toDelete.length } }, { atomic: !!req.mobilePrincipal });

      if (toDelete.length) tx.delete(workspaces).where(inArray(workspaces.id, toDelete)).run();
      deleteUserSessions(tx, user.id, req, "account_deleted");
      // Sessions, memberships and shares go with the account; what it wrote in shared spaces stays.
      tx.delete(users).where(eq(users.id, user.id)).run();
      return user.avatar;
    },
    { behavior: "immediate" },
  );

  if (req.mobilePrincipal) {
    try {
      removeAvatar(req.server.config.dataDir, avatar);
    } catch (error) {
      req.log.warn({ err: error }, "Could not remove the deleted account's avatar");
    }
  } else removeAvatar(req.server.config.dataDir, avatar);
}

export function removeAvatar(dataDir: string, name: string | null) {
  if (name) fs.rmSync(path.join(avatarsDir(dataDir), path.basename(name)), { force: true });
}
