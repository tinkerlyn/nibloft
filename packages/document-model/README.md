# Document model

`@nibloft/document-model` is the headless binding for Nibloft's Yjs Document body.
The page ID names the room and the `default` XML fragment holds its content. A native
client can project a snapshot and submit edits using UTF-16 offsets. The runtime
uses Yjs 13.6.33, ProseMirror through TipTap PM 3.35.1, and the same lib0 version as
y-tiptap 3.3.1. The stock binding runs only in the tests.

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
  local transaction. Edit tracking, when configured, uses a separate metadata
  transaction. Structural changes operate on a small validated region.
  ProseMirror supplies content expressions, attribute defaults, mark rules
  and pure fragment operations. There is no ProseMirror document-to-Y
  reconciliation on the live fragment.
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
fragment and never performs that upgrade. Reproject after local or remote
transactions. Use a projection's revision and refs together. A block ref
identifies a live Y item and survives edits to its contents. Call
`binding.destroy()` to remove its observer. The caller owns the Y.Doc.

- `project()` returns `DocumentProjection` with `blocks` and a `revision`.
  Blocks distinguish text, structured and opaque content. A hard break or
  opaque inline element occupies one offset. Text has its original UTF-16
  length, recognized marks and optional protection. Unknown payloads stay
  in their Y types.
- `apply(intent, revision)` returns a typed refusal or a success with
  `inserted`, `changed` and `removed` block refs in document order.
  `selection` contains Base64 Yjs relative anchor and head positions when an
  edit places a text caret or changes a text selection. A null selection lets
  the caller retain its current selection. `createSelection(range)` and
  `resolveSelection(selection)` encode and resolve ordinary selections,
  including a collapsed caret in an empty paragraph.
- `replaceText` inserts, deletes or replaces within one text block.
  `toggleMark` handles a nonempty range of known text. Other intents
  insert a supported root block or hard break, set a known attribute,
  switch paragraph and heading, split or join sibling prose, insert a list
  item, convert a text block to a list, indent or outdent a list item,
  delete a known block, or perform Backspace at a text block's start.
  Enter inside a list item splits the item. On an empty item it lifts the
  empty line out of its list, or creates a new blank item in the outer list
  when TipTap does. A known block with opaque
  descendants cannot be deleted. Multi-block paste is outside this API.
- Enter copies the source attributes on a mid-prose split as TipTap does,
  including an existing block ID. At the end it carries the alignment
  to a new paragraph. At the start of a nonempty heading it inserts an
  empty paragraph above the intact heading. At the start of another
  nonempty prose block, Enter inserts a new empty block and retains the
  original text item and its relative positions. A new task item uses web
  defaults for check state and repeat settings.
- Refusals include `protected-content`, `missing-block`, `invalid-range`,
  `invalid-text`, `invalid-attribute`, `invalid-mark`,
  `unsupported-structure`, `stale-projection` and `active-transaction`.
  A refusal emits no transaction. A request to apply inside another Yjs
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
- `createAnchor(range)` returns the web's Base64 Yjs relative start and end
  plus the quote for a supported passage within one block. The start sticks
  to the first character and the end to the last. `resolveAnchor(anchor,
  quote?)` resolves a live passage, searches for a unique visible occurrence
  of the optional quote, or returns null. Multi-block and whole-node
  comments are reserved for the broader comments feature.

## Concurrency

Yjs cannot move or rename an XML item in place. A concurrent change within
a slice deleted by another peer can be superseded even when it authored
compatible content. The guard protects opaque items present at preflight.

