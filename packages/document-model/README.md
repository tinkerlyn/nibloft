# Document model

`@nibloft/document-model` is the headless binding for Nibloft's Yjs Document body.
The page ID names the room and the `default` XML fragment holds its content. A native
client can project a snapshot and submit edits using UTF-16 offsets. The runtime
uses Yjs 13.6.33, ProseMirror through TipTap PM 3.35.1, and the same lib0 version as
y-tiptap 3.3.1. The stock binding runs only in the tests.

`@nibloft/document-model/comment` is something else: a comment while it is written, for a native client. One person writes
it, so there is no Yjs in it, only a ProseMirror state with the nodes and marks that a comment can have, and the keys of the
web's comment editor. See [its source](src/comment.ts).

## Stock binding reproduction

The lossless-open assertion in `test/stock-binding.test.ts` fails against the
stock binding and is registered as an expected failure. The following test
checks the precise failure. Opening the fixture with either
`initProseMirrorDoc` or `yXmlFragmentToProseMirrorRootNode` removes the
`futureBlock` between two paragraphs and emits a delete-only update. The Yjs
state vector stays unchanged. The guarded model preserves the same block,
its identity and its bytes.

| Case | Read through the stock binding | Write or subsequent sync |
| --- | --- | --- |
| Unknown block or inline XML node | The element converter calls `schema.node`. Its error handler deletes the live Y element and filters it out of the projection. An unsupported child can make its parent invalid after filtering, which can delete the parent too. | Fragment reconciliation deletes or replaces children absent from the ProseMirror tree. |
| Unknown formatting mark | `attributesToMarks` calls `schema.mark`. The conversion error drops the **entire** `Y.XmlText` and deletes it from the live tree, including adjacent plain and supported marked text in that shared type. An inline embed in `Y.XmlText` follows the same path. | Reconciliation formats retained text to match the projected marks and clears missing formatting keys. |
| Unknown attribute on a known node or mark | ProseMirror computes attrs from the spec's declared keys. The extra attribute is absent from the projection and remains in Yjs at this point. | On revisiting a known element, `updateYFragment` removes keys missing from the projected attrs. `updateYText` replaces formatting payloads with projected mark attrs and clears absent keys. Equality or identity short-circuits can defer these losses. |
| Known node in a position rejected by the schema | For non-root elements, `schema.node` checks the parent's content expression. Failure can delete that entire parent. The root conversion uses unchecked `topNodeType.create`; it can return an invalid root. Rendering or a subsequent validating transform can reject it. | Repair or replacement of an invalid projected tree can omit the offending child or replace a containing subtree. |
| Schema-invalid attribute values | These conversion paths fill defaults and generally copy supplied values. They do not call ProseMirror's attr validators through `Node.check()` or `MarkType.checkAttrs()`. A render, HTML parse, explicit check or application-level normalizer can reject or default a value. | A projected value can be written back as-is. Reconciliation removes null node attrs and uses the normalized value when an editor command or conversion replaces it. Invalid attrs alone do not trigger the unknown-node catch path. |

`prosemirrorToYXmlFragment` calls the same reconciliation when passed an
existing fragment. The unguarded sync plugin uses the same element/text
conversion on initial render and remote updates, and delegates local writes
to `updateYFragment`. Conversion can also merge neighboring locally created
text types, moving content and deleting a shared type before any editor command.
TipTap's optional content check adds an error reporter and defers those merges
while it detects invalid content. That path still omits unknown attrs from
ProseMirror and can merge adjacent text on successful projection. Neither
conversion path belongs on the native read side.

## Design and invariants

- The projection traverses the integrated fragment with Yjs getters and
  `XmlText.toDelta()` without snapshots. It runs no transaction, including
  when a remote transaction is already notifying observers. It exposes no Yjs
  objects. Non-XML values and deeply nested content that cannot be traversed
  safely appear as protected placeholders. Unsupported blocks and inline elements have placeholders in their
  original order. An unknown node attr protects the whole node. An unknown
  mark, foreign mark attr, text embed or extra text attribute protects the
  entire containing `XmlText`. Yjs can clean up format items at a splice
  boundary, so the shared text object's boundary is the write boundary.
- The model resolves every intent against the current Y types, checks the
  revision and validates the whole affected range before opening a
  local transaction. The callback checks the Yjs change journal to validate
  item identities and positions. It then re-reads the live blocks whose
  content the plan reads, moves or recreates. This catches changes Yjs can
  make without recording a changed type, such as splitting a surrogate pair
  during no-op formatting. A conflict returns `stale-projection`, adds no
  bytes and refreshes the affected projection. The journal allows unknown
  attributes on strict ancestors that an in-place plan leaves untouched.
  Edit tracking uses a separate metadata transaction and skips stamping
  if a listener changes the fragment.
  Structural changes operate on a small validated region.
  ProseMirror supplies content expressions, attribute defaults, mark rules
  and pure fragment operations. Blockquote commands use a read-only
  ProseMirror document to plan the edit. The plan checks which Yjs siblings
  the web would keep before opening the transaction. A deletion can keep
  a lone unchanged sibling in place when web reconciliation would recreate
  it or try to update its protected content.
- Simple typing and formatting preserve the existing `XmlText` and its
  unaffected character IDs. Attributes change by key. A split keeps the left
  block, and a join keeps the left text when possible. A different element name
  or Y parent requires a new Y item. Only the checked clean slice being moved
  or retyped is serialized. Relative anchors inside moved text may need the
  quote fallback. The web binding has the same Y item identity constraint.
- The serializer uses the web's element names, primitive values, omitted null
  node attrs and complete mark attribute objects. The current supported web
  marks exclude themselves, so they use the plain mark name. y-tiptap uses
  `name--<hash>` for types that allow same-type overlap, where the hash is the
  Base64 of a six-byte fold of SHA-256 over lib0-encoded mark JSON. The codec
  matches the real binding in a synthetic overlap test. Future or noncanonical
  wire marks remain protected under the current schema.
- A mark can be stored with fewer attributes than its schema has: links
  written by a server's converters or through its API, and those the web's
  editor wrote before a link had an icon (0.2.0). ProseMirror reads the
  missing ones as their defaults, so the same mark has two stored forms.
  Text typed inside a mark, or put in place of a part of it, takes the form
  stored beside it, and text that stays keeps its own. Two forms side by side
  are two links to Yjs: a peer that removes the stored one leaves the other,
  which runs on to the end of the line. A mark the edit itself sets, and text
  the edit copies (a split, a join, another block type), are written in full.
- The guard applies to the authoritative state the binding has integrated when
  it prepares the edit. The concurrency table below describes how this relates
  to edits on a peer whose update has yet to arrive.

## API

```ts
const fragment = doc.getXmlFragment(DOCUMENT_FIELD)
const binding = bindDocument(fragment, {
  user: { id: currentUser.id, name: currentUser.name },
  now: Date.now,
})
const { blocks, revision } = binding.project()
const first = blocks[0]

if (first?.kind === "text-block") {
  const point = { block: first.ref, offset: 0 }
  const result = binding.apply(
    { type: "replaceText", range: { from: point, to: point }, text: "Hello" },
    revision,
  )
}
```

Create or materialize the typed fragment before loading remote updates. Yjs
can create an empty internal transaction when it first upgrades an untyped
root from an update to a typed XML fragment. The binding takes an integrated
fragment and never performs that upgrade. Use a projection's revision and
refs together. A block ref identifies a live Y item and survives edits to
its contents. Call `binding.destroy()` to remove its observer and
subscriptions. The caller owns the Y.Doc.

