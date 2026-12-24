import type Database from "better-sqlite3";
import { markMobileBackupForRestore } from "./mobile/changes/generation.js";

/** Prepare only the copy. A rollback must rotate sync state and require fresh push and operator consent. */
export function prepareBackupDatabase(copy: Database.Database): void {
  copy.pragma("synchronous = FULL");
  markMobileBackupForRestore(copy);
  copy.pragma("secure_delete = ON");
  copy.exec("DELETE FROM file_cell_uploads WHERE committed = 0;");
  copy.exec(`
    DELETE FROM storage_reservations WHERE kind = 'mobile' AND id IN (
      SELECT id FROM mobile_asset_stages WHERE input->>'$.target.kind' = 'fileCell'
    );
    DELETE FROM mobile_asset_stages WHERE input->>'$.target.kind' = 'fileCell';
    DELETE FROM mobile_command_receipts WHERE command_id LIKE 'assets:%' AND
      (outcome->'$.value.fileUpload' IS NOT NULL OR outcome->'$.value.result.fileUpload' IS NOT NULL);
  `);
  copy.exec("DELETE FROM mobile_push_events; DELETE FROM mobile_push_installations; DELETE FROM mobile_push_sender;");
  copy.exec("DELETE FROM mobile_step_up_flows WHERE request_route IS NOT NULL; DELETE FROM mobile_step_up_grants WHERE request_route IS NOT NULL;");
  // Deleted stages can leave their filenames on free pages in an online SQLite copy.
  copy.exec("VACUUM;");
  copy.pragma("wal_checkpoint(TRUNCATE)");
}
