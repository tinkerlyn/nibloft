import type { FastifyPluginAsync } from "fastify";
import { checkTaskInput, t } from "@nibloft/shared";
import { ROW_TASKS_MAX, ROW_TASKS_STEP } from "@nibloft/shared/row-tasks";
import { z } from "zod";
import { HttpError, parseBody, requireUser } from "../http.js";
import { documentPageLabels } from "../item-links.js";
import { requirePageRole } from "../permissions.js";
import { editContent, readContent } from "../collab.js";
import { assertDocumentBody } from "../page-types.js";
import { assertUnlocked } from "../locks.js";
import { listRowTasks } from "../row-tasks.js";
import { findTaskByKey, findTasks, listTasks, noteTaskChecked, setTaskChecked, taskText } from "../tasks.js";

const rowTasksQuery = z.object({
  workspaceId: z.string().max(64).optional(),
  dated: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(ROW_TASKS_MAX).default(ROW_TASKS_STEP),
});

/** "Tasks": the to-dos of every page one can read, checked from the list, and the rows of task lists one is responsible for. */
export const taskRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get("/tasks", async (req) => {
    const user = requireUser(req);
    const q = req.query as Record<string, string | undefined>;
    return listTasks(db, user.id, {
      workspaceId: q.workspaceId || undefined,
      mine: q.mine === "1" || q.mine === "true",
      dated: q.dated === "1" || q.dated === "true",
    });
  });

  /** One is set to done like any cell: `PATCH /api/databases/:id/rows/:rowId`, with one of its `finish`. */
  app.get("/tasks/rows", async (req) => {
    const user = requireUser(req);
    const { workspaceId, dated, limit } = parseBody(rowTasksQuery, req.query);
    return listRowTasks(db, user.id, { workspaceId, dated: dated === "1", limit });
  });

  /** Checks or unchecks a to-do in its page, as if done there: people with the page open see it at once. */
  app.post("/tasks/check", async (req) => {
    const user = requireUser(req);
    const input = parseBody(checkTaskInput, req.body);
    const { page } = requirePageRole(db, user.id, input.pageId, "editor");
    assertDocumentBody(page);
    assertUnlocked(page);
    const task = findTaskByKey(findTasks(readContent(app.collab, db, input.pageId)), input.key);
    // The page changed since the list was shown: nothing is checked by mistake.
    if (!task || taskText(task.line, documentPageLabels(db, user.id, [task.line])) !== input.text) throw new HttpError(409, "task_changed", t("tasks.changed"));
    let ok = true;
    await editContent(app.collab, db, input.pageId, (doc) => {
      ok = setTaskChecked(doc, task, input.checked, input.today);
    });
    if (!ok) throw new HttpError(409, "task_changed", t("tasks.changed"));
    noteTaskChecked(db, input.pageId, task.position, input.checked);
    return { ok: true };
  });
};
