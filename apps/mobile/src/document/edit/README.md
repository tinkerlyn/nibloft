# Native Document editor

> **Work in progress.** This document describes the editor while it is being built. Real Documents stay read-only on
> the iPad until the [acceptance harness](#acceptance-harness) passes and the [release switch](#the-gate) is turned on.

The editor edits a Document page or row body with the native text input of [the input bridge](../input/README.md),
bound to the Yjs body through the guarded model of
[`@nibloft/document-model`](../../../../../packages/document-model/README.md). Local changes stay in the account
replica until the server acknowledges them through the
[Document update route](../../../../server/src/mobile/documents/README.md). There is no web view and no optimistic
display: Swift shows an edit only after JavaScript has applied it to the model.

| Part | Files | Role |
| --- | --- | --- |
| Native input | `modules/document-input` | One `UITextView` (TextKit 2) for the whole Document, one paragraph per display block. |
| Adapter | `adapter.ts`, `describe.ts` | Flattens the model projection into display blocks and turns projection changes into display patches. `describe.ts` gives atoms and cards the read view's names. |
| Controller | `controller.ts`, `context.ts` | One per input view. Turns input edits into model intents and replies with acknowledgments. `context.ts` holds the binding, the undo manager and the undo history the controllers share, and decides which updates may leave the device ([guarded steps](#guarded-steps)). |
| Session | `session.ts`, `remote.ts` | One per account and page, shared by every pane showing it. Owns the editing `Y.Doc`, its binding and its undo history, merges server changes and records local updates. |
| Journal and sender | `journal.ts`, `send.ts`, `migration.ts` | Keeps local updates until the server acknowledges them and sends each exactly once. |
| Screen and gate | `DocumentEditor.tsx`, `gate.ts` | Chooses the editor or the [read view](../read/README.md) for a pane. |

Shared code enters only through `src/reuse/` (`reuse/document` for the model).

## What the editor shows

The adapter turns every editable text block into one display block and every other block into one atom display block
(U+FFFC), in document order. Nothing is hidden and nothing is dropped from the display.

| Content | Display | Editing |
| --- | --- | --- |
| Paragraphs and headings 1–3, at the root, in list items and in quotes | Text block with alignment and text colour | Full text editing and marks |
| Bulleted, numbered and to-do list items | Their paragraphs, indented by depth, with the marker or checkbox the read view draws (`listMarker` for `start` and `a`, `A`, `i`, `I`). Later paragraphs of an item are indented continuations without a marker. | Text, Enter, Backspace, indent, outdent, check |
| Quotes | Their paragraphs with one bar per quote level | Text, Enter, Backspace lifts the line out |
| Dividers | Atom drawn as a rule | Delete as a unit, insert at the root |
| Hard breaks | U+2028 inside the block | Shift-Return inserts one |
| Mentions, dates, page links, link chips, inline maths | Inline atom with its label (name, date in the account's date order, page title, chip title, LaTeX source) | Delete as a unit; not editable inside |
| Text with an unknown mark or attribute, opaque inline content | Visible text or a labelled inline atom, marked protected | Edits that touch it are refused |
| Every other block: tables, images, callouts, toggles, code, columns, tabs, synced blocks, embedded databases, files, media, maths, diagrams, file quotes, link cards, contents, plugin and unknown blocks, and known blocks the model protects | A card: icon, the read view's name for the block and up to three lines of its text | Not editable. **View** opens the block drawn by the read view's `DocumentBlock` in a sheet. Enter on a root card inserts a paragraph after it. |

Cards are `NSTextAttachmentViewProvider` views inside the one text view. Each occupies one character, so a selection
across several blocks can include them; the model refuses edits that cross them. Card previews come from the read
model (`readBlocks` over the editing document), located by the block's ref, and refresh at most once a second after
remote changes. A list item the model protects is read inside a list of its own kind, so its card is named like the
list. Opaque inline content is labelled as the read view labels it: its text, else its plugin's name, else its wire
name. Images inside cards, and richer native drawing of individual families, are later work.

**Labels that change without an edit.** A relative date ("Today", "Tomorrow") depends on the day and a page link's
title on the catalog. The describer reports a label version made of the local day and the catalog's version; the
adapter checks it on every update and re-describes the inline content of every block when it changes, so the next
patch carries the new labels. `controller.refreshLabels()` sends that patch at once when nothing else changed; the
prototype screen calls it when the app returns to the foreground, and the session will call it when the catalog changes
too. Golden files record dates by their ISO value, never by a label that depends on the day the test runs.

## Input protocol

These additions to [the bridge](../input/README.md) keep its revision, ordering and refusal rules.

**Batches.** Swift sends queued requests together in one `edits` event, `{ revision, edits: [{ sequence, edit }] }`,
as soon as the previous batch is acknowledged. A batch holds text insertions, replacements and deletions inside one
block, grapheme deletions that stay inside a block and soft breaks, followed by at most one other edit (split, join,
mark, block command, paste, undo). Swift computes each member's target against a scratch copy of the block text with
the earlier members applied. The scratch copy is never drawn; it is the seam for optimistic display that the bridge
names. JavaScript applies the members in order in one turn, coalescing consecutive insertions that continue at the
previous landing point, and consecutive backward deletions, into one model edit. It replies with one `acks` delivery
holding one acknowledgment per member; a coalesced group's patch and landing selection travel on its last
acknowledgment. When a member is refused, the rest of the batch is refused as `stale`, and Swift queues those requests
again against the displayed state. A request whose captured range depended on a refused member is refused as a
conflict.

**Runs.** A run may be an atom: `{ text: "\uFFFC", atom: { kind: "known" | "opaque", label } }`. U+FFFC is valid only
in atom runs. Opaque atoms are covered by a protected span.

**Block styles.** `BlockStyle` adds `quote` (the number of enclosing quotes), `marker` (the list marker text, computed
in JavaScript), `continuation` (a later paragraph or heading of a list item), `align`, `color`, and for cards `icon`
and `preview`. Checked to-dos are struck through and dimmed, as in the read view.

**Edits.** `deleteBlock { block }` deletes a divider. `setBlockType { at, blockType }` takes `paragraph`, `heading1`
to `heading3`, `bullet`, `ordered` or `task`. `insertBlock { at, blockType }` takes `divider` or `quote`.
`setLink { range, href }` adds, replaces or (with `null`) removes a link. `paste { range, text }` keeps line breaks.

**Refusals** add `too-large` and `read-only`.

**Events and props.** `open { block }` asks for a card's sheet and `openLink { href }` follows a link (pages open in
the app, other links in the system). A `state` delivery carries `canUndo` and `canRedo`. The view takes `readOnly`
(selection and copy still work), `labels` (localized strings; Swift holds no user-visible text of its own), an
initial scroll offset, and reports its scroll offset. It hosts the page header (cover, title, actions) as a React
Native child at the top of the text view's scroll content and keeps the top inset equal to its height, so the text
view is the pane's only scroller and TextKit 2 lays out only what is visible.

**Other Swift changes.** Backspace, forward delete or a selection next to or over a divider sends `deleteBlock`.
`paste(_:)` sends `paste` with the pasteboard's plain text; a text drop is a paste, text dragging is off, and Writing
Tools are off. Copy writes plain text with atom labels and card previews in place of U+FFFC. A forwarding undo
manager makes the system undo gestures and the shortcut bar send `undo` and `redo`. Find works; Replace goes through
the ordinary replacement path. The timing samples stay in prototype builds only.

## Adapter

**Flattening.** The adapter walks the projection: a text block becomes a display block whose ref is the model's leaf
ref, with its list and quote context as style; a divider or any opaque block becomes an atom block with its own ref.
It keeps each leaf's parent list item, so task, indent and outdent commands target the item. Display offsets are model
offsets: UTF-16 text, one unit per hard break or inline atom. Flattened blocks are cached by projected block object
and their place (quote level, list depth, item, marker, colour); the model reuses frozen block objects for unchanged
content, so after a transaction the adapter re-flattens only the blocks whose object or place changed, which includes
the other leaves of an edited item and ordered items whose index moved.

**Patches and revisions.** The controller subscribes to the binding and hands each published projection to the
adapter, which merges the old and new display lists by ref (surviving Yjs siblings never reorder) and emits block
splices for insertions and removals, `replaceRuns` for changed text and `attributes` for mark or style changes.
Changes that do not affect the display, such as edit tracking stamps and changes inside an opaque block, publish no
patch. Local edits put their patch in the acknowledgment; other changes, including edits from another pane on the same
page, go out as `remote` patches on the same ordered channel.

**Where text changed.** A text patch names the characters that really changed, never a guess. The model reports, with
every projection it publishes, the splices of each changed text block (`ProjectionChanges.text`): where Yjs text units,
one per UTF-16 unit and per inline element, were removed and inserted. It reads them from the transactions themselves,
during their cleanup, when Yjs still keeps the items they deleted in place: walking the items of each changed text
block, a unit was there before if the state vector from before the first transaction already held it and no earlier
transaction had deleted it, and is there now if it is not deleted. A write that an observer queues during the cleanup
is read with the rest, although Yjs sorts what it deleted only in its own cleanup. So the cost follows the blocks that changed, not
the Document or the list holding them, and nothing is recorded between edits. The adapter composes the splices of every
change set since the last patch and sends one `replaceRuns` per changed region. Typing "no " before "no no" is
therefore reported at offset 0, where a common-prefix diff would have placed it at offset 3. Units that keep their
identity but hold other text (Yjs replaces both halves of a surrogate pair it splits with U+FFFD) are reported in
place. The adapter checks that the regions turn the old text into the new one; if they ever did not, it would replace
the whole block text, and a counter that the tests assert stays at zero records it. The one known case is the
binding's recovery after a throwing listener, which publishes once Yjs may have collected the deleted items.

**Which model revision an edit targets.** The display revision advances by one per patch. Before applying a batch, the
controller brings the display up to the model's latest revision, sending any patch that takes as a `remote` delivery.
A batch that names an older display revision is refused as `stale`, and Swift queues its requests again, rebased
through the patches it has since received. So a batch is applied only when the display it was made against shows the
model's latest revision, and its first intent targets that revision; the model refuses it as `stale-projection` if the
document moved in between. The adapter therefore keeps no table from display revisions to model revisions.

**Edits.**

| Display edit | Model intent |
| --- | --- |
| `insert`, `replace`, `delete` in one block | `replaceText` |
| `paste` | `replaceText` for the first line, then `splitBlock` and `replaceText` for each further line, as one undo step |
| `split` | `splitBlock` on the leaf; on a root card or divider, `insertBlock` of a paragraph after it |
| `joinBackward` | `backspaceAtBlockStart` on the leaf (joins, lifts out of a list or quote) |
| `joinForward` | `joinBlocks` with the next leaf |
| `indent`, `outdent` | `indentListItem`, `outdentListItem` on the leaf's item |
| `toggleTask` | `setBlockAttribute(item, "checked", !checked)` |
| `toggleMark`, `setLink` | `toggleMark` (a link change removes the old link, then adds the new one, in one undo step) |
| `setBlockType` paragraph or heading | `setBlockType`; paragraph on a top-level list item's first paragraph is `outdentListItem`; on a nested item it is refused as `unsupported` (outdent moves it to the outer list instead) |
| `setBlockType` list | `convertToList` on a paragraph or heading outside lists; inside a list item, the item's own kind is no change and another kind is refused as `unsupported` (no intent changes a list's type) |
| `insertBlock` | `insertBlock` before the next root block; a page body never ends with the new block (the controller adds the trailing paragraph the web would add) |
| `deleteBlock` | `deleteBlock` on a divider; a card is refused as `protected`, any other block as `unsupported` |
| `undo`, `redo` | The session's undo manager |

Model refusals map to display refusals: `protected-content` to `protected`; `missing-block` and `invalid-range` to
`invalid-range`; `invalid-text` to `invalid-text`; `invalid-attribute`, `invalid-mark` and `unsupported-structure` to
`unsupported`; `stale-projection` and `active-transaction` to `stale`. The controller never calls `apply` from a
subscriber; remote changes arrive in their own turn.

**Size.** No accepted edit may produce an update over 96 KiB, which keeps each journal row under the server's 128 KiB
limit with room to spare. Before anything is applied, the controller refuses as `too-large` an edit that inserts more
than 24,000 UTF-16 units, a structural edit whose copied content is larger than that (counting a fixed allowance for
each mark run, atom and block), and a paste or soft-break run over the [paste budget](#paste), which bounds its model
time. An edit of several intents also stops and is undone as soon as the updates it has written pass 96 KiB, and an
undo or redo step whose updates pass 96 KiB is withheld and refused as `too-large` too (see [Undo](#undo)). A row that
still exceeds the server's limit blocks the page as `too-large`.

**Selection.** The landing selection is the model's relative selection resolved with `resolveSelection`; a null
selection keeps the displayed one. Retyping, converting to a list, indenting and outdenting recreate the block and the
model puts the caret at its start: the controller keeps the caret at the offset the person had, in the block holding
the same text at the same place in the moved unit. Each undo step stores the relative selection from before the edit
and restores it.

**Batches and safety.** A coalesced group holds no hard break, since a hard break is its own model intent. A paste of
several lines, soft breaks and the first text typed into an empty Document run as one attempt of the editing context:
their updates are held back until the last intent succeeds, and a refusal half way puts the document back as it was
before the attempt, so nothing it wrote is shown, journaled or sent ([guarded steps](#guarded-steps)). Links that need
several intents check protection before the first. After each text edit the
controller compares the block text with what the view predicted; if they differ, the rest of the batch is refused as
`stale` rather than applied at offsets the person did not see. An empty Document shows one placeholder block
(`nibloft:empty`); text typed or pasted into it inserts the first paragraph.

**Commands.** The editor offers the web's shortcuts, the edit menu and the shortcut bar:

| Where | Commands |
| --- | --- |
| Hardware keyboard | ⌘B, ⌘I, ⌘U, ⌘⇧S strikethrough, ⌘E code, ⌘⇧H highlight, ⌘K link, ⌘⌥0 text, ⌘⌥1–3 headings, ⌘⇧8 bulleted, ⌘⇧7 numbered, ⌘⇧9 to-do, Tab and ⇧Tab in lists, ⌘Z, ⌘⇧Z, ⇧Return |
| Edit menu on a selection | Bold, Italic, Underline, Strikethrough, Code, Link; Open Link inside a link |
| Shortcut bar (`inputAssistantItem`) | Block type menu (Text, Heading 1–3, Bulleted, Numbered, To-do, Quote, Divider), indent, outdent, to-do check, undo, redo |
| Checkbox | Toggles the to-do |

The link prompt is a native alert. JavaScript validates the address with the read view's link rules.

## Paste

Paste inserts the pasteboard's plain text. Each line after the first becomes a new block, exactly as if Enter had been
pressed, so lines pasted into a list item become items. Rich text from other apps and Nibloft's own copies paste as
their plain text. Rich and multi-block paste need a fragment intent in the model and are later work.

Each further line is one `splitBlock` and one `replaceText`, and each soft break one `insertHardBreak` and one
`replaceText`. Every intent costs about the same: the model re-reads the root block it changed, and the model and the
display walk the whole Document once. A soft break also has its text block read again, and that block grows by two
inline parts with every break, so many breaks in one line cost more than as many lines. A split also copies the text
after the caret into the new block. The controller estimates a paste's model time before anything is applied, from
what Hermes measured on the simulator (`PASTE_COST` in `controller.ts`):

- per line or soft break, 1 ms, plus 3.5 µs for each block of the Document and 2.5 µs for each block of the root block
  the paste lands in, counting the model's blocks, lists and list items included;
- per line after the first, when the paste lands in a block at the top level of the Document, 1 µs for each top-level
  block, since each new line is a new top-level block and the model reads their list again;
- per soft break, 44 µs for each inline part its block holds at that moment;
- for the blocks every new line adds, which the later intents walk too, 6 µs for each line, times the number of lines.

A paste fits the budget when:

- it holds at most 24,000 UTF-16 units and at most 200 lines;
- its estimate is at most 500 ms, or it is two pieces (two lines, or one line with one soft break), as Enter or
  Shift-Return with text after it would be;
- the text it copies, counted as for structural edits, is under 24,000 units;
- the update it writes stays under 96 KiB; it is checked as it goes, and the paste is undone and refused if it passes.

A paste over budget is refused as `too-large` with nothing written. Typed text with soft breaks goes through the same
estimate and the same copy limit. Soft breaks are inserted last first, so the text after the caret is copied once, not
once per break. What the budget allows, and the largest accepted pastes measured in Hermes on the simulator (Release;
the median of each run's median, slowest single paste in brackets; four runs for the long Document, three for the
others):

| Document | Blocks shown (model, root) | Lines | Hermes | Soft breaks in one line | Hermes |
| --- | --- | --- | --- | --- | --- |
| Long Document, 42 items | 53 (112, 109) | 181 | 269 ms (289) | 88 | 409 ms (457) |
| Long Document, 416 items | 502 (1,085, 1,082) | 63 | 237 ms (252) | 50 | 272 ms (305) |
| Long Document, 5,000 items | 6,015 (13,028, 2,601) | 9 | 333 ms (471) | 8 | 298 ms (451) |
| Paragraphs | 50 (50, 1) | 200 | 170 ms (176) | 93 | 406 ms (437) |
| Paragraphs | 500 (500, 1) | 125 | 213 ms (226) | 79 | 345 ms (462) |
| Paragraphs | 6,000 (6,000, 1) | 18 | 394 ms (441) | 20 | 401 ms (431) |
| One list | 50 (101, 101) | 184 | 276 ms (287) | 89 | 420 ms (473) |
| One list | 500 (1,001, 1,001) | 67 | 263 ms (269) | 52 | 299 ms (332) |
| One list | 6,000 (12,001, 12,001) | 6 | 337 ms (481) | 5 | 338 ms (400) |

The long Document is the prototype's: lists of 1,000 numbered items, every fifth with a nested to-do. The editor
benchmark corpus measures its rows on every runtime run; the other rows come from a one-off run with the same code.
The review's cases stay refused: 300 or 1,000 soft breaks before a 10,000-unit tail are over the estimate, and 150
lines before that tail are refused when their copies pass 96 KiB.

## Undo

The session keeps one `Y.UndoManager` over the body fragment, tracking only `DOCUMENT_EDIT_ORIGIN`, with a 500 ms
capture window. Edit tracking stamps (`DOCUMENT_METADATA_ORIGIN`) and remote changes stay outside it. The history
lives as long as the session and is shared by the panes showing the page. Edits inside the capture window are one step
whatever their kind, as on the web; an edit of several intents (paste, link change, divider with its trailing
paragraph) is always one step.

Undo and redo write to the Yjs body directly, outside the model's guarded intents, so the editing context checks every
step before its update may leave the device:

- **Protected content.** A step whose changes would reach inside anything the model reports as protected or opaque is
  not run: both stacks are cleared, the controller refuses the request as `protected`, and a `state` delivery reports
  that nothing can be undone or redone. Since both stacks go, the steps before it go too. How far it reaches is listed
  below.
- **Divergence.** Yjs 13.6.33 can restore an item in a way other replicas decode differently from the replica that
  made it: the live document then reads "fiev" where every replica built from its updates reads "five" (upstream
  issue 864, open, with an unmerged fix; the redo code on Yjs's main branch is unchanged). The context therefore
  [guards the step](#guarded-steps) and compares the result with a mirror replica built only from released updates. If
  they differ, the step's update is withheld, the document is put back as it was before the step, both stacks are
  cleared, and the controller refuses the request as `undo-unavailable`.
- **Size.** A step writes again what it brings back: undoing the deletion of 60,000 units of Japanese or Chinese text
  writes an update of about 180 KB, more than the server takes. A step whose held updates pass 96 KiB is withheld the
  same way: the document is put back as it was before the step, both stacks are cleared, the controller refuses the
  request as `too-large`, and a `state` delivery reports that nothing can be undone or redone. Both stacks go because
  Yjs has no dry run for a step: its size is known only once it has run in the editing document, and putting that back
  means a rebuilt document with a new undo manager, whose stacks start empty (the old stack items refer to items of the
  replaced document). Keeping the step for later would not help, since it would be just as large then.
- **Remote changes.** Undoing a structural edit can delete a Yjs element together with content a peer added inside it,
  so a remote change that touches a block an undo or redo step affected clears both stacks. A remote change touches a
  block when it changes the block's children or attributes or deletes it. Keeping text steps across remote edits is
  later work.

**How far the protection check reaches.** The context looks at each Yjs type the step changes: a run of text (the
text of a text block between two inline elements), the children of a block, or a block's attributes. It refuses the
step when:

- an opaque block holds the changed type, at any depth: a block of an unknown type or with an unknown attribute, so a
  list a newer client gave an unknown attribute refuses steps in all of its items;
- a changed run of text holds protected text or an opaque inline anywhere, even away from the change. This is the
  model's own unit: it refuses typing anywhere in a run of text holding a mark it does not know;
- the step would delete a block or inline element that holds protected text or an opaque block or inline inside it.

Nothing else counts. Protected content in a sibling item, in another run of text of the same block (after a hard break
or an inline element), or anywhere else in the Document does not stop the step. So one protected item in a list does
not disable undo for edits in its sibling items, and a step that adds or removes a sibling item is allowed as long as
that item holds nothing protected. The undo tests cover each of these cases.

Until the session exists, `createEditingContext` (`context.ts`) creates the manager with the binding, and every
controller on that context shares its history: the selections, the checks and the stack clearing.

### Guarded steps

An undo or redo step, and an attempt of several intents (a paste, soft breaks, the first text of an empty Document),
run with every Yjs update they produce held back inside the editing context. After the step, the context applies the
held updates to its mirror, a replica that has received exactly the updates released so far, and compares the two
documents where the step changed them: the order of the items of every changed text and list and the winning value of
every changed attribute. If they agree, the updates fit in 96 KiB, and an attempt's result is accepted, the updates are
released to `onUpdate` listeners and the mirror. Otherwise the context builds a new `Y.Doc` holding what the editing
document held before, with a new client ID but the same item IDs and so the same refs, binds it, replaces the editing
document with it, and calls `onReplace` listeners. The held updates are dropped and never leave the device, and so is
everything else written while they were held, in any origin: the model's edit-tracking stamps, or an observer's writes.

The new document comes from the mirror when the held updates never reached it (a refused attempt, a step too large or
one Yjs failed in), and otherwise, for a step whose check applied them to the mirror, from the editing document as it
was before the step: every item below the state vector the step started from, deleted as it was then. That works
because Yjs collects nothing deleted while updates are held, whatever the origin, so every item is still there to be
read; once held updates are released, Yjs collects what they deleted. The mirror is then rebuilt from the new
document. Either way, peers' updates that the old document holds as pending, because an update they build on has not
arrived, are carried over: the session goes on applying updates as they come. The carry-over reads Yjs's
`store.pendingStructs` and `store.pendingDs`, declared in its typings but not documented; the pending tests in
`rebuild.test.ts` would catch a change, so a Yjs upgrade must run them.

Because Yjs collects nothing while updates are held, a released update can carry content deleted within the same step
or attempt: a transaction in an origin the undo manager does not track that inserts and deletes the same text releases
the deleted text in full, where Yjs would otherwise send a placeholder. No model path writes that way and replicas
decode the same document, but those bytes count toward the 96 KiB and the deleted text reaches the journal.

The session must keep this contract (written out in `context.ts`):

- journal and send only the updates `onUpdate` delivers, never those of `doc.on("update")`, and sync peers with
  `encodeReleased` rather than by encoding the editing document;
- apply server and peer updates to `context.doc` as read at that moment, and stop using a document once `onReplace`
  has replaced it (the session destroys it); nothing else, since pending updates are carried over and the released
  state is unchanged, so nothing needs to be requested or sent again;
- not read the editing document while a step runs; the controller runs each step synchronously.

The check adds little to an ordinary step: in Hermes on the simulator (Release, median of four runs), an undo of one
typed character took 5.7 ms in a Document of 500 blocks and 40.5 ms at 6,000, against 5.4 ms and 35.2 ms straight
through Yjs; at 6,000 blocks single runs of either ranged from 32 to 45 ms. Rebuilding from the document before the step
took 83 ms and 919 ms; in Node, rebuilding from the mirror takes about 70 % of the time that does (57 against 80 ms at
6,000 blocks). A rebuild also clears both stacks, since their items belong to the replaced document.

## Document state on the iPad

### The editing document

The session builds one `Y.Doc` per account and page: it creates the `default` fragment, applies the verified body
from the download queue (`queue.readDocument`), then every `document_updates` row of the page in sequence order, and
binds it with `bindDocument(fragment, { user, now }, { trailingParagraph: true })`. Each `Y.Doc` gets a fresh random
client ID. If Yjs reports pending structs or deletions after loading, the state is incomplete: the editor opens
read-only and the session fetches a full snapshot before allowing edits. A body larger than the 4 MiB reply limit
opens read-only. While a session is open it holds the page's download, so the body cannot be evicted under it.

The session records every update the document emits, by origin:

| Origin | Recorded as |
| --- | --- |
| `DOCUMENT_EDIT_ORIGIN`, `DOCUMENT_METADATA_ORIGIN`, the undo manager | Local journal row |
| The session's remote origin | Remote row (`origin = 'remote'`, acknowledged) |

### Server changes

Server state is merged into the editing document as ordinary Yjs updates with the session's remote origin, outside
any transaction or transaction listener. The editing document never joins a Hocuspocus room and never sends anything
except through the journal.

- **Polling.** While a session is open, in the foreground and online, it probes the page with the changes route every
  10 seconds and when it opens, reconnects or returns to the foreground. When the sequence moved, it requests a
  snapshot difference with the editing document's state vector (a full snapshot if the vector exceeds 4 KiB), applies
  it, and in one write stores it as a remote row and advances the page's head (`sequence`, `revision`). While a
  session is open, the download queue leaves that page's routine refresh to it; a journal write must not reset the
  queue's refresh deadline.
- **Live reads**, when added, use a separate replica that holds only server state, initialized from a full snapshot
  and joined with one SyncStep1. Every update it receives is applied to the editing document and stored as a remote
  row. The head advances only from a snapshot. A room reset or `4205` discards the replica and rebuilds it from a full
  snapshot; the editing document keeps what it has.
- **Body refresh.** When the queue publishes a newer body for an open page, the session applies the part its state
  vector lacks. Remote rows and acknowledged local rows are deleted once the body covers them (state vector and delete
  set). When the last pane closes, the session asks the queue to refresh the body.

The snapshot route can include browser typing that the server has not saved yet. If the server loses it, local
updates can depend on items it no longer has; the [refusals](#sending-and-refusals) recover from that.

### Journal

Local updates use the replica's `document_updates` table (`origin = 'local'`), so the existing checks for unsent work,
download retention, trash protection, account recovery and salvage cover them. A Document-owned table adds what the
sender needs:

```sql
CREATE TABLE document_edits (
  operation_id TEXT PRIMARY KEY,      -- the document_updates row
  page_id TEXT NOT NULL,
  session TEXT NOT NULL,              -- catalog session when queued
  generation TEXT NOT NULL,           -- restore generation when queued
  dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1)),
  typed TEXT NOT NULL DEFAULT ''      -- text the person entered in this update
) STRICT
CREATE INDEX document_edits_page ON document_edits(page_id)
CREATE TABLE document_heads (
  page_id TEXT PRIMARY KEY,
  generation TEXT NOT NULL,
  sequence TEXT NOT NULL,             -- last server sequence applied by the editor
  revision TEXT NOT NULL,
  blocked TEXT,                       -- refusal that stops sending
  blocked_catalog TEXT                -- catalog watermark at that refusal
) STRICT
```

Migration 603 adds `document_trash (page_id TEXT PRIMARY KEY, root TEXT NOT NULL)`: the pages whose unsent rows the
trash holds, with the trashed page that holds them (see [As built](#as-built)). Migration 604 adds
`document_draft_edits (operation_id TEXT PRIMARY KEY, page_id TEXT NOT NULL, typed TEXT NOT NULL)`: the text each save
of a page created on this iPad typed, by its row, or by the draft's creation ID for its plain-text buffer, and
`document_drafts.access_ended`: whether the draft's recovery text holds text kept when access to its page ended (see
[Drafts made on the iPad](#drafts-made-on-the-ipad)).

The migration takes the next free ID in the Document range (600–699) and is appended at the end of
`replicaMigrations` when its pull request is rebased for merge. IDs are allocated per owner, so parallel work in other
ranges never collides; only the append position changes, and the release-order transcript in the
[downloads README](../../downloads/README.md) follows it.

- **Queueing.** After each acknowledged batch the session writes one row: the batch's merged update, a lowercase
  UUIDv7 made at that moment, and its typed text. The write is issued in the same JavaScript turn as the
  acknowledgment, so rows commit in edit order. While a write is in flight, later batches join the next write. Display
  does not wait for the commit, so a kill in the interval of one replica commit between display and commit loses that
  batch; every committed edit survives. Moving to the background waits for pending writes.
- **Merging.** A row is marked dispatched in a committed write before its first request. Before dispatch, the sender
  may merge the undispatched rows that follow the last dispatched row into one row with a new UUIDv7, kept at the
  first row's sequence, up to 128 KiB. The server has never seen undispatched rows. Dispatched rows keep their ID and
  bytes until acknowledged. Rows without a `document_edits` row (drafts) are never merged.
- **Order and batches.** Rows are sent per page in sequence order, one request in flight per page, with 1 to 16 rows
  and at most 256 KiB per request. Acknowledgment marks the rows acknowledged and deletes their `document_edits` rows
  in one write, after rechecking the catalog session, generation and grant.

### Sending and refusals

The sender runs from the account's sync slot: 2 seconds after the last edit or 10 seconds after the oldest unsent edit,
whichever comes first; at once when a pane closes, the app moves to the background or the connection returns. The
interval grows with the Document's size so that sends stay under about 24 of the server's write units per minute. A
page is sent only when discovery advertises `documents.updates`, the catalog session and generation match the rows,
the catalog grants edit rights and no lock, the page is not blocked, and the replica is not awaiting restore
reconciliation. Draft pages also wait for their creation and write grant, as before. Every request rechecks these at
dispatch.

| Response | Action |
| --- | --- |
| Applied | Acknowledge the rows. |
| Network error, timeout or 5xx | The reply may be lost. Retry the same IDs and bytes with backoff. |
| `401 session_revoked` | Stop. The account flow ends the session; [access ends](#access-ends) applies to the rows. |
| `404 not_found` | Block as `gone`, make the editor read-only and refresh the catalog. If the page stays, retry the same IDs after the catalog changes; if it is removed, [access ends](#access-ends). |
| `423 locked` | Block as `locked`, make the editor read-only, retry the same IDs once the catalog shows the page unlocked. |
| `409 unsupported_page_type` | The body is no longer a Document: access ends for the editor. |
| `409 mobile_generation_changed` | Stop and follow [restore generation](#restore-generation). |
| `400 invalid_input` | Block as `rejected`. Offer Copy and Discard. |
| `400 invalid_document_update` | Send the batch's rows one at a time to find the first refused row, then block as `rejected` from that row on. Offer Copy and Discard. |
| `409 document_dependencies_missing` | Fetch a full snapshot. If the editing document holds server state the server now lacks, journal the difference between them (remote items only) as a new row ahead of the pending rows and send it first. After three attempts, block as `dependencies`. |
| `409 document_update_id_reused` | Give that row a new UUIDv7 in a committed write and send again. A second refusal blocks as `rejected`. |
| `409 document_update_expired` | Fetch a snapshot. If the server already contains the row's items and deletions, acknowledge it; otherwise give it a new UUIDv7 and send again. |
| `409 document_clock_skew` | Keep the rows and show that the iPad's clock is wrong. When the clock changes, give the refused rows new UUIDv7s and send again. |
| `413 payload_too_large` | Halve the number of rows per request, down to one. One row that is still too large blocks as `too-large`. |
| `413 document_too_large` | Block as `too-large`, make the editor read-only, offer Copy and Discard. |
| `429 too_many_requests` | Wait for `Retry-After`; same IDs and bytes. |
| `503 catalog_checkpoint_unavailable` | Retry after five seconds; same IDs and bytes. |

A refused batch changes nothing on the server, and Yjs ignores items it already has, so a row given a new ID after a
refusal cannot duplicate content. Discard deletes the page's unacknowledged rows and rebuilds the editing document
from the body.

#### As built

The journal and sender (`journal.ts`, `send.ts`, `migration.ts`) differ from the plan above in these points:

- **API.** `DocumentDrafts.journal.queue(entry)` writes one row per call and resolves with its ID once committed;
  `journal.settled()` waits for pending writes. `DocumentDrafts.sender` is the account's one sender:
  `flush()` sends at once, `edited(pageIds)` schedules, `retry(pageId)` clears a block, `resume()` ends backoffs and
  clock waits, `setRepair(pageId, repair)` supplies the difference for `document_dependencies_missing` and
  `settled()` waits for a running pass. `DocumentDrafts.requests` is the account's request budget (see Pace).
- **Refusals.** `UPDATE_REFUSALS` in `send.ts` is the server's table ("Refusals and limits" in
  `apps/server/src/mobile/documents/README.md`), row for row and in its order, keyed by status and code; a test
  compares the two. Only those responses, and the two cases at the end, can block a page: `404`, `423` and loss of
  edit rights until a newer catalog grants them (see Blocks), missing dependencies at the third refusal, and the
  content refusals, which last until Retry or Discard: `400 invalid_input`, `400 invalid_document_update` of one row,
  a second `409 document_update_id_reused` of a row that already got a new ID, `413 document_too_large` and
  `413 payload_too_large` of one row. `409 unsupported_page_type` ends access for an editor page (see Access ends) and
  blocks a draft as `rejected`. Every other failure retries the same IDs and bytes
  with backoff and offers no Discard: a timeout, a lost reply, `408`, `410`, `5xx`, a `404` without the server's code,
  any status the table lacks, and a listed status with a code the table lacks; a `413` without the server's code first
  halves the rows per request. Two cases keep the drafts' earlier rule: the connection layer's `forbidden` and
  `locked` without the server's code block like `423 locked` until a newer catalog grants edit rights, or Retry. The
  update route itself never answers `403`, but the mobile access layer in front of it can, before the route runs:
  `mobile_route_not_allowed`, `step_up_required`, `guest_forbidden` and `bad_origin`, which the connection layer
  reports as `forbidden`. `401` and the connection layer's terminal errors end the pass and leave the rows.
- **Pace.** Instead of a send interval that grows with the Document's size, the sender charges each request the
  server's write units (one per started 512 KiB of body and rows) and waits when 24 units were spent in the last
  minute. The snapshot, updates and changes routes also share 30 requests a minute per device session, recorded in
  the account's `DocumentRequestBudget` as they leave, after their last check: the sender's updates and its own
  snapshots (after `document_update_expired` and missing dependencies), and the downloads' snapshots and change
  probes (`downloadWire`, retries included). Downloads only record; they wait for the server's `429`. The sender
  sends only while fewer than 20 were made in the last minute, by anyone, which keeps 10 a minute for the editing
  session's change probes (one every 10 seconds) and the snapshots they call for. The editing session is not built
  yet; it must record its requests in the same budget and wait while it is full. Waits, schedules and both budgets run on a
  monotonic clock (`performance.now()`), so moving the iPad's clock neither stretches nor shortens them; the wall
  clock is used only for new IDs and the clock check below.
- **Scheduling.** Drafts are scheduled like editor rows, 2 seconds after the last save or 10 seconds after the oldest
  unsent one. Attaching the sender (app start, account switch) runs a pass at once, and a page a pass finds without
  a schedule, such as rows an earlier launch left, is sent in that pass. A send at once (pane close, background,
  connection return, Retry) skips the 2 and 10 second delays but not a page's backoff; `resume()`, on returning to
  the foreground and on connection return, ends the backoffs and clock waits first. `Retry-After`, the checkpoint
  delay, both budgets and the waits after `mobile_generation_changed` or missing dependencies always apply.
- **Passes.** A pass starts after the page that made the last request, so no page is always first. A failure that
  belongs to one page (its own `5xx`, timeout, lost reply or refusal) backs that page off, sending again at once and
  then after 2, 4 … 60 seconds, and the pass goes on with the other pages. Only failures that hold for every page end
  a pass: two pages in a row that fail in transport, `429`, the checkpoint `503`, an offline connection and a new
  restore generation. Errors while a refusal is handled follow the same rules: a Discard or catalog change under it
  ends work on that page for the pass without counting as a failure, a `429` from the snapshot route makes every page
  wait for its `Retry-After`, and any other snapshot or replica failure backs the page off and counts as a failure in
  transport.
- **Timeouts.** A timeout can mean the request is too large for the link, so the page's next request carries half the
  rows (16, 8, 4, 2, 1) and half the bytes, down to 16 KiB, after the backoff; rows merged from then on stay under
  the byte cap. The caps stay until the page has nothing left to send, Retry or Discard, so a slow link does not time
  out on every other request. The smallest request is one row: at most 128 KiB, or the byte cap for a row merged after
  the timeouts. If one row still times out, it is sent again unchanged with backoff. It never blocks and never gets a
  new ID, and the other pages go first.
- **Clock skew.** `409 document_clock_skew` is a wait, not a refusal. The page sends its head row alone, so the
  refusal names one row; the server looks up receipts before it checks the clock, so it holds none for that row
  under that ID. If the iPad's clock now reads earlier than the time in the row's ID, the clock was moved back since
  the ID was made: the row, and the rows after it that were never dispatched and whose IDs are ahead of the clock, get
  new IDs and are sent at once. Otherwise the row keeps its ID and is sent again after 30 seconds, doubling up to five
  minutes, and at once when the iPad's clock changes, the connection returns or the app returns to the foreground. A
  page created on the iPad stores the wait with `blocked = 0`, so the sidebar never lists it as unsaved work. While
  the rows can be sent, the reader shows `documentReader.draft.clock` with Retry; the text stays editable and neither
  Copy nor Discard is offered. Once they cannot (edit rights lost, page gone), the reader shows that state with Copy
  and Discard, and the wait shows again if a newer catalog grants edit rights. A request that goes through clears the
  wait.
- **New IDs.** A row that was ever dispatched keeps its ID until acknowledged unless the server refused that row in a
  way that proves it holds no receipt for it: `document_update_id_reused` of that row alone (the receipt binds other
  bytes or another page), `document_clock_skew` of that row alone (receipts are checked first), or
  `document_update_expired` when a snapshot lacks the row's items or deletions (a receipt exists only for bytes the
  body holds, and Yjs never forgets an item it integrated). Retry and Discard never give new IDs. Undispatched rows
  get new IDs when they merge, and repair rows are new rows. Restore reconciliation (below) is the only other place.
  Known limitation: a clock refusal proves that the server holds no receipt at the moment it refuses. If an earlier
  request carrying the row timed out on the iPad and the server processes it later, after its clock has moved on, the
  row exists under both IDs. Yjs ignores items it already holds, so no content is duplicated. `id_reused` and
  `expired` have no such case: the server can never accept the row under the old ID later.
- **Blocks.** A page created on the iPad keeps its block in `document_drafts`, where the reader, Retry and the
  sidebar's recovery list read it. Other pages use `document_heads`; a head written only for a block has sequence `0`
  and an empty revision. `locked` and `forbidden` clear once the catalog watermark has changed since the refusal and
  grants edit rights again. `gone` clears that way once for an editor page, because a newer catalog that lists the
  page as writable contradicts the refusal and an access refusal changes nothing on the server; a second `404` for
  the same head row lasts until Retry. A page created on the iPad keeps `gone` until Retry, as before.
  A draft refused with `unsupported_page_type` blocks as `rejected` until Retry or Discard.
- **Refusals of a batch.** `invalid_document_update`, `document_clock_skew` and `document_update_id_reused` on a
  batch of several rows resend its rows one at a time from the head, so the refusal names one row. A halved row limit
  after `413` stays for the page until Retry, Discard or the page has nothing left to send.
- **Missing dependencies.** Without a repair from the session, the sender fetches nothing, backs off 5 then 10
  seconds while the catalog refreshes, and blocks as `dependencies` at the third refusal. With a repair, it fetches a
  snapshot, journals the repair's update ahead of the pending rows and sends again.
- **Merging** joins the typed text of the merged rows. Journal rows whose update another feature deleted are removed
  at the next pass.
- **Restore reconciliation** (`reconcile` in `send.ts`, `knownServerState` and `reconcileDocumentRows` in
  `access.ts`). Before it sends a page, the sender looks for editor rows of another catalog session or restore
  generation. While there are any, none of the page's rows is sent or merged. The rows are measured against the base,
  what the iPad knows the server holds of the page in the catalog's generation:
  - after signing in again (the session changed, the generation did not), the downloaded body together with the
    page's remote and acknowledged rows: the server took them in this generation. For a catalog page none is of an
    earlier one, because a generation change deletes them from the replica; a database row's body has no such purge
    yet (see [Not yet supported](#not-yet-supported)). A body downloaded before a row was acknowledged lacks that row, and
    a row typed on top of it can only be placed on top of it;
  - after a restore (the generation changed), the new generation's downloaded body alone: what the server took in the
    old generation, the old acknowledged and remote rows included, is not known to be in the body it was restored to.
    For a catalog page the catalog's purge has deleted those rows already;
  - a snapshot from the server (inside the request budget) when nothing is downloaded, when the downloaded copy is
    incomplete, or when it cannot place every row: the editing session may have received server content the stored
    copy lacks (a web edit after the download), so no row becomes recovery text before the server's own copy has been
    asked for.

  One write, after rechecking the catalog's session and generation, applies the rows in sequence order to a scratch
  document built from the base:
  - a row that changes nothing and leaves nothing pending is on the server already: it is deleted and never sent again;
  - a row that integrates and adds something gets a new UUIDv7 and the catalog's session and generation, keeps its
    bytes and sequence, and counts as never dispatched;
  - from the first row that leaves pending structs or deletions, or cannot be applied, every row becomes recovery text,
    rows already of the catalog's session and generation included: they come after a row that cannot be placed, so
    they were never dispatched (the sender holds every row back while an older one waits), and their typed text is
    kept like the others';
  - rows of the catalog's session and generation before that point keep their IDs.

  The head is deleted. After signing in again the remote and acknowledged rows stay, as the server's copy they are,
  until a body covers them; after a restore they are deleted. A page created on this iPad whose draft is of an earlier
  restore generation keeps the drafts' rule and is not reconciled: its text is offered with Copy and Discard. Its
  draft of an earlier session in the same generation is reconciled like editor rows (see
  [Drafts made on the iPad](#drafts-made-on-the-ipad)). A base that is itself incomplete changes nothing. Why this is safe against the server's receipts: the
  server keys them by user, device session and restore generation, and checks the generation before it looks one up
  (`apps/server/src/mobile/documents/store.ts`). A restore starts a new generation and signing in again a new session,
  so in the key space the iPad now sends in, the server holds no receipt for any ID the iPad made before. Old IDs are
  never sent again and new IDs were never sent before, so no ID is reused. A row whose content the base already holds
  is not sent at all. A row the server applied without the iPad learning of it (a lost reply) is in a snapshot but not
  in a downloaded body, so it can be sent again under a new ID; the server then holds it under two IDs, but in two
  session key spaces, where it never compares them. A row sent under a new ID can carry items the server already has;
  Yjs ignores items it holds, so no content is duplicated. Limits: a restore that rolls a body back to before rows the
  server had acknowledged loses those edits, because acknowledged rows are gone from the iPad; rows merged before the
  iPad learned of the new generation are placed or recovered as one row.
- **Trash.** A page that leaves the catalog while the sidebar's trash lists it, or lists a trashed page above it
  (found through the parents in the previous catalog), keeps its unacknowledged rows with their IDs and bytes. Editor
  rows block as `gone`, and `document_trash` records the trashed page that holds them. A page created on this iPad
  also keeps its acknowledged rows, which its draft is edited on, and is held while its draft lasts, with or without
  unsent rows, so an empty draft restored from the trash takes typing again. When a newer catalog lists the page
  again, the hold is released and the `gone` block clears as above: the rows are sent with the same IDs, after
  reconciliation if the generation changed meanwhile. A page listed again as something other than a Document (a
  restore can bring back an older page type) has nothing to send its rows to: access ends for it in the write that
  releases the hold. While a draft is in the trash with unsent text, the sidebar's recovery list offers it, as it
  offered a removed draft before. When the trashed page no longer shows in the trash (deleted for good, or the trash
  emptied), access ends. The trash lists the first 50 trashed pages, and only to readers with full access, so a page
  it does not confirm counts as removed and access ends at once: the person keeps the typed text rather than rows the
  iPad may never be able to send.
- **Access ends** (`endDocumentAccess`, `endDocumentBody`, `endAccountDocumentAccess` in `access.ts`) runs in the same
  write as the purge when the catalog removes a page for any reason but the trash, when its trashed page leaves the
  trash, when a page stops being a Document (in the catalog, or on `409 unsupported_page_type`, which then refreshes
  the catalog), and in the account recovery scrub when the session ends for good. Editor rows become recovery text;
  the page's journal rows, head and trash hold are deleted, and the catalog's purge deletes the body, remote and
  acknowledged rows, snapshot and search entries as before. The write removes the page's row from the search index.
  When it ends access to one page, its search entries are deleted in it (unless the page has more entries than one
  purge batch); when it ends access to several, it retires them instead (`purgeSearchPage`), and their text stays in
  `replica_search_entries` until `finishSearchPurges` deletes them, one page per write. Either way the index has no
  secure-delete, so the page's words stay in older index segments until `finishSearchPurges` rewrites the index
  (`optimize`, see [the search README](../../search/README.md)). The sync engine runs it right after the catalog's
  write commits and at its start; after a kill in between, at the next sync or launch. No query matches a removed row
  or a retired entry, and a hit needs the page in the catalog, so search never returns them. Even after the cleanup,
  earlier versions of the database pages that held the text stay in the replica's write-ahead log
  (`replica.sqlite-wal`) through passive checkpoints, until the truncating checkpoint when the replica is closed.
  Nothing in the app reads them, and search never returns them. This is how every revoked page has been treated since
  the page search index (migration 402); a truncating checkpoint after the cleanup is a follow-up. The account
  recovery scrub leaves nothing on disk. A page created on this iPad ends the same way, in the same write
  (`endDraftAccess`): its unsent draft rows and its plain-text buffer become recovery text holding what each save
  typed, the rows, their typed text and the buffer are deleted, and the draft retires (see
  [Drafts made on the iPad](#drafts-made-on-the-ipad)).
  `DocumentDrafts.watchAccess(id, { session, generation }, ended)` calls `ended` once when the page stops being a
  Document this account may read in that session and generation; the editing session will use it to close and destroy
  its document. All of this covers catalog pages only. A database row's Document body (a row that is no catalog page)
  gets none of it: when its database leaves the catalog or the row leaves its selection, `purgeDatabasePage` clears
  the database's projections but never touches `document_updates`, so its editor rows, remote and acknowledged rows
  stay, nothing becomes recovery text and nothing is offered (see [Not yet supported](#not-yet-supported)).
- **Recovery text.** A page's recovery update is its row of `sync_detached_updates` with operation ID
  `recovered-text`: a fresh Yjs document whose plain paragraphs hold the recovered rows' typed text, joined in
  sequence order as merging joins it. Text recovered later for the same page follows on a new line; the text never
  starts with an empty line, though the line breaks between rows stay. Rows that typed nothing (formatting, deletions,
  moves) leave no text. The sidebar's recovery list includes these pages, and the reader shows the text with Copy and
  Discard and no Retry: `documentReader.draft.gone` when the page left the catalog. When it is still there, the page
  shows below the text, which says `documentReader.draft.ended` when the draft of a page created on this iPad records
  that access ended (`access_ended`, set when an access end kept text and cleared by Discard), and
  `documentReader.draft.dependencies` otherwise: for editor rows, editor rows recovered on a page whose draft retired
  normally included, and for a draft whose rows could not be placed after signing in again. The account recovery export
  offers the same: each page's unsent editor and draft rows as one update with operation ID `unsent-text` that holds
  only their typed text, and the recovery update as stored. No other row is exported as bytes. When a damaged
  replica's `document_edits`, `document_draft_edits` or `document_drafts` cannot be read in full, the export lists it
  as unreadable; a row whose typed text was lost gives the text it inserted if it changed nobody else's text, as a
  draft row written before migration 604 does (see [Drafts made on the iPad](#drafts-made-on-the-ipad)), and nothing
  otherwise. Without a readable `document_drafts`, no row set aside in `sync_detached_updates` gives text, since any
  of them could be a plain-text buffer. A replica whose migration ledger shows it never applied migration 602 has no
  journal, and nothing of it is unreadable. The recovery update is unsent work through the sync feature's registration
  (`pendingSyncWork` counts every `sync_detached_updates` row), which `sync/native.ts` registers at startup: without
  it, the storage layer would delete a replica that holds nothing else unsent. Tests of these flows register it as the
  app does.

Draft rules that differ from the old draft sender:

| Response | Old draft sender | Now |
| --- | --- | --- |
| `409 document_update_id_reused` | Blocked as `rejected`. | The row alone gets a new ID once; a second refusal blocks as `rejected`. |
| `409 document_update_expired` | Blocked as `rejected`. | Acknowledged if a snapshot holds the row, otherwise sent under a new ID. |
| `409 document_clock_skew` | Blocked as `rejected`. | A wait shown as `clock` (see Clock skew). |
| `413 payload_too_large` | Blocked as `rejected`. | Fewer rows per request; one row still too large blocks as `too-large`, shown as `rejected`. |
| `400 invalid_document_update` of a batch | The page blocked as `rejected`. | Rows resent one at a time; the page blocks as `rejected` at the refused row. |
| `400` or `409` with a code the table lacks | Blocked as `rejected`. | Retried with backoff. |
| `413` without the server's code | Blocked as `rejected`. | Fewer rows per request, then retried with backoff. |
| `410`, or `404` without the server's code | Blocked as `gone`. | Retried with backoff. |
| `5xx`, timeout, lost reply, `408` | Sent again at the next flush. | Backoff 0, 2, 4 … 60 seconds; a timeout halves the next request. |
| `429 too_many_requests` | Sent again at the next flush. | Every page waits for `Retry-After`. |
| `503 catalog_checkpoint_unavailable` | Sent again at the next flush. | Every page waits at least five seconds. |
| `409 mobile_generation_changed` | That page waited 5 seconds, doubling, and the catalog refreshed. | The same wait, and the pass ends for every page. |
| `401 session_revoked` | Sent again at the next flush. | The pass ends; the account flow handles the session. |
| Pacing | None. | 24 write units and 20 of the session's 30 requests a minute. |
| Schedule | Flushed by the reader and after each sync. | Also 2 seconds after a save, 10 after the oldest unsent save, and at launch. |

Unchanged for drafts: `404 not_found` blocks as `gone` until Retry; `forbidden` and `locked` clear on a newer catalog
that grants edit rights; `invalid_input`, `unsupported_page_type` and `document_too_large` block as `rejected`;
missing dependencies block as `dependencies` at the third refusal, because a draft has no session to repair from;
Retry sends the same IDs; draft rows are never merged.

### Restore generation

A new restore generation, seen in the catalog or as `mobile_generation_changed`, closes the editing document; the
pane shows the read view until the new generation's body has downloaded. The sender then reconciles the old rows in
one write: acknowledged and remote rows are deleted; unacknowledged rows are applied in order to a scratch document
built from the new body. Each row that integrates without pending structs or deletions gets a new UUIDv7 under the new
generation and keeps its bytes and sequence. From the first row that does not integrate, the rows move to recovery as
typed text. The session then reopens. A new catalog session for the same account, after signing in again, is
reconciled the same way, except that the base also holds the acknowledged and remote rows, which stay (see Restore
reconciliation under As built). This covers catalog pages. A database row's Document body is not purged when the
generation changes: its acknowledged and remote rows of the old generation stay, and the base of a later sign-in would
count them as the new generation's (see [Not yet supported](#not-yet-supported)).

### Access ends

A page moved to the trash keeps its unacknowledged rows, blocked as `gone`, until it is restored (sending resumes with
the same IDs once the body is back) or deleted permanently. When the catalog removes the page otherwise, the page
stops being a Document, or the account's session ends terminally, the iPad keeps no server content for the page. In
the same write as the purge, unacknowledged editor rows, and the unsent rows of a page created on this iPad, are
replaced by one recovery update in `sync_detached_updates`: a fresh Yjs document whose plain paragraphs hold only the
rows' typed text. Their bytes are not kept, because a structural edit's update can carry copies of other people's
text. The body, remote rows,
acknowledged rows, head and search entries are deleted, and an open session closes and destroys its document. The
recovered text appears in the sidebar's recovery list and in the account recovery export, with Copy and Discard. A
database row's Document body is not covered yet (see [Not yet supported](#not-yet-supported)).

### Kill, relaunch and lost replies

After a kill, the session rebuilds the editing document from the body and the journal. Dispatched rows are sent again
with the same IDs and bytes, and the server answers a replay with the saved outcome; undispatched rows may be merged
first. A lost reply is the same case without the relaunch. A replica restored from a device backup stays read-only
until the account is reconciled.

## Drafts made on the iPad

Pages created on the iPad keep their `document_drafts` lifecycle: creation and grant preconditions, retirement once the
body covers every acknowledged row, refusal, recovery text and Copy and Discard. Their existing journal rows are plain
Yjs updates of the same body, so they carry over unchanged. The editor's sender replaces the draft sender, so one loop
sends every page in sequence order and a draft's rows and later editor rows stay in order. Where its rules differ
from the old draft sender's is listed under [As built](#as-built).

While the gate is off, `LocalDocument` keeps editing drafts as plain text. Once it is on, drafts open in the native
editor like any Document: the editing document starts from the downloaded body, if any, and the draft's rows. An empty
Document shows one placeholder block that exists only in the display; the first text typed into it inserts a
paragraph. Drafts with recovery text keep showing it with Copy and Discard. `LocalDocument` and the plain-text editing
in `draftText.ts` are removed with the release switch; `draftParagraphs` and `draftText` remain for reading recovery.

### Typed text, access and sessions

A draft row can carry other people's text. The plain-text editor turns a line into new items of the iPad's when the
person presses Enter inside it (the end of the line moves to a new paragraph) or edits it into another line character
by character. So a draft keeps what each save typed, as editor rows do, and nothing else outlives access to the page.

- **Typed text.** Each save records, in its write, the characters it added to the text the person saw
  (`addedText` in `typed.ts`, `document_draft_edits`, migration 604). A save holds the whole text, so what it typed is
  inferred, and one save can hold several changes: a drag inside the field, keystrokes coalesced while an earlier save
  was written, typing after refused saves. The rule: after the common start and end of the two texts, one stretch of
  the old text was replaced by a stretch of new. If nothing was replaced (an insertion, Enter included), the new
  stretch is recorded; if the new stretch shares no character with the old one (a deletion, or a replacement by fresh
  characters), the new stretch; if the old text from the common start on survives whole and in order in the new text
  (insertions only, at one place or several, such as Enter in someone else's line and typing at its end), what is left
  of the new text once the old is taken out of it, matched from the start, so Enter in "…here" followed by " and mine"
  records `\n and mine` and the moved end of the line nothing. Otherwise the save removed characters and added some of
  the ones it removed, and nothing is recorded. Whatever the save did, the record never holds more of a character than
  the save added to the text, so never a character the person did not type or paste in that save; where that and
  recording every typed character conflict, typed text is dropped (see What is lost). The rule is linear in the length
  of the text. In a simulation of iPad typing it kept every typed character with one save per keystroke, 93 % with
  autocorrect on one word in ten, about 90 % in a realistic mix of autocorrect, pastes over a selection and retyping,
  and 76 % when dictation revised one phrase in five. A tighter rule that keeps more is a possible later improvement:
  inside the replaced stretch, record the new text less as many of each character as the old text held. The plain-text
  buffer kept when a formatted body arrived during an edit records each save against the
  buffer's previous text, or the editor's base for its first save, and nothing when neither is known. The record goes
  with its row: renumbered with it, deleted when it is acknowledged or discarded.
- **Access ends** in the purge's write, the account recovery scrub's, or wherever editor rows end (`endDraftAccess`).
  The draft's unsent rows give their typed text, joined in sequence order as typed, after the rows an earlier build
  set aside (see below); the buffer's text follows. Each of the three starts on a line of its own. That text becomes
  the page's recovery update, the rows, their records, the buffer and its row in `sync_detached_updates` are deleted,
  and the draft retires, noting that access ended. Text that is only whitespace is not offered. A kill inside that
  write leaves everything as it was, and the next catalog or the next run of the scrub ends access once. A replica an
  earlier release scrubbed, with the person's choice still pending, kept its draft rows: the next time the choice is
  prepared, `endAccountDocumentAccess` runs once in the same write as the other steps later releases added, and the
  recovery journal records it (`documentScrubbed`) only after that write commits.
- **Granted again.** A draft that retired when access ended stays retired and takes no more typing. The earlier text
  stays in the recovery list, and the reader shows it above the server's body with `documentReader.draft.ended` ("Access
  to this page ended while these edits were unsent, so they weren't sent. Copy them or discard them."). After Discard,
  today's build shows the page read-only with "Continue editing on the web"; only with the editor switch on (see
  [The gate](#the-gate)) does the page open in the editor, where new typing goes against the server's body.
- **Signing in again.** A draft of the previous catalog session in the same restore generation that holds unsent rows
  is reconciled by the sender like editor rows ([Restore reconciliation](#as-built)), against the downloaded body and
  the draft's acknowledged rows, or a snapshot: rows the server holds are acknowledged, the others get new IDs, and the
  draft joins the new session in the same write. Until then the draft is not offered and refuses saves. If one of its
  rows cannot be placed, none is sent: the rows not on the server become recovery text and the draft retires. A draft
  of an earlier restore generation, or one without unsent rows, joins the new session in the catalog's write; the
  former shows its text with Copy and Discard and is never sent. A draft of the previous session that the trash holds
  is in the recovery list while it is there, and is reconciled once the page is restored.
- **Rows written before migration 604** (builds up to 11) have no typed text. Such a row gives the text it inserted
  only if it changed nobody else's text (`ownRowTexts` in `typed.ts`): it inserts items of one client only, and the
  only items it deletes are of clients that wrote such rows on this iPad and changed nobody else's text either. A
  row's delete set also holds what was deleted before it was written, so the deletions of the rows it was written on
  (rows holding an item it is placed next to or inside of, other than rows holding one of its own items, such as the
  same row given twice) are taken out first. A paragraph such a row starts after another one gives a line break before
  its text, so two rows that each added a line give two lines, as recorded rows do. A plain-text buffer of an earlier
  build gives nothing: it holds the page's whole text as the person saw it. Rows an earlier build set aside in
  `sync_detached_updates` when access ended become recovery text by the same rule in the next catalog write, without
  a draft row only by their recorded text. In the same write, a draft whose access ended on the earlier build ends as
  above ([After the upgrade from build 11](#after-the-upgrade-from-build-11)). The write touches nothing else: a draft
  the catalog lists again keeps its rows and stays a draft, and its rows are sent with the IDs and bytes the earlier
  build would have sent. When every row has its record, the rule for older rows is not run at all, so its cost, which
  grows with the square of the number of rows, applies only to replicas an earlier build wrote.
- **What is lost.** Formatting: drafts are plain text, and so is their recovery text. Text deleted from the server's
  copy is not restored. Text typed and deleted again before it was sent is still offered, as for editor rows. Pasted
  text counts as typed. Of recorded saves, the rule above drops: moved text, the person's own included; everything a
  save typed when the same save also moved, swapped or deleted text elsewhere; a replacement sharing a character with
  what it replaced (autocorrect, a paste over a selection); and the buffer's saves when neither its previous text nor
  the editor's base is known. Of rows written before migration 604: a row that pressed Enter in, replaced or deleted
  someone else's text gives nothing, the characters typed with it included; so does a row saved after someone else's
  deletion reached the iPad, which it cannot tell from its own; and so do an earlier build's buffer, a row whose bytes
  cannot be decoded, and a row an earlier build set aside without a draft row.

### After the upgrade from build 11

Build 11 (0.2.0, whose migrations end at 601) did not retire a draft when access to its page ended. Its purge copied
the unsent rows into `sync_detached_updates`, deleted the rows, the body, the frame and the acknowledged create command,
and kept the draft unretired with its plain-text buffer. Both can hold other people's text. Every catalog write runs
`settleDrafts` after writing the catalog's frames and before it clears acknowledged commands. There, a draft whose
access ended on an earlier build (`accessEndedEarlier`) ends as this build's purge would have ended it
(`endDraftAccess`). Such a draft:

- is unretired and not a database row's;
- has rows set aside or a buffer, which only follow a downloaded body, so the catalog listed the page once;
- is neither listed by the catalog nor held by the trash;
- has no create command in the outbox, in any state.

| State on build 11 or on this build | What `settleDrafts` does | Why |
| --- | --- | --- |
| Created offline: create command `queued` | Nothing; its rows are sent once the page is listed | The command is in the outbox, and the page was never listed |
| Create dispatched, reply lost (`sent`) | Nothing | As above |
| Create refused and waiting to be sent again (`not_sent`) | Nothing | As above |
| Create acknowledged before the next catalog (`applied`) | Nothing in that write, which then deletes the command; nothing in later ones | Never listed, so no rows set aside and no buffer |
| Waiting for the creation and write grant (not listed, the parent grants creation) | Nothing | The create command is in the outbox |
| Listed, with or without a buffer | Rows set aside become text; the draft keeps its rows and buffer | The person still reads the page |
| Held by this build's trash | Rows set aside become text; nothing else | The trash keeps the draft until the page is restored or deleted |
| Access ended on build 11, rows set aside or a buffer | Ends: typed text kept, rows, buffer and set-aside rows deleted, draft retired | The state build 11 left in place of this build's end of access |
| Access ended on build 11 while its create command waited (`sent`, `not_sent`) | Rows set aside become text; the draft and its buffer stay until the command resolves: the write after the one that deletes an acknowledged replay ends it, and so does the write after a refused command is discarded | The page may still be created or listed again, and its rows sent |
| The same for a page the gallery created, its command acknowledged after access ended | As above, until the person dismisses the gallery's acknowledgment, which the outbox keeps until then | As above. Build 11's purge deleted a gallery command acknowledged before access ended with the page's other acknowledged commands, so such a page ends in the first write |
| Moved to the trash on build 11 | Ends | Build 11 had no trash hold and purged it as removed |
| Access ended on build 11, nothing unsent and no buffer | Nothing; it retires as any draft once a body covers it | Nothing to keep, nothing of anyone else's |
| Access ended on build 11 and granted again before the upgrade | Listed: rows set aside become text, and what was typed since is sent | As listed |
| Access ended on build 11, then granted again after the upgrade | Ended in the first write; the reader then shows the text with `documentReader.draft.ended` above the body | As access ended |
| Draft of an earlier catalog session or restore generation | Ends when access ended as above, otherwise as its other state | Its rows were never sent on build 11 either |
| A database row's draft | Rows set aside become text; nothing else | The catalog does not decide its access |

A kill inside the write leaves everything as it was, and the next catalog write ends the draft once.

What the reader shows of such drafts:

- **A buffer out of reach.** For a draft with a buffer whose page is neither listed nor held by the trash, the reader
  shows the buffer only as the text an end of access would keep (`shownBuffer`, `endedDraftText`), whatever its create
  command's state, so none of another person's text in a buffer build 11 kept. Nothing stored changes: while a create
  command waits, the buffer's text and bytes stay in the replica (`document_drafts.recovery_text` and its row in
  `sync_detached_updates`) until the command is sent or discarded and a catalog write ends the draft. Discard, offered
  with that text, ends the draft at once and deletes them. A page never listed has no buffer and reads as before.
- **Before the first catalog write after the upgrade**, a draft whose access ended on build 11 reads as that write will
  keep it (`endedDraftText`), with `documentReader.draft.gone`, and as nothing when nothing would be kept. The sidebar's
  recovery list still offers such a draft until that write even when nothing would be kept, and opening it then shows
  nothing.
- **Right after leaving a space**, before the next catalog confirms a remaining grant, the draft reads as without
  access, with `documentReader.draft.forbidden` and Retry, as on build 11, its buffer shown as above.
- The reader never decodes the bytes of rows an earlier build set aside, only their typed text by the rule above, and
  it shows a buffer out of reach only as the text its saves recorded, which for a buffer build 11 kept is nothing.

## The gate

`gate.ts` decides whether a pane opens the editor:

```text
editable(page) = discovery advertises documents.snapshot, .changes and .updates
             and the catalog grants edit rights without a lock
             and (DOCUMENT_EDITOR_RELEASED
                  or (an editor check build and the account's issuer is a loopback address))
```

`DOCUMENT_EDITOR_RELEASED` is a constant, `false` until the acceptance harness passes and the owner approves the
release. Editor check builds are Debug builds and builds made with `NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK=true`;
`app.config.ts` refuses that variable for the App Store bundle identifier. No build can therefore edit a Document on a
real server before the release switch. When `editable` is false, `DocumentReader` draws the page exactly as before.
Unit tests inject the gate; the Node harness drives the session directly and never consults it. `DocumentReader`
makes the choice, so the shell mounts it unchanged. Full rows pass their properties as the editor's header; the row
inspector's preview keeps the read view.

## Acceptance harness

The harness proves that a real web client and the iPad's model can edit the same Document at the same time without
losing a confirmed edit, duplicating anything, keeping data after access ends or dropping content the iPad does not
know.

- **Where.** `apps/mobile/test/document/mixed/`, in a Vitest project of its own run with
  `pnpm --filter @nibloft/mobile test:mixed`, outside the default `pnpm test`.
- **Server.** A throwaway local server from `startConnectionServers({ webDir })`, serving the web app built once per
  run, with WebSocket upgrades forwarded to the collaboration route.
- **Web client.** Headless Chromium through Playwright, signed in with a session cookie, typing into the real TipTap
  editor and reading it from the page.
- **The iPad's model.** The app's own TypeScript under Node: replica storage with the Node SQLite driver, the
  connection client with the fixture transport and its fault injection (offline, dropped replies), catalog sync, the
  download wire, and the editor session and controller driven by scripted `edits` batches as Swift sends them. No
  React is involved.
- **Assertions** compare the server's Yjs state, the browser's document and the iPad's projection, and read the
  replica's tables directly. Every typed run carries a unique token, so "exactly once" is a count.

| Scenario | Assertion |
| --- | --- |
| Both clients type in the same and in neighbouring paragraphs, online | All three states converge; each token appears exactly once and in its typed order. |
| The web adds a table, a callout, an image and a plugin block; the iPad types, splits and joins around them and tries to delete across one | The blocks' Yjs item IDs and encoded bytes are unchanged, the browser still draws them, the iPad shows cards, the delete is refused. |
| The web comments on a passage; the iPad types before, inside and after it and splits the paragraph after it | The comment's anchor resolves to the expected passage on the server and in the browser; an untouched passage still matches its quote. |
| The iPad edits offline while the web edits; the iPad reconnects | Convergence; each iPad token appears once; one receipt per sent row. |
| Kill and relaunch: the iPad edits offline, its replica is abandoned without closing and reopened from the same files, then reconnects. Also killed after dispatch and before the reply. | Every committed edit is visible after relaunch and reaches the server once; a replayed row returns its saved outcome and adds no history credit. |
| Lost reply: the transport drops the reply to an applied request | The retry uses the same IDs and bytes; the body and receipts are unchanged by the replay. |
| Revoked grant: the owner removes the iPad user's access while the iPad holds unsent edits and an open session | The replica holds no body, remote or acknowledged rows, head or search entry for the page; no server-authored token appears in any table; the recovery update holds only the iPad's typed tokens; the session is closed. |
| History restore in the browser while the iPad edits offline | Convergence; iPad edits at surviving parents are visible; nothing is duplicated. |
| Restore generation rotated while the iPad holds unsent edits | Integrating rows are sent once under the new generation with new IDs; the others are in recovery; no old ID is reused. |
| Locked page, page moved to the trash and restored | The editor turns read-only and resumes with the same IDs. |

**Fixtures per block family.** Each family has a web-authored fixture, generated with the web's real extensions like
the model's fixtures, and an iPad-authored one. Each checks the iPad's display snapshot, the iPad's edit script, the
resulting web document, and that the web opens the iPad's result without writing anything.

| Family | Covered |
| --- | --- |
| Paragraphs | Typing, replace, split, join, alignment and colour kept |
| Headings 1–3 | Type changes both ways, Enter at start and end |
| Bulleted, numbered, to-do lists | Nesting, continuation paragraphs, `start` and numbering type, check, indent, outdent, Enter on an empty item, Backspace at the start |
| Quotes | Nested list inside, nested quote, Enter, Backspace lift, insertion |
| Dividers | Insertion, deletion, Enter on a divider |
| Hard breaks and marks | Bold, italic, underline, strikethrough, code, link, text colour, highlight, overlapping marks |
| Inline atoms | Mentions, dates, page links, link chips and inline maths kept, deleted as a unit, text typed beside them |
| Protected content | Unknown marks and attributes, opaque inline content and every opaque block family above: kept and refused |

**What the simulator and an iPad add.** The Node harness does not run Swift. The simulator check
(`scripts/ios-document-editor-check.mjs`, against a local fixture server) covers batching with the real controller (a
burst during a remote edit, typing in a 5,000-item list), marked text during remote patches, paste, the shortcuts,
menu and shortcut bar, atoms and cards, read-only mode, VoiceOver labels, and a SIGKILL while typing followed by a
relaunch that shows the text and sends it once. A physical iPad measures hardware keyboard latency on the M4 and M1
iPad Air and checks Scribble and dictation.

## Performance

The input bridge with one edit in flight measured 16.4 ms median and 16.5 ms p95 for steady typing on an iPad Air
11-inch (M4) in Release, and 50.9 ms median and 76.2 ms p95 for a nine-key burst during a remote edit, rising one
frame per queued key. Batches take every key typed while a batch is in flight, so a burst costs about one more frame
however long it is. The target is p95 under 100 ms from key to display.

The model takes 11.0 ms median and 18.0 ms p95 for a keystroke in one 5,000-item list on the same iPad, against a
16 ms budget; every other measured workload is under it. This is accepted for the first release:

- It is two milliseconds over a frame in an extreme Document, and remains far inside the 100 ms target.
- When the model falls behind, the keys that queue are coalesced into one model edit in the next batch, so latency
  stays bounded instead of growing with the burst.
- The remaining cost is the re-projection of the list block that holds all 5,000 items. Reducing it means changing
  how the guarded projection reuses entries, the code that protects unknown content, for a gain of about 2 ms.

The [text splices](#adapter) add no measurable time to it. In Hermes on the simulator (Release), `main`'s model,
which reports no splices, against this one under the same controller, median and p95:

| Keystroke | How | `main`'s model | With splices |
| --- | --- | --- | --- |
| Model, one 5,000-item list | Separate builds, 8 alternating launches | 20.0 / 26.2 ms | 18.4 / 22.4 ms |
| Controller, middle of the long Document | Separate builds, 8 alternating launches | 19.1 / 26.2 ms | 20.0 / 26.9 ms |
| Model, middle of the long Document | One app, both models key for key, 6 runs | 18.3 / 23.7 ms | 18.6 / 24.6 ms |
| Controller, middle of the long Document | One app, both models key for key, 6 runs | 25.0 / 32.1 ms | 23.1 / 30.2 ms |

Each cell is the median of the runs' medians and p95s. The launches alternated the two builds in two sessions of four
pairs. In the one-app runs the two models edited two copies of the Document in turn, with half the runs creating
`main`'s copy first; the median paired difference was +0.1 ms for the model and +0.35 ms for the controller. These
measurements cannot resolve much less than that: the same build varies by several milliseconds from launch to launch,
and in the one-app runs `main`'s model against itself differed by up to 9 ms in a single run, the copy created
second usually being the slower. Splices cost the changed blocks' items: in Node, over 300 keystrokes in the long
Document, deriving them took 0.02 ms a keystroke.

The simulator check and the hardware run must keep the 100 ms p95 target while typing in that Document.

## Known differences from the web

- Deleting a selection removes exactly the selected characters. The web writes the change through a text diff, which
  can keep an equal character from the selection and delete its neighbour instead. Both converge to the same text;
  only a peer's concurrent formatting can end on a different character.
- Forward delete at the end of a block joins only with a following text block in the same parent.
- Lines pasted into a list item become separate items.

## Not yet supported

- Selection, replacement, paste and deletion across several blocks; moving blocks; undo kept across remote edits;
  live reads, presence and remote carets.
- Editing callouts, toggles and code blocks; inserting link chips, cards and mentions; jumps to headings and contents.
- Tables, columns, tabs, synced blocks, embedded databases, media, maths and diagrams, passage comments and linked PDF
  quotes. They stay visible as cards and intact.
- Wrapping existing text in a quote and changing a list's type. The model has no intent for either.
- Search of unsent edits: offline search follows the acknowledged body.
- Access end and restore generation for a database row's Document body. When the row's database leaves the catalog
  or the row leaves its selection, nothing ends access for its body: `purgeDatabasePage` does not touch
  `document_updates`, so its editor rows and the server's text stay, nothing becomes recovery text and nothing is
  offered. When the restore generation changes, its acknowledged and remote rows of the old generation stay, and the
  base of reconciliation (`knownServerState`) would count them as the new generation's. Both must exist before
  Documents become editable.
