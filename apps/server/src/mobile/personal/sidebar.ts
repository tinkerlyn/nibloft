import { PAGE_ROLES, WORKSPACE_ROLES } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.js";
import { guestWorkspaceAllowedSql } from "../../guest-policy-sql.js";
import { historyStart } from "../../permissions.js";
import { inheritedTeamShareAllowedSql } from "../../team-access-sql.js";
import type { MobilePrincipal } from "../sessions/store.js";

// The browser takes 50 rows per notification source before checking access,
// then merges the readable rows by time and takes the newest 50 overall.
const badgeQuery = `
  WITH RECURSIVE
  due AS MATERIALIZED (
    SELECT page_id, count(*) AS reminders FROM reminders
    WHERE user_id = @userId AND remind_at <= @now AND dismissed_at IS NULL GROUP BY page_id
  ),
  replies AS MATERIALIZED (
    SELECT t.page_id, n.created_at, n.read_at, c.created_at AS since FROM comment_notifications n
    JOIN comments c ON c.id = n.comment_id JOIN comment_threads t ON t.id = c.thread_id
    JOIN pages p ON p.id = t.page_id WHERE n.user_id = @userId ORDER BY n.created_at DESC LIMIT 50
  ),
  mentions AS MATERIALIZED (
    SELECT m.page_id, m.created_at, m.read_at, m.created_at AS since FROM page_mentions m JOIN pages p ON p.id = m.page_id
    WHERE m.user_id = @userId AND p.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 50
  ),
  candidates(id) AS (
    SELECT page_id FROM due UNION SELECT page_id FROM replies UNION SELECT page_id FROM mentions
  ),
  spaces(id) AS MATERIALIZED (
    SELECT DISTINCT workspace_id FROM effective_workspace_members
    WHERE user_id = @userId AND NOT @guest AND role IN (${WORKSPACE_ROLES.map((role) => `'${role}'`).join(", ")})
  ),
  grants(id, local_only) AS MATERIALIZED (
    SELECT DISTINCT page_id, local_only FROM effective_page_access WHERE user_id = @userId AND role IN (${PAGE_ROLES.map((role) => `'${role}'`).join(", ")})
  ),
  chain(root, id, parent_id, deleted_at, in_space, depth) AS (
    SELECT p.id, p.id, p.parent_id, p.deleted_at, w.id IS NOT NULL, 0
    FROM candidates c CROSS JOIN pages p ON p.id = c.id LEFT JOIN spaces w ON w.id = p.workspace_id
    WHERE ${guestWorkspaceAllowedSql("p.workspace_id")}
    UNION ALL SELECT c.root, p.id, p.parent_id, p.deleted_at, c.in_space, c.depth + 1
    FROM chain c CROSS JOIN pages p ON p.id = c.parent_id WHERE c.depth < 1000
  ),
  readable AS MATERIALIZED (
    SELECT c.root AS id FROM chain c JOIN pages target ON target.id = c.root JOIN pages ancestor ON ancestor.id = c.id
    LEFT JOIN grants g ON g.id = c.id AND ${inheritedTeamShareAllowedSql("target.workspace_id", "ancestor.workspace_id", "@userId", "g.local_only")}
    GROUP BY c.root HAVING NOT max(c.deleted_at IS NOT NULL) AND (max(c.in_space) OR max(g.id IS NOT NULL))
  ),
  notifications AS (
    SELECT * FROM (
      SELECT *, 0 AS source, row_number() OVER () AS ordinal FROM replies
      UNION ALL SELECT *, 1 AS source, row_number() OVER () AS ordinal FROM mentions
    ) n JOIN readable r ON r.id = n.page_id
    WHERE NOT EXISTS (SELECT 1 FROM json_each(@starts) s WHERE s.value ->> 0 = n.page_id AND n.since < s.value ->> 1)
    ORDER BY n.created_at DESC, n.source, n.ordinal LIMIT 50
  )
  SELECT coalesce((SELECT sum(d.reminders) FROM due d JOIN readable r ON r.id = d.page_id), 0)
    + (SELECT count(*) FROM notifications WHERE read_at IS NULL) AS count,
    (SELECT remind_at FROM reminders WHERE user_id = @userId AND remind_at > @now AND dismissed_at IS NULL
      ORDER BY remind_at LIMIT 1) AS nextDue
`;

/** The items that came to somebody after others told them something there: what they were told before isn't counted (`historyStart`). */
function laterItems(db: Db, userId: string) {
  const told = db.all<{ id: string }>(sql`
    SELECT id FROM (SELECT t.page_id AS id FROM comment_notifications n
      JOIN comments c ON c.id = n.comment_id JOIN comment_threads t ON t.id = c.thread_id
      WHERE n.user_id = ${userId} ORDER BY n.created_at DESC LIMIT 50)
    UNION SELECT id FROM (SELECT page_id AS id FROM page_mentions WHERE user_id = ${userId} ORDER BY created_at DESC LIMIT 50)`);
  return told.map(({ id }) => [id, historyStart(db, userId, id)] as const).filter(([, start]) => start);
}

export function personalReminderBadge(db: Db) {
  const count = db.$client.prepare<{ userId: string; guest: number; now: number; starts: string }, { count: number; nextDue: number | null }>(badgeQuery);
  const cache = new Map<string, { stamp: string; count: number; checkedAt: number; nextDue: number | null }>();
  return ({ user }: MobilePrincipal, now: number, stamp: string) => {
    const existing = cache.get(user.id);
    if (existing?.stamp === stamp && now >= existing.checkedAt && (existing.nextDue === null || now < existing.nextDue)) return existing.count;
    const updated = count.get({ userId: user.id, guest: Number(user.role === "guest"), now, starts: JSON.stringify(laterItems(db, user.id)) })!;
    cache.delete(user.id);
    if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
    cache.set(user.id, { ...updated, stamp, checkedAt: now });
    return updated.count;
  };
}