- `project()` returns `DocumentProjection` with `blocks` and a `revision`.
  Blocks distinguish text, structured and opaque content. Every inline atom,
  including a hard break or an opaque inline element, occupies one offset.
  A recognized atom reports its web node name and attributes as `inline-atom`.
  Text has its original UTF-16
  length, recognized marks and optional protection. Unknown payloads stay
  in their Y types. The binding projects Yjs changes incrementally. Frozen
  block objects and their refs are reused whenever a block's projected
  value is unchanged, including when a sibling insertion shifts its index.
  Each document transaction still rebuilds the lookup maps and document
  order over the projected blocks and text runs. With a subscriber, the
  binding also scans those indexes to produce the change set.
- `subscribe((projection, changes) => { … })` publishes local and remote
  document revisions and returns an unsubscribe function. Each published
  snapshot includes the live writes queued by earlier observers. The
  change set has `inserted`, `removed` and `changed` block locations.
  `changed` includes the projected ancestors of a changed block because
  their child objects have changed. `moved` reports ranges of surviving
  siblings. Add `delta` to each previous index in the `count` siblings
  starting at `fromIndex`. Indices are zero-based. A null parent means the root. Relocating a
  block to another parent recreates its Yjs item and reports its old ref
  in `removed` and its new ref in `inserted`.
  `text` lists, for each text block present in both revisions whose units
  changed, its splices in order: `offset`, `removed` and `inserted` unit
  counts, each offset counted after the block's earlier splices. They come
  from the Yjs items of every unit (a UTF-16 code unit of text or an
  inline element), read in the transactions' cleanup while Yjs still keeps
  what they deleted, so they name where units really went and came even in
  repeated text, for local edits, peers' updates and undo alike, and for
  several transactions published together, including a write an observer
  queues during the cleanup, whose deletions Yjs has not sorted yet. They
  read copies: the transactions are left as they are. Their cost follows the changed
  blocks, not the Document. A revision published late, after a subscriber
  error, may lack splices that Yjs's cleanup has already collected. Text that Yjs recreates, such as
  the rest of a line that a hard break or Enter moves into a new text type,
  counts as removed and inserted. A change to marks alone adds no entry.
  Start from `project()`, then apply a change set when `fromRevision`
  matches the last revision applied. On a gap, rebuild from `project()`.
  The binding calls every subscriber and rethrows the first subscriber
  error after Yjs finishes cleanup, including undo bookkeeping. Subscribers
  run during Yjs notification, where applying an edit returns
  `active-transaction`.
- `apply(intent, revision)` returns a typed refusal or a success with
  `inserted`, `changed` and `removed` block refs in document order.
  `selection` contains Base64 Yjs relative anchor and head positions when an
  edit places a text caret or changes a text selection. A null selection lets
  the caller retain its current selection. `createSelection(range)` and
  `resolveSelection(selection)` encode and resolve ordinary selections,
  including a collapsed caret in an empty paragraph.
- `replaceText` inserts, deletes or replaces within one text block, including
  selected inline atoms the model understands. Text can be inserted on
  either side of an opaque atom. A range crossing it refuses. Typing or
  removing a known atom also refuses if it would make separate text runs
  adjacent to protected text. Replacing a range in a clean block with
  atoms uses the web's inline reconciliation, so matching atoms and
  common text prefixes or suffixes can keep their original Yjs items.
  `toggleMark` and `setMark` (`marks.ts`) handle a nonempty range of known text,
  in one block or over several ones and the supported inline atoms between them.
  `toggleMark` takes the mark off if all the text that can have it has it with the
  given attributes, and else puts it on. `setMark` replaces it everywhere, or takes
  it off, and leaves text that has it so already alone. Code blocks, dividers and
  other blocks without text for a mark are passed over and do not count for on or off;
  a block that holds such text and that the model cannot read refuses the edit and is
  named. Which marks a block takes is asked of the schema (`allowsMarkType`): the web's
  editor deletes a block with a mark in it that its type does not take, for everyone.
  The web binding persists the mark on the text runs.
  `formatBlocks` (`formatBlocks.ts`) gives the lines of a range over several blocks
  another type, makes a list of them, puts them in a quote or a callout or takes them
  out, or changes their depth in a list. It runs the web's own command on a copy of the
  page and writes the difference, each line in the Yjs element it had if it stays in
  its parent (`pairing.ts`). It refuses what it would have to write anew and cannot
  read, by name, what the web's command does not change, and more than one update could
  hold (`tooLarge`). `closed` lists the toggles that are closed: an edit that would change
  what one of them holds is refused as `hidden-content`, with its title as `block`. Other intents
  insert a supported root block or hard break, set a known attribute,
  switch paragraph and heading, split or join sibling prose, insert a list
  item, convert a text block to a list or a list to another kind
  (`convertToList` on the list), put a text block in a quote of its
  own (`wrapInQuote`) or take it out of the nearest quote around it
  (`liftFromQuote`), indent or outdent a list item,
  delete a known block, or perform Backspace at a text block's start.
  Deleting the sole paragraph of a quote through its handle clears the
  paragraph and keeps the quote. Backspace at the start can lift the line
  out of its quote. Backspace in the following line can move it into the
  preceding quote as a separate paragraph. A callout is edited as a quote
  is. `wrapInCallout` puts a text block in a callout of its own, and
  `liftFromCallout` takes one out of the callout that holds it.
  A code block is a text block whose text is plain, with a newline character for
  each of its line breaks. `replaceText`, `splitBlock` and `insertHardBreak` write
  those; a mark or an inline item is `unsupported-structure` in one. `splitBlock` at the
  end after two empty lines takes them away and makes a paragraph below, as
  TipTap does, and `exitCode` makes one without taking anything away. `indentCode` and
  `outdentCode` put in or take out two spaces at the caret, or on each line of the
  range. `setBlockType` changes a text block to code and back. A line with an inline
  item does not become code, by that or by a join: the web drops the item.
- A toggle (`toggle.ts`) is a block of two parts: its title, a text block named `detailsSummary` that holds text
  and marks and nothing else, and the box with the blocks it holds. The web deletes the whole toggle, for everyone,
  if its title holds a line break or a mention, or if it has a second title or box, so no edit and no repair writes one. A line
  break in text that becomes a title turns into a space, and a line with an inline item does not become one.
  `wrapInToggle` makes a toggle of a line, with an empty line in it; `unwrapToggle` on the title makes a line of
  it again, with what the toggle held below. Backspace at the start of the title does the same.
  Whether a toggle is open is not part of the page. Where a key goes by it, `open` on `splitBlock` and
  `backspaceAtBlockStart` lists the open ones: Enter in the title of an open toggle goes to a new first line in it, of a closed
  one to a new line below. Enter on the empty last line leaves the toggle. Backspace on an empty first line, or an
  empty line below a toggle, takes the line away and puts the caret at the end of the text a person sees above it.
- Bind a web page body with `{ trailingParagraph: true }` as the third
  argument to `bindDocument`. Quote and callout commands then apply the same trailing
  paragraph rule as the web page. The default matches synced blocks,
  which can end in a quote.
  Enter inside a list item can split it. At the end of a heading later in
  the item, it inserts the new paragraph inside the same item. On an empty item it lifts the
  empty line out of its list, or creates a new blank item in the outer list
  when TipTap does. On an empty line of a quote it does what
  ProseMirror's `liftEmptyBlock` does: the last line leaves the quote and
  goes below it, the first goes above it, and one in between splits the
  quote in two, with the caret in the second quote's empty first line,
  where Enter takes it out. `splitBlock` with `stay: true` keeps an empty
  line in its quote, for the blank lines of a pasted text. A known block
  with opaque descendants cannot be deleted.
