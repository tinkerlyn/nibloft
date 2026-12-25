import { randomBytes, randomUUID } from "node:crypto";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { page } from "../../downloads/fixtures";
import { device, HOME } from "../edit/access-fixture";

/** A page made on this iPad and open in a pane, whose creation the server has not confirmed. */
export async function newPage() {
  const d = await device([]);
  const engine = SyncEngine.open(d.replica, {
    transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes,
  });
  const id = randomUUID();
  await new SidebarEdits(engine).create({ id, workspaceId: "w", title: "Note", parentId: HOME, linkInParent: false });
  /** The server confirms the creation: its receipt, then the catalog that lists the page. */
  const confirm = async () => {
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    await d.publish([page(id)]);
  };
  const type = async (texts: readonly string[], base?: Uint8Array) => {
    let on = base ?? (await d.drafts.read(id))!.base;
    for (const text of texts) on = await d.drafts.save(id, text, on);
    return on!;
  };
  const rows = () => d.replica.read<{ operation_id: string; sequence: number; acknowledged: number }>(
    "SELECT operation_id, sequence, acknowledged FROM document_updates WHERE page_id = ? ORDER BY sequence", [id]);
  const typed = async () => (await d.replica.read<{ typed: string }>(
    "SELECT t.typed FROM document_draft_edits t JOIN document_updates u USING(operation_id) WHERE t.page_id = ? ORDER BY u.sequence", [id])).map((row) => row.typed);
  const text = async () => (await d.drafts.read(id))?.text;
  /** The server's body reaches the iPad. */
  const download = () => d.download(d.server.snapshot(id).update, id);
  const retired = async () => (await d.replica.read<{ retired: number }>("SELECT retired FROM document_drafts WHERE page_id = ?", [id]))[0]?.retired;
  return { d, id, confirm, type, rows, typed, text, download, retired };
}
/** The field's text after each key of `text`, typed after `before`. */
export const keystrokes = (text: string, before = "") => Array.from(text, (_, index) => before + text.slice(0, index + 1));
