import type { Db } from "./db/index.js";

// SQL projections use the same owner resolution as workspaceScope in policy.ts. A share can
// cross a workspace edge, so evaluate the workspace of the target, including for inherited grants.
export const ownerScope = (workspace: string) => `(
  SELECT coalesce('team:' || o.team_id, 'account:' || o.account_id, (
    SELECT 'account:' || m.user_id FROM workspace_members m
    WHERE m.workspace_id = scope_space.id AND m.role = 'owner'
    ORDER BY CASE WHEN m.user_id = scope_space.created_by THEN 0 ELSE 1 END, m.created_at, m.user_id
    LIMIT 1
  ), 'instance')
  FROM workspaces scope_space LEFT JOIN workspace_ownership o ON o.workspace_id = scope_space.id
  WHERE scope_space.id = ${workspace}
)`;

const guestsOff = (features: string) => `(json_type(${features}, '$.guests') IS 'false')`;
const instanceDenies = `EXISTS (SELECT 1 FROM policies WHERE scope_key = 'instance' AND ${guestsOff("features")})`;
const ownerDenies = `SELECT scope_key FROM policies WHERE scope_key <> 'instance' AND ${guestsOff("features")}`;

/** An instance denial lets projections skip the guest's entire share walk. */
export const guestInstanceAllowedSql = (guest = "@guest") => `(NOT (${guest}) OR NOT ${instanceDenies})`;

/** Machine policy for guest projections. Device and browser admission apply the instance settings switch separately. */
export const guestWorkspaceAllowedSql = (workspace: string, guest = "@guest") => `(CASE
  WHEN NOT (${guest}) THEN 1
  WHEN ${instanceDenies} THEN 0
  WHEN NOT EXISTS (${ownerDenies}) THEN 1
  ELSE coalesce(${ownerScope(workspace)}, 'instance') NOT IN (${ownerDenies})
END)`;

export const guestPolicyJournalScope = "guest_policy";

// A workspace's readers can inherit shares from pages in other workspaces.
const guestReaders = (workspaceFilter: string) => `
  WITH RECURSIVE affected(id, parent_id) AS (
    SELECT p.id, p.parent_id FROM workspaces w JOIN pages p ON p.workspace_id = w.id
    WHERE ${workspaceFilter}
    UNION
    SELECT p.id, p.parent_id FROM affected a JOIN pages p ON p.id = a.parent_id
  )
  SELECT g.user_id FROM affected a JOIN effective_page_permissions g ON g.page_id = a.id
`;
const journal = `INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id)
  SELECT 'user_grants', u.id, '${guestPolicyJournalScope}' FROM users u WHERE u.role = 'guest' AND`;
const hasShares = `EXISTS (SELECT 1 FROM effective_page_permissions g WHERE g.user_id = u.id)`;

/**
 * Register on the app's write connection, alongside the live-event triggers. The existing grant
 * journal advances the durable catalog access head and the Library link scope in the same transaction.
 */
export function installGuestPolicyJournal(db: Db) {
  const operations = ["INSERT", "UPDATE", "DELETE"] as const;
  const policyWrites = operations.map((operation) => {
    const key = `${operation === "DELETE" ? "OLD" : "NEW"}.scope_key`;
    const before = operation === "INSERT" ? "0" : guestsOff("OLD.features");
    const after = operation === "DELETE" ? "0" : guestsOff("NEW.features");
    return `
      CREATE TEMP TRIGGER IF NOT EXISTS guest_policy_journal_${operation.toLowerCase()}
      AFTER ${operation === "UPDATE" ? "UPDATE OF features" : operation} ON main.policies
      WHEN ${before} <> ${after} AND (${key} = 'instance' OR NOT ${instanceDenies})
      BEGIN
        ${journal} CASE WHEN ${key} = 'instance' THEN ${hasShares}
        ELSE u.id IN (${guestReaders(`${ownerScope("w.id")} = ${key}`)}) END;
      END;
    `;
  });

  // Changing ownership can change the applicable policy without writing a policy row.
  // Check before and after the write so both revocation and restoration advance the reader's head.
  const ownerWrites = (["workspace_ownership", "workspace_members"] as const).flatMap((table) =>
    operations.flatMap((operation) => {
      const workspace = `${operation === "DELETE" ? "OLD" : "NEW"}.workspace_id`;
      const legacy = table === "workspace_members";
      const ownerChange =
        operation === "UPDATE"
          ? "OLD.role IS NOT NEW.role AND (OLD.role = 'owner' OR NEW.role = 'owner')"
          : `${operation === "DELETE" ? "OLD" : "NEW"}.role = 'owner'`;
      const event = operation === "UPDATE" ? `UPDATE OF ${legacy ? "role" : "team_id, account_id"}` : operation;
      return (["BEFORE", "AFTER"] as const).map(
        (phase) => `
        CREATE TEMP TRIGGER IF NOT EXISTS guest_policy_journal_${table}_${phase}_${operation}
        ${phase} ${event} ON main.${table}
        WHEN ${legacy ? `${ownerChange} AND NOT EXISTS (SELECT 1 FROM workspace_ownership WHERE workspace_id = ${workspace}) AND` : ""}
          NOT ${instanceDenies} AND NOT ${guestWorkspaceAllowedSql(workspace, "1")}
        BEGIN
          ${journal} u.id IN (${guestReaders(`w.id = ${workspace}`)});
        END;
      `,
      );
    }),
  );
  db.$client.exec([...policyWrites, ...ownerWrites].join("\n"));

  // An installed policy may predate this journal, with offline readers still holding older frames.
  // Rechecking a stored denial on startup leaves the public reader position stable when its frames already match.
  db.$client.exec(`
    ${journal} CASE WHEN ${instanceDenies} THEN ${hasShares}
      WHEN EXISTS (${ownerDenies}) THEN u.id IN (${guestReaders(`${ownerScope("w.id")} IN (${ownerDenies})`)})
      ELSE 0 END;
  `);
}