- `replaceAcrossBlocks` deletes, or replaces with text, everything from a point
  in one text block (`from`) to a point in a later one (`to`). The page ends as
  the web's editor leaves it for the same selection and key: the first block is
  cut off, the whole blocks in between go, and the first one takes what is left
  of the last one. As on the web, a deletion from the start of the first block
  leaves the last one instead, with its own type and attributes; what is left of
  a last list joins the first one where it fits; and a page deleted from its
  first character to its last is one plain paragraph. Marks stay as they are
  stored on both sides of the cut. `replaceText` over two blocks still refuses.
  Three things are refused, and nothing is written then:
  - **A block the model does not fully know**, from the first block to the last,
    both of them whole: `protected-content`, with the block in the way as `block`.
    That is any card (a table, an image) and a paragraph with a mark
    or a node of a later version. Dividers go. So is a range after which such a
    block would have to be copied, as the rest of a list that joins the first one.
  - **A deletion one undo could not bring back:** `unsupported-structure` with
    `tooLarge: true`. The iPad's editor takes at most 96 KiB in one undo step
    (`UNDO_LIMIT` here) and forgets its history with a larger one. The size is an
    upper estimate, never too low. What it lets through takes 45 to 95 KB to undo:
    about 1,600 lines of two letters, 260 lines with bold text and a link in each,
    or 90 KB of prose. The limit is for one edit. A caller has to make it an undo
    step of its own.
  - **A range the wrong way round or inside one block:** `invalid-range`.

  A toggle that lies whole in the range goes. One that an end of it lies in keeps its title and its box, emptied where
  the range covers them. The model does not know which toggles are closed: a caller that shows them closed has to
  refuse a range over text nobody sees. For `formatBlocks` it names them in `closed` instead.

  `formatBlocks` never changes the type of a title. Plain text and headings change every line in the range, also those
  in a toggle. A list, a quote or a callout takes a toggle among the lines along whole, a list in the
  item of the line above it. A list that would need a title for an item is refused; the web makes none either, but takes
  the lines out of what holds them. Where the first line cannot start an item (a heading, code, a line of a quote), the
  web first makes plain lines of all that is selected, also of what a toggle among them holds. So does this, unless the
  toggle is among the `closed` ones.
- `moveBlock` moves a block up or down past the one beside it, as the web's
  Mod+Shift+Arrow does. `block` can be any line: what moves is the innermost list
  item around it, with all it holds, or else the block of the page it is or is in.
  So a line in a quote or a callout moves the whole quote or callout, and nothing
  goes into a list, a quote or a callout or comes out of one. The first one up and
  the last one down change nothing. With `to`, the end of a selection of several
  blocks, those from `block`'s to `to`'s in the innermost list, or on the page, move
  together, as the web's selected blocks do. The caret goes to the start of the line
  `block` names.
  Yjs cannot move content, so one of the two is written anew on the other side of
  the one that stays, with its block ID and everything else it had: what moves. Where
  the model does not fully know that, or it is over the copy limit (`COPY_LIMIT`),
  it stays, and what it passes is written anew. A card is never copied that way.
  Two things are refused, and nothing is written then:
  - **Blocks the model does not fully know on both sides**, as two cards side by side:
    `protected-content`, with the one in what was to move as `block`.
  - **Nothing left to copy within the limit:** `unsupported-structure` with
    `tooLarge: true`.

  Edit tracking marks the lines the web marks: ProseMirror moves a block down by
  writing the one below above it, so then it is that one. Lines inside a card are
  not marked.