| Intent | Yjs identity and concurrent edits | Web comparison |
| --- | --- | --- |
| `replaceText` within a text run, `toggleMark`, `setBlockAttribute` | Keeps the shared item. Edits to retained content and unrelated attrs survive. Normal Yjs deletion and same-key formatting or attribute conflict rules apply. | Same as the web binding. |
| `insertBlock`, `insertListItem` | Inserts new items and keeps adjacent shared items and anchors. | Same as the web binding. The wire test checks populated defaults. |
| `setBlockType` with a different name, `convertToList` | Recreates the renamed or wrapped block. Concurrent typing, formatting or attrs inside the deleted block can be lost. Passage anchors can fall back to the quote. | Same as the web binding when it changes the Y parent or name. |
| `splitBlock`, `insertHardBreak` inside text | On a nonempty prose split at offset zero, the unchanged text keeps its original Y item. In a mid-text split one text slice stays in place. A list split retains trailing children when the existing Y item becomes the right side. Edits and anchors inside a recreated slice can be affected by its deletion. | Same wire as the web binding. The web can recreate offset-zero prose between mapped siblings. The native split keeps its text and anchors. List splits use the web's mapped-sibling and child-equality rules for trailing content. |
| `joinBlocks`, Backspace joining text | Keeps the destination text when possible. The joined-in block is removed and concurrent edits or anchors inside it can be lost. | Same as the web binding for the tested joins. |
| `replaceText` across a hard break | Recreates the following portion in the first text run. Its old Y positions can stop resolving. | The web uses the same wire shape. This concurrent case remains unverified. |
| `indentListItem` | Recreates the moved item under another parent. Concurrent edits in the moved item can be lost. Adjacent items stay in place. | Same as the web binding in both merge orders. |
| `outdentListItem` or Backspace lifting an item | Lifting the first outer item preserves the original list and its surviving siblings, including their anchors. A middle split retains the side chosen by the web's sibling reconciliation, including a larger trailing half when the surrounding blocks do not anchor the left. Nested outdent keeps the holder's prefix and recreates the blocks that cross the lifted item. Concurrent edits inside recreated items can be lost. | Same as the web binding in the tested first and middle cases. |
| `deleteBlock` | Deletes the selected known block. Concurrent edits targeting that block or its children can be lost. Other Y items stay in place. | Same Yjs deletion rule as the web binding. |

### Known limitations

Backspace at the start of a list paragraph can lose typing from an offline
collaborator in another item. The web tests exercise TipTap's ListKeymap and
the native intent in both update orders. In the nested list fixture, lifting
`one` loses typing in `n2`, and lifting `two` loses typing in `one` and `n1`.
In the fixture with empty items, lifting the first empty paragraph inside the
outer ordered list loses typing in `x1`. Both clients produce the same
document in each case.

The model matches the web in both update and client-ID orders. Improving
how offline typing is recovered after these lifts is tracked in
[issue #105](https://github.com/tinkerlyn/nibloft/issues/105).

## Coverage and extending the model

Supported families include paragraphs, headings, bullet/ordered/task lists and
items, blockquotes, dividers, hard breaks, and the web's bold, italic,
underline, strike, code, link, text color and highlight marks. Shared attrs
include block IDs, alignment, colors, edit metadata and task repeat fields.
Dividers and blockquotes support projection, insertion and their known
attributes. Lists support item indentation and lifting. Nested nodes with
unsupported attributes, incompatible positions or unknown content they
would have to move remain protected. Tables, columns, tabs, synced blocks,
embedded databases and other block families remain opaque. The package
provides no native view, rich clipboard, transport, persistence, presence or
undo stack. Incremental projection and targeted structural edits for
paragraphs containing opaque inline atoms are tracked in issue #105.
Structural edits that would split such a paragraph currently refuse the
edit. This includes inline mentions, page links, dates and equations.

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

Test the package with `pnpm --filter @nibloft/document-model test`. The
portable corpus consumes checked-in JSON fixtures and uses no Node APIs.
The web test generates and checks those fixtures against `baseExtensions`
and y-tiptap, with browser globals stubbed and no editor DOM. The iPad's
Release Hermes corpus runs the model against the same fixtures through
`src/reuse/document`. The real-device trial covers mixed-client testing over
the live transport.
