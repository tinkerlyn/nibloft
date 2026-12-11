# Page discussion

Mount `<DiscussionPanel account={account} pageId={pageId} />` inside the account presentation provider. Open Comments in the shell inspector on a supported page. The connection debug screen also opens `DiscussionScreen` with a page picker.

An open thread is selected initially. Its reply field stays at the bottom of the panel. Reply selects another thread, Return sends, Shift+Return inserts a newline, and Cancel or Esc dismisses the field. Drafts remain available while switching pages or tabs during the account session.

Replies and resolution changes go through the sync engine. Pending replies appear in the thread. Held comments show the authored text and available actions in the panel and in the shell's Changes not sent list. A panel resolution retry checks the state displayed in its confirmation against a fresh server read. The web allows commenting on locked pages, so the iPad follows the comment role. Creating a thread, editing or deleting a comment, and jumping to an anchored passage are future entry points.

Existing mentions use the shared comment token format, names from cached comments and the signed-in account name. Unknown names render as `@?`, spoken as “someone”. The web composer uses a people directory that this device replica does not carry. Typed `@names` stay as text.

The native view follows the behavior in `apps/web/src/comments/CommentsPanel.tsx` with React Native controls. It imports the shared comment schemas and helpers through `src/reuse/personal.ts`.

For simulator checks, run `pnpm --filter @nibloft/mobile ios:discussion-fixture` and use the shared `test/sync/ios-entry.tsx` shell fixture with the printed issuer. The fixture accepts `offline`, `online`, `revoke`, `state` and `quit` on standard input.
