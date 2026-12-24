# Recovery of a former team member's own work

Someone who leaves a team, or is removed from it, may have unsent work on their iPad. It stays there, locked. A current
owner of the team can approve a copy of what that person made themselves. The rules for every client are in
[Client policy](../../../../../docs/CLIENT-POLICY.md#team-draft-recovery). Ink is in `journal.ts` and `actions.ts`, the
timer in `timer.ts`, and Document text in `document.ts`, which this file is about.

**Status: Document text is not connected.** Nothing in the app calls `document.ts` yet, so no Document text is
released. What is missing is below.

## Document text

- **Binding.** `prepareDocumentRecovery` gets the server's recovery scope while the account can edit the page.
  `bindDocumentEdit` stores it with an edit, in the write that stores the edit: account, instance, team, space, scope
  and restore generation (`team_document_edits`, migration 704). An edit that was there before is never bound.
- **Batch.** A request freezes the bound, proven edits of one page and scope under a random reference
  (`team_document_batches`) and sends the server that reference and the scope: no text, and no page. A changed, sent or
  deleted edit leaves the batch, which then needs a new request. So does a batch whose lock ended meanwhile.
- **Release.** `actOnDocument` asks the server again, and uses the answer within ten seconds, only if nothing the batch
  stands on changed meanwhile. The use is stored before the text is handed over, so an approval works once, also across
  a kill. The server goes on answering "approved" for a batch: that it is used is known on this iPad alone.
- **What stays.** The lock, the unsent rows and their typed text are as they were. Nothing is sent and no access comes
  back. `partial` says that more of the page's unsent work stays locked.

## Who entered the text

`Authorship` is the one thing this code does not know: for each unsent edit, which stretches of its recorded typing
(`document_edits.typed`) the person entered. It must come from what was noted as the edit was made. Text that is pasted,
moved, brought back or merged, and whose origin is not proven, is in no stretch, and an edit without a record is left
out. Both stay locked. A record that does not fit its edit proves nothing.

## To connect it

1. The edit record has to tell entered text from pasted text. `typed` holds both today.
2. An `Authorship` that reads that record.
3. `DocumentJournal` calls `bindDocumentEdit` after `appendDocumentEdit`, in the same write, with the admission the edit
   was typed under. `replaceDocumentEdits` calls `mergeDocumentBindings` before it deletes the merged rows. Without the
   second, edits the sender merged before sending stay locked.
4. A hook on the editor screen that keeps a recently confirmed scope, as `admission.ts` does for ink, and the screens to
   ask, check and copy, in all five languages.