- `copy(range, rules)` gives what the range covers with its structure, as JSON and as
  the HTML of the web's editor, and `insertFragment` puts such content in place of a
  range: [Copied content](#copied-content).
- `insertInline` puts a mention, a date, a page link, a link chip or an equation in
  place of a range of one text block, which can be empty, and `text` without marks
  behind it: the web's commands write a space there. The caller gives the attributes
  the web's command would, with a new random `id` for a mention and a date: the
  server tells a person once per `id`. An attribute the node does not have, or of
  another type, is `invalid-attribute`; anything that is no inline item of the web's
  schema, a hard break included, is `unsupported-structure`.
- Enter copies the source attributes on a mid-prose split as TipTap does,
  including an existing block ID. At the end it carries the alignment
  to a new paragraph. At the start of a nonempty heading it inserts an
  empty paragraph above the intact heading. At the start of another
  nonempty prose block, Enter inserts a new empty block and retains the
  original text item and its relative positions. A new task item uses web
  defaults for check state and repeat settings.
- Refusals include `protected-content`, `hidden-content`, `missing-block`, `invalid-range`,
  `invalid-text`, `invalid-attribute`, `invalid-mark`,
  `unsupported-structure`, `stale-projection` and `active-transaction`.
  A preflight refusal emits no transaction. A refusal at transaction start
  adds no bytes to writes already made by a listener. A request to apply inside another Yjs
  transaction or its observers is refused so the write always has the
  distinct `DOCUMENT_EDIT_ORIGIN` for local undo filtering.
- Pass the user's ID, name and a clock to enable edit tracking. It writes
  `editedBy`, `editedByName` and `editedAt` on touched text blocks
  and follows the web's one-minute quiet period for the same author.
  List wrapper moves retain the prose's existing edit metadata. A split
  stamps only the two prose blocks on either side of the edit, including
  when neighboring prose is copied to rebuild a list item. Track
  `DOCUMENT_EDIT_ORIGIN` in the undo manager so the separate
  `DOCUMENT_METADATA_ORIGIN` write stays outside the undo history.
- Hosts must deliver peer updates outside transaction-start listeners.
  Yjs records a nested listener write under the enclosing transaction's
  origin. An undo manager tracking `DOCUMENT_EDIT_ORIGIN` can therefore
  undo a peer's change even when the guarded model edit refuses.
- `createAnchor(range)` returns the web's Base64 Yjs relative start and end
  plus the quote for a supported passage within one block. The start sticks
  to the first character and the end to the last. `resolveAnchor(anchor,
  quote?)` resolves a live passage, searches for a unique visible occurrence
  of the optional quote, or returns null. Multi-block and whole-node
  comments are reserved for the broader comments feature.

### Projection cost

The review benchmark runs 15 warmup and 40 measured transactions per
workload. Timing includes updating Yjs, the subscriber notification, and
reading the updated projection. The remote workload applies a precomputed
peer update touching 500 of the 5,000 paragraphs. The atom-free list-item
workload splits an item with a nested list in a document with 5,000 roots.

| Workload | Node p50 / p95 before review | Node p50 / p95 after rebase | Release Hermes p50 / p95 before review | Release Hermes p50 / p95 after rebase |
| --- | ---: | ---: | ---: | ---: |
| Enter near the start of 5,000 paragraphs | 4.16 / 5.64 ms | 2.39 / 3.60 ms | 25.84 / 27.55 ms | 8.22 / 10.32 ms |
| Enter near the middle | 4.11 / 4.72 ms | 2.50 / 3.62 ms | 28.32 / 29.91 ms | 8.15 / 13.36 ms |
| Enter near the end | 3.78 / 4.46 ms | 2.07 / 3.44 ms | 27.33 / 29.85 ms | 7.14 / 7.68 ms |
| Enter in an atom-free list item in 5,000 root blocks | — | 1.42 / 1.82 ms | — | 4.79 / 6.13 ms |
| Keystroke in one 5,000-item list | 5.52 / 6.56 ms | 4.60 / 6.04 ms | 31.45 / 34.41 ms | 16.02 / 17.97 ms |
| Remote update to 500 paragraphs | 7.66 / 9.93 ms | 4.98 / 8.40 ms | 213.47 / 217.04 ms | 18.05 / 19.81 ms |

Measurements use Node 26.14.0 and embedded Release Hermes 260318099.0.5
on the iPad Air 11-inch (M4) simulator. Enter near the start reports one
`moved` range per transaction, down from 4,962 individual locations on
average. Native list rendering is outside these measurements.

## Concurrency

The model preserves the IDs and encoded item bytes of unsupported content
present at preflight, or refuses the edit without writing. This includes
unknown descendants, marks and attributes on the edited block, its
neighbors and its ancestors. A peer can also add unknown content concurrently
to an original XML node that the local edit keeps. The portable corpus
compares the new item IDs and bytes in both delivery orders.

Yjs cannot move or rename an XML item in place. When an edit deletes an item
or copies its content to a new parent, concurrent changes attached to the
deleted original can be lost. The table identifies the affected items in
the fixtures checked in both the model and the real y-tiptap binding. Other
original items in those fixtures stay live. Text offsets are UTF-16. A
character slice listed as recreated is copied elsewhere. A listed deletion
removes content selected by the edit. The cases also check peer additions
to retained XML nodes even when some of their original characters move.

| Intent and fixture | Original items deleted or recreated by the model | Web comparison |
| --- | --- | --- |
| `replaceText` within a run, `toggleMark`, `setMark`, `setBlockAttribute` (with `also`, several attributes at once) | Retains the shared type. Explicit character deletions and same-key edits use normal Yjs conflict rules. | Same shared types. In text that repeats, `replaceText` on the web can delete other, equal characters ([below](#which-of-two-equal-characters-a-deletion-takes)). |
| `replaceText` on a range in clean prose with inline atoms | Reconciles mapped atoms and matches remaining children by content and type. For example, deleting the first of two same-name atoms can keep its XML node and rewrite its attributes. Retained text shares the common prefix and suffix chosen by the web's text diff. | Same original Yjs item deletion set and peer-edit survival in the differential fixtures. |
| `replaceText` removing a hard break between text runs | Deletes the break and recreates the following run in the preceding run. | Same. |
| `insertBlock` or `insertListItem` before an existing neighbor | Keeps all original items. | Same. |
| `setBlockType` changing paragraph to heading | Recreates the paragraph and its original contents in the new heading. | Same. |
| `convertToList` wrapping an isolated paragraph | Recreates the paragraph and its original contents under the new item. | Same. |
| `convertToList` next to a list of the same kind | Recreates the paragraph and its contents as a new item at the end of the list before it, or else at the start of the list after it. Between two such lists it joins only the one before. | TipTap's `toggleList` joins the adjacent list; between two lists it joins both, recreating the second list's items. |
| `convertToList` on a list | Recreates the list with its items and their contents. To and from to-dos the items start anew, without check, repeat and colour, and the lists directly inside them change too. Next to a list of the new kind, the items go to the end of the list before it, or else to the start of the list after it, which keeps its own items. Numbered lists of different styles stay apart. | Same document as TipTap's `toggleList`, which also recreates items of the list beside it; between two lists it joins both. |
| `splitBlock` in the middle of prose | Without inline atoms, keeps the longer half in place (the left one when both are as long) and recreates the other half's characters in a new paragraph. Text nodes on the moved side lose their characters and stay, so a peer's typing into them stays in the kept paragraph. With atoms, keeps the matching side when the web retains it. When an atom split retains the right paragraph, the binding reconciles its verified children against the suffix. This can reuse the leading XML text for the right side's text, preserving concurrent inserts into that item. The split-before-break fixture between mapped siblings keeps the left side. | With atoms, same original-node retention in the tested shapes. Without them the web keeps the left half, so a comment anchored in a longer right half loses its anchor there. |
| `splitBlock` at the start of prose between mapped siblings | Keeps the original paragraph and all its text. | Keeps the paragraph item as the empty left block and recreates its characters in a new right block. |
| `splitBlock` inside a list item | When the original item stays on the left, recreates the right text slice and trailing child subtrees. When it stays on the right, recreates the left text slice and applies the web's inline reconciliation to the surviving paragraph, including atom-free text. | Same in the mapped-sibling, trailing-child and right- and left-retention fixtures. |
| `splitBlock` at the end of a heading later in a list item | Keeps the list, item, and heading and inserts an empty paragraph inside the item. | Same, including an ordered list with a non-default start. |
| `splitBlock` lifting the middle empty item in the ordered-list fixture | Recreates the empty paragraph and the trailing item subtree containing `o3` and `x1`. | Same. |
| `insertHardBreak` inside text | Recreates the suffix of the text run. | Same. |
| `insertHardBreak` at the start of prose | Keeps the original run. | Recreates the run. |
| `insertInline` | Keeps the text node that ends in the range or behind it. With text of one node on both sides of the range, the text behind it is written again after the new node. A peer's typing into that text stays, and shows right before the new node. | Same. At the start of a run the web writes the run again and loses a peer's typing in it. |
| `joinBlocks` joining prose | Deletes one paragraph and copies its inline content into the surviving paragraph. With mapped atoms on the right, the existing right paragraph can survive and take the left prefix. | Same in the plain, left-atom and right-atom fixtures. |
| `joinBlocks` or Backspace with an empty left text block | Deletes the empty left block if its content type is compatible and the parent allows removal. Keeps the right block's type, attributes, and original text items. A protected left block causes a refusal. | Matches the Delete and Backspace commands for known empty blocks, including headings and paragraphs with differing metadata. |
| `indentListItem` sinking an item into a new or existing nested list | Recreates the moved list item and its descendants. | Same. |
| `outdentListItem` lifting the first or last item of an outer list | Deletes the selected wrapper and recreates its descendants under their new parent. | Same. |
| `outdentListItem` lifting a middle item of an outer list | Deletes the lifted wrapper and recreates its descendants. The original list keeps either the preceding or trailing side. The other side's items and descendants are recreated. | Same in both the surrounding-block and larger-trailing-side fixtures. |
| `outdentListItem` lifting the first nested item | Deletes the inner list item and recreates the lifted content and trailing inner list under their new parent. The original inner list also goes away. | Same in the nested-list fixture. |
| `backspaceAtBlockStart` lifting `one` in the nested-list fixture | Recreates `one` and its nested list, including `n1` and `n2`. | Same. |
| `backspaceAtBlockStart` lifting `two` in the nested-list fixture | Recreates `one` and its nested list in the preceding list, and lifts `two` and `twob` out of the selected item. | Same. |
| `backspaceAtBlockStart` lifting the middle empty item in the ordered-list fixture | Recreates the empty paragraph and the trailing item subtree containing `o3` and `x1`. | Same. |
| `backspaceAtBlockStart` joining with preceding prose or the last paragraph of the preceding list | Deletes the selected paragraph and recreates its content in the destination paragraph. | Same in both join fixtures. |
| `deleteBlock` on a quote's only paragraph, or `replaceText` clearing its selected text | Keeps the quote, paragraph and sole text type. Deletes the paragraph's original characters. | Same with the paragraph's handle and with Backspace or Delete on the selection. |
| `backspaceAtBlockStart` lifting the first paragraph of a quote | Recreates the lifted paragraph. A single-line quote is removed. With more lines, the quote can survive or be recreated with its remaining content, depending on the surrounding blocks. | Same with a first, following or nested quote and inside a list item. Adjacent quotes can join. |
| `backspaceAtBlockStart` in the paragraph immediately after a quote | Keeps the preceding quote and recreates the following paragraph inside it. | Same at the root, in a list item and inside a nested quote. |
| `backspaceAtBlockStart` in the last paragraph of a web page after a quote | Recreates the line inside the quote and reuses the original paragraph and text type for the page's blank last line. | Same with the web's trailing-node extension enabled. |
| `splitBlock` on an empty line of a quote or callout | Recreates the empty line outside it. In the middle, recreates the line and those on one side of it in a second quote or callout. | Same with a first, following or nested quote and inside a list item. |
| `wrapInCallout` | Recreates the block inside a new callout. | Same with `wrapIn`. |
| `liftFromCallout` | Recreates the lifted block. From the middle, the callout keeps the side with more content, and the other side is recreated in a second callout with the same emoji and colour, without the block ID. A side holding protected content is never recreated: with one on both sides the edit refuses. | The same document with `lift`. |
| `wrapInQuote` | Recreates the text block and its contents in a new quote. | Same as `toggleBlockquote`. |
| `liftFromQuote` | Recreates the line outside the quote. From the middle of a quote, also recreates the lines on one side of it in a second quote. A line of a list in the quote leaves its list first and stays in the quote. | Same as `toggleBlockquote` on every line of the compared documents. |
| `splitBlock`, `insertHardBreak` and `replaceText` in code | Keeps the block and its text node, and writes only the new characters. | Same. |
| `splitBlock` at the end of code after two empty lines, `exitCode` | Keeps the code and deletes its last two newlines, or nothing, and inserts a paragraph below. | Same. |
| `indentCode`, `outdentCode` | Keeps the text node; each line gains or loses its own spaces. A peer's typing anywhere in the lines stays where it was typed. | Writes the range again from the first difference to the last. A peer's typing in it moves to one of its ends. |
| `setBlockType` to or from code, and joining a line to code or code to a line | Recreates the text in a new or the surviving block. Code has newline characters, a line of text hard breaks. | Same, but a line of text made of code keeps newline characters where it held some. |
| `backspaceAtBlockStart` in empty code | Recreates the empty line as a paragraph outside every list, quote and callout around it, and what the web recreates to take it out. | Same with TipTap's `clearNodes`. |
| `deleteBlock` on a quote followed by a lone protected block | Deletes the quote and keeps the following block's Yjs item and bytes. | Same document when the web schema supports the following block. The model can also keep the item when web reconciliation would recreate it. |
| `deleteBlock` deleting ordinary prose or a complete list | Deletes the selected subtree. A request to delete the sole paragraph of the sole item in a list removes the list with it. | The web block handle selects the outer list for this deletion. |
| `replaceAcrossBlocks` that keeps the first block | Keeps the first block, the blocks around it and their text nodes. Deletes the blocks in between and the last one, and copies what is left of it to the end of the first. Copies what follows it in its list where that joins the first one. | Same document. Someone's typing where the first block was cut stays at the cut with the model, and moves to the end of the line on the web. |
| `replaceAcrossBlocks` that deletes from the start of the first block | Deletes the first block and those in between. Keeps the last one, whose text nodes only lose the characters in the range. | Same document. Where the range ends inside the last block, the web keeps the first block's items and copies the text of the last one: typing in the last block stays with the model and goes on the web, typing in the first one the other way round. |
| `insertFragment` | Keeps the blocks the range starts and ends in where the web keeps them, with every unit outside the range, and writes what is new. Of a line cut in two, the longer part stays and the other one is copied. | Same document, but for lines pasted into a quote, a callout or a list of their own kind ([below](#copied-content)). |
| `moveBlock` | Recreates what moves, or what it passes where only that can be copied, and keeps the other one's items. | Same document. The web keeps the one that ends above, whichever was moved, and recreates the other. Of two list items it keeps both and writes the text of each into the other. |
| `deleteBlock` clearing the only required paragraph in the document | Keeps the paragraph and its sole text type. Deletes the paragraph's existing characters. | Same. |

### Which of two equal characters a deletion takes

`replaceText` deletes exactly the range it names and writes the new text there. The web editor does not pass its range
on: y-tiptap compares the paragraph's old text with its new text, keeps what they share at the start and then at the
end, and deletes what is left of the old. Where the text around the range repeats, that can be a different run of the
same length. Deleting `cß` from `cßc😀c` leaves `c😀c` on both sides, but the model deleted the first two characters,
while the web kept the first `c` and deleted `ßc`. The web also keeps what a replacement shares with the text it
replaces: for `cß` replaced by `cQ` it keeps the `c`, where the model writes a new one.

This is a known difference, and the model does not imitate the web's choice.

- **What cannot differ:** the edit's own result. Its text and formatting are the same on both sides.
- **What can differ:** what someone else does to one of these characters at the same time, because Yjs ties it to the
  character and not to its place. No text they typed is lost on either side.
  - Their mark goes with the character. A link they put on `cß` is gone with the model and stays on the remaining `c`
    on the web. A link they put on the `c` after the range stays with the model and is gone on the web.
  - Text they type inside the range ends before the remaining `c` with the model and after it on the web.
  - If they delete one of the two `c`, the model's result is both people's deletions. On the web it can be one `c`
    more or one fewer than that.
  - A comment on the first `c` loses its passage with the model and keeps it on the web.

Who typed which character is outside this rule. It holds for a paragraph without inline atoms. In a clean one with
inline atoms, a range uses the web's reconciliation, text diff included, so the model takes the characters the web
takes.

**A second known difference: new text beside another person's link.** When someone links text while you replace it, your
new text can end up as part of their link on one side and not on the other. Take `ßcéßzz𝒳` with the first `ß` and
`zz𝒳` in italics, and replace everything before the `𝒳` by `Q` while someone links `céßz`: on the web `Q` is part of
the link, with the model it is not. In other places it is the other way round. Both sides delete the same characters
and leave the same text with the same formatting of yours; only the link on the new text differs.

It comes from where the new text goes among the deleted characters. The model writes it with its marks, and Yjs puts
that past the deleted characters, to where those marks already apply. The web writes it before the first change of
formatting it meets and sets the marks afterwards. An end of the link between those two places makes the difference.
Text someone types between them at the same time stays on both sides, before the new text with the model and after it
on the web. This is recorded, not fixed.

The web tests hold the rule. `documentModelAtomParity/joinReplaceFuzz.test.ts` checks that the model deletes the
range each request names. It accepts a peer's mark that only the web keeps when the two ranges, computed from what each
side deleted, differ as above and the mark covered nothing but characters the request names; every other loss fails.
`ambiguousDelete.test.ts` beside it pins the examples and what is not accepted. The second difference is not accepted
either: a sweep over seed 62094 or 910442 reports it (`replaceText:concurrent`), and the tests named `KNOWN:` pin today's
outcome.

### Known limitations

Backspace at the start of a list paragraph can lose typing from an offline
collaborator in another item. The web tests exercise TipTap's ListKeymap and
the native intent in both update orders. In the nested list fixture, lifting
`one` loses typing in `n2`, and lifting `two` loses typing in `one` and `n1`.
In the fixture with empty items, lifting the first empty paragraph inside the
outer ordered list loses typing in `x1`. Both clients produce the same
document in each case.

The model matches the web in both update and client-ID orders in these
fixtures. Both also lose a peer's newly added unknown attribute, mark or
child when its original XML parent is recreated.

`replaceAcrossBlocks` loses what someone else types at the same moment in a block
between the two ends, as two browsers do, and with a `MoveTracker` too: nothing says
where on the page it would belong. What is left of the last block goes when someone
else deletes the first one at that moment. `ranges.concurrent.test.ts` pins both as
`FAULT:`.

A block that two people move at the same moment is shown twice: both copies stay.
With a `MoveTracker` that read the other move first, its own copy is left empty.
`moveBlock.concurrent.test.ts` pins both as `FAULT:`.

A `MoveTracker` narrows these losses for the device that runs it (see Moves):
it copies a peer's text out of the nodes its own edits recreated, if it reads
that text before the server applies its edit. The fixtures above check the
model and the web without it.

### Moves

`MoveTracker` repairs what Yjs's lack of a move costs a device that keeps
deleted content (`new Y.Doc({ gc: false })`). It follows one document's
transactions and infers each move as deleted units matched to inserted copies:
its own edits, undo and redo steps, its replayed unsent rows
(`replay(update, apply, typed?, written?)`, which takes the row's own delete set), and
another device's changes as they are applied. With `written`, what the row's edits
said they wrote ([What an edit wrote](#what-an-edit-wrote)), the row's moves of
text are read from there and not inferred; it must tell every unit the row inserts
that shows. Its paragraphs and text nodes are still matched, and so is text an undo
brought back when the row that first deleted it is not among the replayed. Its own
transactions are matched loosely; another device's count as a move only where a
copy covers most of a node on both sides, so a paragraph deleted and an unrelated
one written is no move, and delete wins.

`repair(server, moment)` then writes, in `DOCUMENT_REPAIR_ORIGIN`, what the
server's known state (`Y.snapshot` of it) calls for: another device's content
added inside a node this device moved is copied after the moved text; own
typing the server does not hold yet, deleted with a node another device moved,
follows that device's copy; and an own copy of text the server deleted
meanwhile goes. Own text the server holds never follows, since another device
could see it.

An own copy goes only for what the server had deleted at one `moment`: the
newest state known whose vector and deletions belong together, as a read's reply
or a downloaded body, by default `server` itself. A device that builds its
document from what it stored passes `null`: it knows what the server had
deleted, but not whether the server holds the own move that deleted it, and the
copy may be the only one. Such a repair leaves the next one what it decides
with: text of another device that no line shows here stays noted, and so does
text the server lost, which can come back. Forgotten, the next repair would take
the copy for text that shows elsewhere, and the line would be gone for everyone
(`moves.unsure.test.ts`).

It also puts a line back that only this device's join removed. The device joins
"Beta" into "Alpha", unsent, and another device deletes "Alpha": the server
still shows "Beta", and once the join arrives it would show nowhere, though
nobody deleted it. The line is written again only where the server does not hold
the join, still shows the line, and nothing of it shows through a copy. If the
server then deletes the line before the join arrives, what was put back goes.
After a relaunch the replayed rows tell which lines were put back, and what a
copy held that the server has collected. `moves.putback.test.ts` pins the rule
and names its limits.

An own copy does not always go. That the server deleted the source says another
device moved the text or deleted it, not that its copy shows: written into a
node already gone on the server, that copy is collected at once, and an update
says of it only that so many units are gone. So once units of another device
arrived collected since the server's last known state, a character of the copy
goes only where the tracker sees it in what arrived since and the server shows:
in a shared stretch of at least 8 characters, or, for shorter text, in a match
by the standard for another device's moves that takes the deleted text of a text
node whole and is, with what else moved there, more than half of the text it
lies in (or is any piece of two characters or more, where the same two texts
share such a stretch as well), each shown character standing for one. Text only
alike in shorter stretches takes nothing. Text the server deleted elsewhere
meanwhile is matched as well, so that a line moved from there stands for itself
and not for a similar one, and collected units count whoever's client they
carry. The rest stays for good, as text twice is better than text lost, and
`leftUnseen(copy)` tells which units stayed for that reason, while their text is
still there. A mention or a hard break is never looked for, so its copy stays.
`moves.settle.test.ts` pins the rule and names its limits.

A page can hold any character, U+FFFE and U+FFFF too. In the texts it compares,
the tracker marks what is matched already, and the gap between two texts, with
two characters that none of them holds, so no character of a page is taken for
such a mark. An embed, a text node and a node of each name have one of their own
there too, a usual one unless a text holds it: with fixed ones a character typed
as text, such as one of an icon font, was taken for a node that moved
(`moves.standins.test.ts`). Texts that leave too few characters free (fewer than
two, and one more for each kind of node among them) are not compared, and it
goes as without the tracker: a copy about to settle stays, what a peer typed
into text this device moved is lost, and so is this device's unsent typing in
text a peer moved (`moves.characters.test.ts`).

It marks and counts by the UTF-16 code unit, as Yjs does, so an emoji is two, and
half of an emoji makes no match (`moves.emoji.test.ts`,
`moves.emoji.review.test.ts`). Text with emoji therefore goes by the same
thresholds as any other, and is lost where any other is: also in some places
where the code before kept it, only because it miscounted text after an emoji
(the iPad's editor README, "What remains").

`moves.faults.test.ts` pins the faults that are open (the iPad's editor README,
"Not yet supported"). A line with a mention or a hard break, joined into the
page's first one, is lost when a peer moves it into a line that is gone. And
where a peer makes the line above a heading, quotes it or joins it further up,
the parts of such a joined line change places.

Each repair transaction stays within a journal row (96 KiB, estimated); text
beyond that goes in the next transaction of the same repair.

`unsettled(server)` tells whether an own move, or own typing into a text node
that follows another or into a paragraph holding nothing the server holds, has
not reached the server: a device that sends should read first then. Tell the
tracker what the server holds: `serverHolds(stateVector, deleteSet)` once a
build has applied it and before applying what a read returns (a build that
replays a read after own rows calls it for the body first, or units the read
brought collected look old), and `acknowledged(update)` for each row the server
acknowledged or returned (its items and what it deletes are held: the server had
them). Call `attach(doc)` when a rebuilt document replaces the tracked one, and
`destroy()` at the end. Every pass has a bound on its work (units per
transaction, units compared, chain steps, rounds), and so has most of what it
keeps over a session (own moves and the unit pairs they hold, another device's
copies), the oldest forgotten first. The indexes from a copied unit to its copy,
and from what an undo or redo wrote again to what it replaced, keep an entry per
range of copied units for the whole session, as the document keeps its deleted
content, and the copies a settle left keep one per unit. The web does not use
the tracker; its tests use the model with it. The iPad's editor README, "Edits
that move text", gives the rules, what they cost, what they cover and what
remains.

## Copied content

`binding.copy(range, rules)` gives two forms of what a range covers, or `undefined` for a
range without content. They hold the blocks from the first to the last one with the
lists, quotes and callouts around them, cut open where the range starts and ends:

- `fragment`, for this package: `{ version: 1, openStart, openEnd, content }` as JSON,
  with ProseMirror's JSON of the nodes.
- `html`, for the web's editor and other apps: what the web's editor puts on the
  clipboard, marked with `data-pm-slice`. The package writes it without a DOM.

`readFragment(value, rules)` reads the first form and `readFragment(readHtml(html), rules)`
the second. Only what they return can be inserted: `apply({ type: "insertFragment", range,
fragment })`.

**Any app can write to a pasteboard**, so both forms are read as if a stranger had written
them, also when they carry our own mark. A fragment is built anew from the model's schema.

| In the fragment | What becomes of it |
| --- | --- |
| Another version or shape, over 24,000 units of copy weight (`COPY_LIMIT`), over 64 blocks inside each other (`FRAGMENT_DEPTH`), HTML over 1 MiB, of more than 20,000 elements and pieces of text (`HTML_PARTS`, counted before anything is made of them) or without a valid `data-pm-slice` | `undefined`, for the whole of it. The caller pastes the plain text then |
| An unknown block, a table, a card | The lines in it, as paragraphs |
| A toggle of one title and one box with blocks; cut open at an end, it can lack the one beyond it | The toggle. A line break in its title is a space |
| Any other toggle, as one with two titles, the box first, or a mention in its title | The lines in it. The web's editor deletes such a toggle for everyone |
| An unknown inline node or mark | Its text |
| An unknown attribute, or a value the schema does not allow, as a colour or an alignment that is none of the palette's | Left out |
| The address of a link, a chip or an icon | Kept if `rules.address` takes it, as for a typed link. Otherwise the text stays, without the link |
| How a link opens (`target`, `rel`, `class`) | Left out: this package's own values |
| A page link | A page link, without its title, if `rules.page` says that its address is a page of this server, otherwise a link to that address. With an ID and no address, its title: the ID does not say which server's page it is |
| A date that is no day of the calendar, or no time of the clock | Its text |
| A block ID, who edited a block and when, the ID of a mention or a date and who made it, a reminder | Left out, as on the web. The server tells a person of a mention by its ID, so a pasted one tells nobody |
| A mark, a mention or a chip in code | Its text. The web's editor deletes a code block that holds one, for everyone |

A copy passes the same reading before it is written, with eight times the limit: the web
takes more than one paste does here. In place of a card it has the text of `rules.card`.

**Where it goes** is the web's decision: its paste runs on a read-only copy of the page, as
for `replaceAcrossBlocks`, and the result is written as the smallest change. The checks
are that edit's too: a block that is not fully known, anywhere in the range, is
`protected-content`, and an edit that one undo could not bring back is refused, as is one
that would write more than 96 KiB (`UNDO_LIMIT`): many short runs with marks and
addresses take more than their copy weight says. A range
that starts in code takes no fragment (`unsupported-structure`), as the web pastes plain
text there. So is a result that lacks some of the content, or that nests deeper than 127
blocks. Nothing is written then.

**A paste over the title of a toggle** goes the web's way too: a title takes one line, and with
several the rest of it goes on behind the last one, and its toggle keeps an empty title.
`CleanFragment.isLineOfText` tells whether a title takes a fragment as it is.

**One difference from the web.** Lines copied inside a quote, a callout or a list are cut
open together with it. Pasted at the start of a line of another one, the web puts the
whole quote in the quote. Here they go on in the one they are pasted into, if it is of
the same kind (for a callout, of the same emoji and background): otherwise lines that
are cut and pasted back in the same place would come back one quote deeper. The tests
in `apps/web/test/documentModelPaste.test.ts` give the web's editor the content without
the shared containers, and hold everything else against it.

Two things follow from the web's rules, and are the same there. The first pasted line joins the
line it is pasted into, which keeps its type, its level and its tick. And a list that is
cut from its first letter to its last one is gone, so its last item joins the line below
when it is pasted back.

## What an edit wrote

`writtenBy(fragment, transaction)` tells what an own transaction wrote, unit by
unit. A unit is one UTF-16 unit of text, an embed or an inline node such as a
hard break. The edit itself tells it, and nothing is found by comparing text with
what was typed. Ask in the document's `afterTransaction` event: Yjs has merged
and collected nothing yet then. Asking changes nothing, and an edit, an undo or a
repair writes the same bytes whether anyone asks or not. The iPad's editor asks
for each of its transactions.

| Part | What it holds |
| --- | --- |
| `typed` | The units that show what was typed, in the order of the typed text. `inserted: false`: an equal character was already there and shows it, so the typed one got no unit; the range names that character. |
| `copies` | Units that stand for another unit from this edit on, each with its source: text that Enter, a join, a list or a block type wrote again, what an undo or a redo brought back, what a `MoveTracker` repair copied. Where letters repeat, also a unit that was there and took an equal one's place. Read them in order: each names what its source stood for until then. |
| `gone` | Units a repair deleted only because the unit they are a copy of is gone from the server's state, each with that unit. |
| `undone` | The copies are an undo's or a redo's. |

**How the units are lined up.** The units after an edit are, one by one, the units
before it with the typed ones in place of those they replaced, and a new unit in
the place of an old one is a copy of it. An undo is told by the links Yjs keeps
from what it deleted to what replaced it. A repair notes its copies and its
reasons as it writes.

**An edit can change the order of the content**, in two cases. A move
(`moveBlock`) swaps blocks. And Backspace at the start of a line right after a list
whose last item holds a nested list and more under it joins the line to the nested
list, as on the web, above the rest of the item. The edit says which block went
where, and its units are lined up in the new order, so what is told is right there
too. An edit that changed the order without saying so would
give `undefined`, or a wrong answer where letters repeat. So
`written.order.test.ts` tries every edit that can move content on every small page.

**An inserted item** (`insertInline`) counts as typed, as one unit, and so does the text
after it. The word it was chosen for is gone, and the text written again behind it is
`copies`.

**A space in the title of a toggle** can be the copy of a line break, which a title does not take. It is the only copy
that does not show what its source shows.

**Copied content** (`insertFragment`) counts as typed, unit for unit: text, inline nodes
and hard breaks, in the order of the lines. What the edit moved to make room is `copies`.

**An edit across blocks** types, removes and moves at once: the typed text is in
`typed`, what is left of the last block and what joins the first one with it are
`copies`, and all between the two points is a removal, which no copy stands for. The
edit gives both points, and its units are lined up around them.

**Where letters repeat**, the inline reconciler can keep an old letter in the place
of an equal one. What is told follows the place, not the letter. In someone
else's "The place", a hard break and "x", type "The plan" at the start and press
Enter. Yjs keeps the typed "The pla" below, deletes the other person's, and writes
"The plan" again above. So `copies` says first that the new line stands for what
was typed, then that the typed letters below stand for the other person's. Read
in order, that is what the page shows. Deleting a selection can do the same: a
letter that was to go stays, and an equal one goes. Whoever needs the deleted unit
behind a copy follows the sources on until one that is gone.

- An undo of such an edit gives `undefined`: the letters are what they were again,
  and no copy can say that. So does its redo: Yjs's links do not show that they
  change places again, and the edit's own record may be gone by then.
- Text typed over a selection gives `undefined` too where an equal old letter stands
  in the place of a typed one and the typed one's unit stands beside it. Type "The
  pla" over the "The" of "The place", in a paragraph with a hard break: the old "The
  pla" stays, and the new " pla" stands after it. Its undo and its redo give
  `undefined` as well. A typed letter that got no unit, as an equal one of the
  selection shows it in its place, is told (`inserted: false`).

**It checks itself.** The result is `undefined` when a unit does not show what the
one it stands for shows, when an inserted unit that shows is told twice or not at
all, and for a transaction that no edit, undo or repair of this package made. It
cannot see that two equal letters were taken for each other: there it relies on the
order. An error in the telling gives `undefined` too: it never reaches the edit.

Typing that deletes nothing is told without looking at the rest of its block. Any
other edit walks the top-level blocks it changed, once. It does not read text that
stood at either end of them and stays, so a paste of many lines before long text
does not read that text once for every line.

### The record of a journal row

The iPad's `record.ts` turns what the transactions of one edit wrote into a
record for the journal row that stores the edit. It holds IDs and no text. The
iPad stores one with every row its editor writes, and gives it to the tracker's
`replay` when it opens the page again (the iPad's editor README, "Records of
edits").

| Field | What it means |
| --- | --- |
| `kind` | Who wrote the row: `edit` the person, `repair` the tracker, `naming` the sender's naming row, `server` what the server lost and this iPad sends back. |
| `complete` | Every inserted unit that shows is told, and every typed character, each as what belongs at its place. Records may decide something about a page only if all its own rows have a complete one. |
| `typed` | The units that show the row's typed text, in its order. The lengths add up to the length of that text. "No unit" stands for a character no unit of this row shows: a line break that Enter made, or a letter an equal one shows. "Unknown" stands for text that could not be lined up. |
| `copies`, `gone` | As above, `copies` in order also across merged rows. All of `typed` comes before them. Merged rows can name a unit more than once, so a map from each unit to its source is wrong. |
| `moved` | Units whose text is recovery text now. |
| `back` | The copies an undo or a redo made of what this person typed since the page was opened. In merged rows this holds from the first of the `copies` that names the unit until a later one does. Once something was written that nothing tells, that is not known any more, and no later undo that brings text back has a complete record. |

A record checks itself as well. If the units it was given do not show exactly the
typed text, that text is written as "unknown" and the record is not complete.
Rows that are merged join their lists in row order, as they join their typed text;
a row without a record adds "unknown" of its length and makes the result
incomplete. The kind stays if all agree and is `edit` otherwise. A naming row
merged with another kind also makes the result incomplete, as nothing would say
any more that the sender wrote it.

**Stored form, version 1.** Numbers are unsigned, 7 bits to a byte, the lowest
first, with the high bit set on every byte but the last; none is above 2^53 - 1.

| Bytes | Content |
| --- | --- |
| 1 | The version, 1 |
| 1 | The kind (0 `edit`, 1 `repair`, 2 `naming`, 3 `server`) times 2, plus 1 if complete |
| number, numbers | How many Yjs clients the record names, then each client |
| five lists | `typed`, `copies`, `gone`, `moved`, `back`: each the number of its ranges, then the ranges |

A range is its length (at least 1) and its first unit. In `typed`, 0 in place of
a unit means "no unit" and 1 "unknown". Every other unit is the index of its
client plus 2, then the distance `d` of its clock from the end of the last range
stored for that client (from 0 for the first one): `2d`, or `-2d - 1` for a
distance below zero. A range in `copies` or `gone` goes on with the first unit it
stands for, stored the same way.

Reading gives "no record", never an error, for another version, more than 64 KiB,
bytes missing or left over, a number or a client that cannot be, more than 2^20
units, "unknown" text in a complete record, and lengths that do not add up to the
row's typed text. Each step of reading takes a byte, so it ends within the length
of the bytes. A record over 64 KiB or 2^20 units is not written.

Sizes, measured: one letter 16 bytes (its update 89), 40 letters typed one by one
19 (440), a pasted line of 5,000 characters 17 (5,089), a paste of 100 lines 512
(16,263), Enter in the middle of 2,000 characters 27 (1,198).

### Its tests

`written.test.ts` has the cases one by one. `written.random.test.ts` compares every
edit of a random walk with what follows from the characters: in documents where
every character is another one, what each unit is follows from its character
alone; in documents of three letters, equal letters change places. In both, what the
copies say is read in order and compared with the character each place must hold,
through undo and redo, with and without callouts, code, moves and toggles. Where each place went
follows there from the kind of edit.
`written.order.test.ts` takes nothing about the order for granted: it makes each edit
on two pages of the same shape, one where every letter is another one and one where
all lines are equal, and the first shows where everything went.
`ranges.written.test.ts` does the same for the edits across blocks, for each kind of
block at both ends.
`written.moves.test.ts` walks two editors that move each other's text, with a
tracker: with and without anyone asking, every update and answer is the same, and
every unit of a repair is told. The iPad's `record.test.ts` and
`record.random.test.ts` do the same for records, the latter through the editor's
controller.

`moves.records.test.ts` replays rows with what they wrote and without, and says in
each case what the page ends as. `moves.records.random.test.ts` does that with random
pages. Where nobody deletes, it holds that what the rows wrote leaves no more
characters missing or shown twice than comparing text does, but for the seeds it
names.

| Variable | Default | |
| --- | --- | --- |
| `WRITTEN_SEEDS`, `WRITTEN_FIRST_SEED` | 300, 1 | Seeds of `written.random.test.ts`, each in both kinds of document |
| `WRITTEN_MOVES_SEEDS`, `WRITTEN_MOVES_FIRST_SEED` | 150, 1 | Seeds of `written.moves.test.ts` |
| `MOVES_RECORDS_SEEDS`, `MOVES_RECORDS_FIRST_SEED` | 400, 1 | Seeds of `moves.records.random.test.ts`, each in four kinds of page. `MOVES_RECORDS_SHOW` prints one seed |
| `NIBLOFT_RECORD_SEEDS`, `NIBLOFT_RECORD_FIRST_SEED` | 300, 1 | Seeds of the iPad's `record.random.test.ts`, each in both kinds of typing |

Setting the number of seeds also prints what the run held.

## Coverage and extending the model

Supported families include paragraphs, headings, code blocks, bullet/ordered/task lists and
items, blockquotes, callouts, toggles, dividers, hard breaks, link chips, inline math, page links,
date mentions, user and group mentions, and the web's bold, italic,
underline, strike, code, link, text color and highlight marks. Shared attrs
include block IDs, alignment, colors, edit metadata and task repeat fields.
Dividers and blockquotes support projection, insertion and their known
attributes; callouts projection, wrapping and lifting, and the emoji, color
and block ID the web stores; toggles projection, making and unmaking, and their
level, color and block ID. Lists support item indentation and lifting. Nested nodes with
unsupported attributes, incompatible positions or unknown content they
would have to move remain protected. Tables, columns, tabs, synced blocks,
embedded databases and other block families remain opaque. The package
provides no native view, rich clipboard, transport, persistence, presence or
undo stack. A split or join involving a paragraph with an opaque inline
atom refuses. A supported atom with unknown attributes or children is
treated as opaque.

1. Add the family to the web-side schema comparison and generate an authentic
   fixture with the actual extension. Refresh fixtures with
   `UPDATE_DOCUMENT_FIXTURES=1 pnpm --filter @nibloft/web test test/documentModelFixtures.test.ts`.
2. Verify names, groups, content expressions, attributes and marks on both
   sides. Define the accepted stored domains and preserve existing wire
   defaults, including values created by older clients.
3. Add read-only projection coverage and prove the authoritative bytes and
   transaction count remain unchanged. Preserve unfamiliar descendants
   and their attrs, even inside a supported parent.
4. Preflight each edit before the transaction. Test a protected range
   refusal, neighboring Y identities, both directions of web exchange and
   any affected anchor. Add the case to the portable suite and run it in
   release Hermes before shipping the family.

Edits across blocks have their tests in `ranges*.test.ts`. The web's
`documentModelRanges.test.ts` compares them with its own editor: every range of its
pages, each kind of block at both ends and in between, and random pages
(`RANGE_PAGES`, 60 by default). The iPad's `ranges.undo.test.ts` undoes the largest
deletion that is let through.

Marks have theirs in `marks.test.ts`. The web's `documentModelMarks.test.ts` compares
them with its own commands and its link dialog: every range of eight pages, random pages
(`MARK_PAGES`, 60 by default), and what two browsers make of the same edit and typing.

Inserted items have theirs in `inlines.test.ts` and, with a browser typing in the same
line, in `inlines.moves.test.ts`. The web's `documentModelInlines.test.ts` compares
them with its own commands: each kind at ten places of a line, and what a peer types
in the line meanwhile.

Toggles have theirs in `toggle.test.ts`, also for what a repair does where someone writes in a line that became a title.
The web's `documentModelToggle.test.ts` compares each key and command with its own, open and closed, at every place a
toggle can stand; those for ranges, marks and moves have toggles among their pages.

Moves have theirs in `moveBlock.test.ts` and, beside someone else's edits, in
`moveBlock.concurrent.test.ts`. The web's `documentModelMoveBlock.test.ts` compares them
with its own key and its own selected blocks: every line of fourteen pages both ways,
every run of blocks, and random pages with cards (`MOVE_PAGES`, 60 by default).

Test the package with `pnpm --filter @nibloft/document-model test`. The
incremental fuzzer defaults to 10 seeds and 80 steps. Set `FUZZ_SEEDS` and
`FUZZ_STEPS` to run a larger sample. The portable corpus consumes checked-in
JSON fixtures and uses no Node APIs.
The web test generates and checks those fixtures against `baseExtensions`
and y-tiptap, with browser globals stubbed and no editor DOM. The iPad's
Release Hermes corpus runs the model against the same fixtures through
`src/reuse/document`. The real-device trial covers mixed-client testing over
the live transport.
