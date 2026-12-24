# Scoped restore drills

An account or team destination can opt into `verify_restore` by setting its `drill` callback to
[`scopedRestoreDrill`](../apps/server/src/machine/scoped-restore.ts). Create a separate callback for each exact scope.

```ts
const drill = scopedRestoreDrill({ scope: { kind: "team", id: teamId }, scratchRoot });
```

Pass `drill` to the binding for that same team. An account binding uses its exact account ID. The binding takes care of
reading the published copy and disposing of its readback. The callback makes a private snapshot and checks the scope,
size and hashes against the capture evidence before importing. Keep `scratchRoot` outside live data and restrict access
to the server user. The callback owns and removes only the child directory it creates. Allow room for the snapshot,
extracted members and imported originals. `maxBackupBytes` limits the compressed snapshot and `limits` controls expanded
bytes, entry count and per-file size. Pass limits that match the recovery environment when checking compatibility with a
particular installation.

The callback opens a fresh in-memory SQLite database and uses a private folder store outside the server's file-store
registry. It starts no HTTP listener, collaboration server, services or scheduled jobs. The shared importer renews
storage leases in the drill database while writing private files. Each import batch clears its renewal timer before
returning, including on failure. The callback closes its database and removes its staging directory on success,
cancellation or error. It imports with a synthetic local owner that has no usable password. The worker rechecks authority
before staging, across import and verification, and after cleanup. Revocation fails the drill and the binding also
rechecks its grant before recording success.

A successful result covers the archive's portable projections. It verifies the tree, imported database rows and cells,
Notebook and Whiteboard scopes and item data, Document text and eligible links, and exact original attachment and PDF
bytes. The check compares IDs where the format carries source IDs. Legacy CSV omits database IDs, and fresh databases
are created in the drill. A File-only ZIP uses the File importer and places those pages at the workspace root. Markdown
can add a wrapper or infer column types and attachment presentation. Inline Document drawings in Markdown export use an
SVG data URL and may lose their drawing representation during import. The drill checks the resulting text projection.
Layouts the import cannot verify, import warnings indicating losses, and missing originals fail the job. Empty captures
exercise archive validation and isolation with no pages to reopen. See the [scoped backup projection limits](SCOPED-BACKUPS.md#archive-and-recovery).

The machine API reports only job state and evidence. Web, phone PWA and direct desktop can use the existing file import
flow for recovery. Verify those clients separately with a recovered workspace. On iPad and future native phones, also
check fresh page identities, body and attachment reads, and that queued edits for source pages stay with the original
IDs. A disposable drill leaves no workspace to sign into and does not change any sync incarnation in live use.
