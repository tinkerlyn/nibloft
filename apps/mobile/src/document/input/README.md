# Document input bridge

JavaScript owns the document. One iPad `UITextView` uses TextKit 2 for the
entire flow, with one paragraph per projected block. UIKit supplies the
keyboard, native text interactions, selection, and input traits. Swift caches
the display projection and never submits the contents of the text view.

## Messages and revisions

- Mount one view per document with a snapshot. All subsequent deliveries use
  the view's ordered `deliver` function. A patch advances exactly one revision
  and can contain several operations against the result of the preceding operation.
  Revisions and client sequences are safe JavaScript integers. Block refs are
  opaque strings. A structural splice addresses block indices, a text splice
  addresses a half-open range within a single block, and an attributes operation
  changes marks or presentation without changing the displayed characters.
- Points use a block ref and UTF-16 offset. The newline separating two blocks
  belongs to neither, so the end of one block and the start of the next are
  distinct points. A soft break is U+2028 and an atom occupies one U+FFFC.
  A selection can span several blocks, and so can a deletion, a replacement,
  a paste, a mark, a link and a block type ([below](#a-range-over-several-blocks)).
- Reject isolated surrogates and endpoints inside a surrogate pair. UIKit moves
  the caret by grapheme and handles text-interaction gestures. Swift uses
  composed-character ranges for backspace and forward delete. IMEs and
  autocorrect can otherwise replace a scalar-aligned subrange of a grapheme.
- Edits travel in batches: one `edits` event, `{ revision, edits: [{ sequence, edit }] }`,
  with the displayed revision and an increasing client sequence per member.
  JavaScript replies with one `acks` delivery holding one acknowledgment per
  member: applied with an optional patch and resulting selection, or refused
  with a reason. No-op application has no patch. Remote patches and
  acknowledgments share the same ordered channel. A gap requires a fresh
  snapshot and clears outstanding requests. Mount a new view with a new
  snapshot when changing documents. Selection notifications
  report the displayed revision and are informational.

## The field of a comment

With `comment`, the same view is the field a comment is written in (`src/discussion/writing`). JavaScript then has a
`CommentDraft` behind it instead of a page's text. Return emits `submit` in a plain line, and is a `split` in a list, a quote
or code; Command-Return always emits `submit`, Escape emits `cancel`. Both wait until what was typed before is acknowledged, so
a comment is never sent without its last letters. `height` tells how tall the text is. Lists, quotes and code are one
`formatBlocks` edit over the lines selected, and a link can be put in at the caret. The view has no bar of its own there, and
no find. Text that becomes formatting while more is typed changes the lines: the edits behind it are refused as `stale`, and
the view asks for them again in the new text.

## In-flight input

Committed text waits for JavaScript acknowledgment. This avoids applying an
edit twice and keeps the model's protection and structural rules authoritative.
Each character incurs a bridge round trip before it appears. The prototype
measures that delay against the goal of p95 under 100 ms from key to display.

Native keeps one batch in flight and queues the keys typed meanwhile. As soon
as the batch is acknowledged, it sends everything queued in the next one, so a
burst costs about one more round trip however long it is. A batch holds text
insertions, replacements and deletions inside one block, grapheme deletions
that stay inside a block and soft breaks, followed by at most one other edit
(split, join, mark, list and task commands, undo). A text edit in another block
waits for the next batch.

Each member targets the state the earlier members leave. Swift computes it
against a scratch copy of the block text with the earlier members applied
(`OptimisticScratch.swift`): where the caret lands after the keys before it,
which grapheme a backspace removes, where a captured range moved to, and
whether a protected span is in the way. The scratch copy is never drawn. It is
the seam for optimistic display: drawing it would show keys before their
acknowledgment.

Successive keystrokes at the unchanged caret follow the predicted landing
position. Explicit replacements from the keyboard keep their captured ranges,
moved past the earlier members. A user selection change takes precedence over
a delayed landing selection, and later keys then start from the new selection.

Moving the caret makes UIKit's keyboard finish the keys waiting with it, inside
the `selectedRange` setter. So a key can arrive while Swift applies a delivery,
above all in the first burst after a page opens, when the keyboard is slowest.
Such a key is queued like any other: it follows the caret and is sent once the
delivery is applied. The text view never inserts it itself, which would put it
on display without it reaching JavaScript, and put every later offset out of
step.

JavaScript applies the members in order in one turn. Consecutive insertions
that continue at the previous landing point, and consecutive backward
deletions, become one model edit; that group's patch and landing selection
travel on its last acknowledgment, and its other members are acknowledged
without a patch. When a member is refused, JavaScript refuses the rest of the
batch as `stale`, and Swift queues those requests again against the displayed
state, which then holds the members applied before the refusal. A request whose
range Swift computed from text a refused member inserted, such as a backspace
over a refused key, is refused as a conflict instead.

Incoming patches move selection and queued ranges using UTF-16 splice deltas.
Insertions at a collapsed caret move it after the insertion. Nonempty edit
ranges exclude insertions at either boundary. An intervening patch that changes
the interior of a queued replacement invalidates it. If JavaScript refuses the
first member of a batch as stale, because a remote patch reached the model
first, native retries it once with a new sequence using its rebased range,
provided no intervening edit invalidated it, and recomputes the members after
it. A structural splice that removes or rewrites an edited block invalidates
the pending edit. The current projection and its selection remain visible
through a refusal.

The queue itself has no UIKit in it (`InputQueue.swift`), so the rules above
and the next one have unit tests that run on the Mac (`test/document/input`).

### A range over several blocks

Backspace, a typed key, Return, a cut and a paste over a selection of several
blocks are one `delete`, `replace` or `paste` edit with the whole range, a
mark or a link over it is one `toggleMark` or `setLink`, and a block type, a
quote, a callout or a depth one `formatBlocks`. It is
always the last member of its batch. Two rules differ from an edit in one block:

- **Any change by someone else to a block from the first to the last one of the
  range, or a block added between them, that arrives between the person's action
  and its application is a conflict.** It does not matter where in the block the
  change is. JavaScript refuses the edit as `stale` when such a change reached
  the model first, since the batch names an older revision, and Swift then finds
  the conflict as it applies the change's patch.
- **An edit with a conflict is refused as `changed`, not applied and not cut
  down to a part of the range:** nothing is deleted, the selection stays, and a
  message says so. A change outside the range moves it, as with one block.

An earlier key of the same person conflicts only if it changes something between
the two ends. Once an edit over the range is applied, what was pressed over the
same selection after it goes to where that edit left the caret, and from then on
follows the caret like any other key (`applied` in `InputQueue.swift`). It does
so also when the edit changed nothing between the two ends, as when only the
line break beside a card is selected, and when the person has selected something
else since. A key pressed at a caret or in one block never spreads over several
blocks because the selection changed meanwhile. Keys typed within a second after
a `changed` refusal over the same selection are refused as well, so that the
rest of a word does not go where its first letter was refused.

The link prompt keeps its place while it is open. Its answer is for the text that
was selected when it opened, wherever changes moved that text, and is refused as
`changed` if someone else changed that text itself, in one block as well: the
person cannot see the page change behind the alert.

A key that UIKit hands over while Swift applies a delivery (see above) counts as
pressed over what was selected when the delivery arrived, not over what the
view has selected halfway, which can reach over text the person never selected.
So after the answer to a deletion it goes to the caret, and with someone else's
change in the range it is refused as `changed`. If the place of its caret is
gone, or UIKit names a range the text no longer has, it goes to the caret the
view shows, and no selected text goes with it.

**A move of the selected lines** (`moveBlock`) can write them anew in their new
place, so the blocks that a waiting key was pressed over are gone. The answer's
selection says where the lines are now. A key pressed at a caret or in one line
goes to the caret, as after any edit. One pressed over several lines goes to
those lines in their new place, not to a caret (`applied` too), because the
person moved them and changed nothing in them. A key that someone else's change
has met is refused as before.

The harness measures from receipt of a UIKit command to the first display-link
tick after the acknowledged mutation, including queue and bridge time. This
approximates presentation and excludes hardware event delivery and scanout.

## Marked text

UIKit owns the marked-text overlay. Swift saves the original relative target
and the attributed slice it replaced. Lifecycle events report begin, update
and end, without publishing provisional text. All deliveries wait in order
until the marked range closes. This deliberately delays even independent
visible remote edits for the short duration of a candidate session and avoids
resetting the input system's marked range.

On commit, Swift removes the temporary overlay, applies the queued deliveries,
then queues one replacement against the latest revision; it travels in the
next batch like any other text edit. Edits before the
original range shift it, edits after it leave it in place. If a text splice
overlaps the range, Swift collapses the replacement to an insertion at the
mapped start, preserving remote text and submitting the candidate once. If a
structural edit removes or rewrites the composing block, or the destination
becomes protected, Swift reports a refusal without applying the candidate.
An empty cancellation of the marked range restores the original slice.

The Japanese and Chinese keyboards ask the delegate about each letter before
they mark it. Swift allows it for them, and the letter arrives in
`setMarkedText`; refused there, it would go into the text uncomposed. List
markers and cards below the marked text move with their lines meanwhile.

Over several blocks, composing starts with an ordinary deletion of the range,
sent before the overlay is drawn, and the composed text is inserted where that
deletion leaves the caret. So the deletion follows the rule above, a cancelled
composition leaves the lines deleted, and undo takes two steps: the text, then
the deletion. If the deletion is refused, so is the text.

## What the input draws

A block is a paragraph, a heading (`heading1`–`heading3`), a list item
(`bullet`, `ordered`, `task`), a `codeBlock`, a `divider` or a `card`. Its style adds `quote`
(the number of enclosing quotes, one bar each), `callouts` (the callouts around
it, the outermost first, each with its emoji, its background and whether the
block is its first or last), `toggles` (the toggles it is held in, a title's own
among them) and, on a title, `toggle` (`open` or `closed`; what a closed one holds
is not among the blocks, only its text, in `preview`), `depth` for list nesting,
`marker` (the bullet or number, computed in JavaScript so numbering follows the
model), `continuation` (a further paragraph of the list item above, without a
marker), `checked`, `align` and a palette `color`. Checked to-dos are struck
through and dimmed, as the read view draws them.

A run is text with marks (bold, italic, underline, strike, code, link,
highlight, colour) or an atom: `{ text: "\uFFFC", atom: { kind, label } }`.
U+FFFC is valid only as a whole atom run, and `applyPatch` refuses it anywhere
else. A known atom (mention, date, page link) is drawn as its label in a filled
box and deleted as one character. A link to a page has `page` and its address as
`href`; one to an item also `item { key, status? }`, drawn as the key, the title
and the status, and `spoken`, what VoiceOver reads. An opaque atom is drawn with a dashed outline
and sits under a protected span, so edits touching it are refused.

A divider is one character drawn as a rule. A card is one character for a
block the input cannot edit (a database, a table, an embed): it shows its `icon`
(an SF Symbol name), `label` and up to three lines of `preview`, and a View
button that sends `open { block }`. Typing in a card is refused as
`protected`; Enter after it adds a paragraph. The card's character only holds
its place: the card itself is a view laid over it, like the list markers,
checkboxes and quote bars. UIKit loaded `NSTextAttachmentViewProvider` views
for this editable TextKit 2 text view but never put them on screen (iPadOS
26.5), so the input does not use them.

These views cost what is on screen, not what is in the Document. On each
layout pass the input lays out TextKit 2's viewport, walks only the layout
fragments in it, and finds each fragment's block by its UTF-16 offset with a
binary search. Markers, checkboxes, quote bars and cards are made only for
those blocks, from the fragment's own frame and first line. So is a callout's
box, one for all its blocks on screen, laid under the text, and the box of
code, with its language as the label. The arrow of a toggle is a button beside its
title, at least 44 points high and wide, and an empty title shows the web's
placeholder. Views that
leave the viewport go back to a pool for the next pass. Nothing asks for
layout outside the viewport, so TextKit 2 keeps estimating the rest. A
checkbox stays a button of at least 44 points with the to-do's label, value and hint, so
VoiceOver reaches the to-dos on screen; the text itself stays readable to the
end. The views take their colours from the appearance, in light and dark.

A code block is one block, and each of its lines a paragraph of the text view:
the storage has a newline where the protocol has U+2028, at the same offset.
TextKit 2 lays a paragraph out whole. With 1,000 lines in one paragraph each
key took half a second (on a Mac, not optimised), and 15 ms with a paragraph
for each line. Only the first
line has the space for the box's head above it and only the last one that for its
edge below, so `placeLines` styles the lines around each edit again. The
keyboard's corrections are properties of the whole text view: `refreshTraits`
turns them off while the caret is in code, and has the keyboard read them again.

Each kind of block has the space above that the read view gives it (both take
it from `../read/spacing.ts`), so a page hardly moves when it changes between
reading and editing. Two small differences stay. The space depends on the
block alone, never on the one before it, so one patch redraws one block: the
first item of a list is as close to the text above it as to the next item,
6 pt closer than in the read view. And TextKit puts the glyphs of a line
taller than its font at the bottom of the line, React Native in its middle,
which moves headings by about 3 pt against the text around them. The caret is
as tall as its block's font and stands at the bottom of the line too.

Drawing the gutter inside an `NSTextLayoutFragment` subclass would have cost
the same per frame, but checkboxes and cards have to be views: a button
VoiceOver can focus and press, and a card with its own View button. One kind
of drawing for all four kept the code in one place. The block coordinates
follow each patch: an edit inside a block shifts the offsets after it and keeps
the ref index, and only a structural splice walks the blocks again.

Swift holds no user-visible text. The `labels` prop carries every string it
shows or announces, from `inputLabels()`. VoiceOver hears:

- the text view: the body label, then the text, atoms read by their labels;
- a known atom: its label; an opaque atom: its label and "protected";
- a divider: "Divider";
- a card: its name and first preview line, with a hint to open it, then a
  separate "View, name" button;
- a checkbox: the to-do's text with the value "Done" or "Not done" and a hint
  to toggle it (no hint and not enabled when read-only);
- the arrow of a toggle: its title's text, "expanded" or "collapsed", and a hint
  to open or close it, also when read-only;
- list markers, quote bars, a callout's box and emoji, and the box of code:
  nothing, as in the read view. The language is read as a text of its own.

The text view offers VoiceOver two actions while it can be edited, "Move up" and
"Move down", for the line the insertion point is in.

## Edits, refusals and events

Besides text edits, splits and joins, Swift sends `toggleMark`, `setLink
{ range, href }` (a missing or null `href` removes the link),
`paste { range, text, fragment?, html? }`, `deleteBlock { block }` for a divider, `moveBlock
{ range, direction: "up" | "down" }`, `setBlockType { at, blockType }`,
`insertBlock { at, blockType: "divider" | "quote" }`,
`formatBlocks { range, format }` for a block type, a quote, a callout, an indent
or an outdent [over several
blocks](../edit/README.md#block-types-quotes-callouts-and-depth-over-several-blocks),
`insertInline { range, expected, inline }` for a choice in the
["@" list](../edit/README.md#the--list), `showLinkAs { at, style: "chip" | "link" }`,
`indent`, `outdent`, `toggleTask`, `toggleCallout { at }`, `toggleDetails { at }`,
`indentCode { range }`, `outdentCode { range }` and `exitCode { at }` for Tab,
⇧Tab and ⇧Return [in code](../edit/README.md#code), `undo` and `redo`. JavaScript checks a link
with the read view's rules (`normalizeHref`, then `linkTarget`) and refuses
anything else as `invalid-text`.

Refusals add `too-large` (an insert over 24,000 UTF-16 units or a paste over
200 lines, which Swift refuses itself but for a paste into code and one with its structure, whose text may take 1 MiB,
and a paste over the
[paste budget](../edit/README.md#plain-text), which JavaScript refuses),
`read-only`, `changed` ([above](#a-range-over-several-blocks)), `closed` (the range
goes over a [closed toggle](../edit/README.md#toggles), which Swift refuses itself for
all but marks, links and formats) and
`range-too-large` (undo could not bring back what the edit deletes, or the
lines to format are more than one update holds). A refusal
can carry the `name` of the block in the way: a card's label, or how its text
starts. Events add
`open { block }` from a card, `openLink { href }` from Open Link or a tap on a
link, a link chip or a link to a page, `mention { mention? }` while an "@" and a word stand
before the caret or the caret is at a [key](../edit/README.md#the--list), `listKey { key }` for the keys the open list takes,
`disclose { block, open }` from the arrow of a toggle, once everything typed before
is answered, `find { active, block? }` as the system's find bar comes and goes, and
`scroll { offset }` when scrolling settles. Deliveries add
`{ type: "state", canUndo, canRedo }`; the controller sends it only when either
changes, since each delivery is a trip to the main thread.

The keyboard's Delete key does not call `deleteBackward` first: it asks the text
view's delegate to remove the character before the caret. At the start of a line
that range spans the end of the line above, and the view takes it as Backspace.
At the start of the page the range is empty; the delegate allows it, and UIKit
then calls `deleteBackward`. With text selected, over one line or several, it is
Backspace over the selection. The scripted check calls `deleteBackward` itself, so
only a key pressed on the simulator or a device covers this.

Backspace at the start of a list item or of a line in a quote, a callout or a toggle
sends `joinBackward` whatever stands above, since it can lift the line out instead of
joining it. So does the start of a toggle's title, also below a divider. Backspace after a
divider elsewhere, forward delete before one, or a
selection holding only a divider sends `deleteBlock`.

## Commands

Hardware shortcuts, the edit menu and the shortcut bar send the same intents. In the edit menu they come before the
system's own items:

| Command | Keys | Edit menu | Shortcut bar |
| --- | --- | --- | --- |
| Bold, italic, underline | ⌘B, ⌘I, ⌘U | yes | |
| Strikethrough | ⌘⇧S (as the web editor) | yes | |
| Code, highlight | ⌘E, ⌘⇧H | yes | |
| Link | ⌘K, a native alert asking for the address | yes | |
| Open link | | yes, on a link or a chip | |
| Show as chip, show as link | | yes, on a link, on a chip | |
| Mention | "@" | | block menu |
| Paragraph, headings | ⌘⌥0–3 | | block menu |
| Bullet, numbered, to-do | ⌘⇧8, ⌘⇧7, ⌘⇧9 | | block menu |
| Quote, callout, toggle, code block, divider | | | block menu |
| Indent, outdent | Tab, ⇧Tab in a list or in code | | yes |
| Move up, move down | ⌘⇧↑, ⌘⇧↓ | | block menu, and VoiceOver's actions |
| To-do check | | | yes, and the checkbox |
| Line break; in code, a new line below the block | ⇧Return | | |
| Undo, redo | ⌘Z, ⌘⇧Z, three-finger gestures | | yes |

The text view's undo manager forwards undo and redo to JavaScript, which owns
the history; it registers nothing itself, and `state` tells it whether undo
and redo are available. The history is the editing document's `Y.UndoManager`
([undo](../edit/README.md#undo)). UIKit's own formatting actions (`toggleBoldface` and others)
are turned off so every format goes through JavaScript.

A held link opens the app's own menu: Open Link, which does what a tap does, Copy
Link for an address with a scheme, and Show as Chip. A held link chip offers the
same with Show as Link. Neither has the system's preview, a web view that loads
the page over the network when someone only holds the link.

## Showing a block

`show(refs)` scrolls to the first of `refs` that is on display, to a fifth of
the visible height, and colours it for 2.5 seconds (`InputReveal.swift`). It is
a command of the view, not a delivery: it changes no text, revision or undo,
and opens no keyboard. TextKit 2 estimates the height of text it has not laid
out, so the block is measured again after each scroll until it stays, and a few
times more in the next 1.5 seconds unless the person scrolls. With Reduce
Motion the colour goes at once instead of fading. With VoiceOver on, the focus
moves to a card or a to-do's checkbox. Any other block is part of the one text
element, so the insertion point moves to its start and its words are announced.

## Paste, copy, drop and find

Paste sends the pasteboard's plain text as one `paste` edit; JavaScript turns
each further line into a new block as Enter would, in one patch. A text drop is
a paste at the drop point. Text dragging and Writing Tools are off. Copy and
cut write plain text with atom labels and card previews in place of U+FFFC, and
every line break of the selection, also one at its edge: whole lines that are cut
and pasted in the same place are the same lines again.
Cut deletes only once the pasteboard holds the copy.

`InputCopy.swift` puts the structure beside the text. After the text it sends
`copy { id, revision, range }`. The `id` is a random number that also stands
beside the text, as `com.nibloft.document-copy`, and the
`copied { id, fragment, html }` delivery is written, in place of that number,
only while it is still there: something copied since stays. (The pasteboard's
`changeCount` cannot tell: iOS raises it by itself a moment after a copy.) If the
page had changed by then (`stale`), it asks again while the same text is
selected, three times at most.
The HTML is there twice, as `public.html` and in a `com.apple.webarchive`: iOS
makes rich text of any HTML, and Safari reads that before the HTML, without
quotes, to-dos, colours and mentions, but a web archive before both.
A paste takes along `com.nibloft.document-fragment`, and HTML with
`data-pm-slice`, up to 1 MiB each, and leaves to JavaScript what they are worth
([Paste](../edit/README.md#paste)). Longer text beside them refuses the paste, as
longer text alone does. Paste and Match Style and a drop send the
text alone.
Find works on the displayed text, and Replace goes through the ordinary
replacement path as a `replace` edit. UIKit keeps the places of what it has
found, so `DocumentFindSession` searches again once a replacement is on the page
or blocks came or went, and Replace writes nothing over text that is no longer
what was searched for. A replacement by Find keeps its place, also where that is
the selection, and does not follow the caret as a key does.

## Props

`readOnly` turns editing off while selection, copy and find still work; the
commands and checkboxes are disabled, and the controller refuses edits as
`read-only`. `initialScrollOffset` is applied once the content is laid out.
Timing samples are compiled only into Debug and prototype builds.

See [Expo's view API](https://docs.expo.dev/modules/module-api/#view),
[Apple's TextKit 2 storage](https://developer.apple.com/documentation/uikit/nstextcontentstorage)
and [marked text API](https://developer.apple.com/documentation/uikit/uitextinput/setmarkedtext(_:selectedrange:)).

## Model

The prototype screen drives the input through the editor's controller
([adapter and controller](../edit/README.md#adapter)) on an in-memory Yjs
Document (`prototypeDocument.ts`): the web peer's content (`sampleDocument.ts`,
`longDocument.ts`) is written as the web stores it and loaded as an update,
edits go through `@nibloft/document-model`, and the remote edit buttons make a
second in-memory peer edit its copy, whose Yjs update reaches the Document as a
collaborator's would. The checks find blocks by their `blockId`, since the
model's refs change when a block is recreated. The fixture model
(`fixtureModel.ts`) stays: the owner sample (`src/trial/sample`) edits and saves
its sample note with it, and its tests use it.

## Simulator

From the repository root, run `pnpm --filter @nibloft/mobile ios:prebuild`
and then `pnpm --filter @nibloft/mobile exec node scripts/ios.mjs document-input`.
Set `NIBLOFT_SIMULATOR_UDID` to select an iPadOS 26 device. The runner uses
the embedded Debug build and writes `apps/mobile/.ios-build/document-input-result.json`.
For manual testing, open **Document input prototype** from Home in Debug.
The prototype's Document is in memory and is not saved.

The result lists the passed cases and, for paced typing and for the nine-key
burst typed while a remote edit makes the first key stale, the display timing
samples sorted (`samplesMs`) and in arrival order (`inOrderMs`). The burst also
records the size of each batch it sent (`batches`); the check fails unless the
queued keys went out together. The check then opens the sample Document ten
times and types a first burst into each new view, with keys that the keyboard
finishes while the view moves its caret (`prototypeBurstCheck.ts`). Last, it
loads a second Document of 6,015 blocks: 5,000 numbered items in lists of 1,000, every fifth with a nested
to-do, with a card and quotes two levels deep between the lists. It types paced
keys and the same burst at item 2,500, scrolls from top to bottom, and fails if more than 300
gutter views are alive at once; the result's `decorations` lists the counts it
saw (about 30, one screen). The polling during timed typing waits for the
timing events before it inspects the view, because an inspection holds the
main thread.

Without a simulator, `test/document/input-keys.test.ts` compiles the same text
view and queue for Mac Catalyst and types into them (`InputKeysTests.swift`).

On an iPad Air 11-inch (M4) simulator in a Debug build, an earlier run with
one edit in flight gave 173 ms median and 231 ms p95 for the burst; batching
brought it to about 30 ms. In December 2026 six runs of `main` and of this
change, alternating on the same simulator in one session, gave these medians
of each run's median and p95 (Debug on both sides; a Release build of the check
needs a clean build with the prototype switch):

| | `main` | this change |
| --- | --- | --- |
| Paced typing, small Document | 15.7 / 46.9 ms | 19.9 / 52.1 ms |
| Burst, small Document | 28.2 / 29.9 ms | 30.3 / 54.0 ms |
| Paced typing, 5,015 blocks | – | 26.3 / 91.6 ms |
| Burst, 5,015 blocks | – | 41.2 / 58.0 ms |

Paced samples fall on frame boundaries (about 10, 15 and 26 ms), and which of
them a run lands on moved both sides together across sessions (an earlier set
of five runs each gave 26.6 ms median on both). Timers on both builds show the
same trips for the burst: the key goes out, the remote patch is applied, the
stale key comes back refused, and the batch's acknowledgement is applied. Each
apply spends 10–16 ms in UIKit's `selectedRange` setter, which costs that much
only while the text view is first responder (0.1 ms otherwise) and is the same
for 900 characters and 244,000; it is the keyboard and input system catching
up with a programmatic selection, in `main` too. The gutter adds about 1 ms
per apply. The hop from Swift to JavaScript and back varies from 1 to 31 ms on
both sides and decides most of the spread; the key that waits for the
acknowledgement, the last in a burst, shows it most. Scroll offsets are
reported when scrolling settles (end of a drag without deceleration, end of
deceleration, scroll to top), never per frame. Simulator numbers depend on the
load of the Mac; use them to compare.

With the controller editing a real Document (one run on the same simulator,
Debug, December 2026; median / p95, beside the last run on the fixture model):

| | Fixture model | Document model |
| --- | --- | --- |
| Paced typing, small Document | 14.4 / 30.0 ms | 26.3 / 51.2 ms |
| Burst, small Document | 31.5 / 71.5 ms | 67.7 / 67.8 ms |
| Paced typing, 6,015 blocks | 31.8 / 65.5 ms | 47.9 / 99.0 ms |
| Burst, 6,015 blocks | 31.0 / 47.6 ms | 86.1 / 102.7 ms |

The burst's median depends on where a frame falls: a merged run of keys is
acknowledged member by member and only the last acknowledgement carries the
patch, so the earlier keys are timed at the first frame after their
acknowledgement even when that frame comes before the patch is drawn. The last
key's sample is the time until the whole burst shows (71.5 and 67.6 ms on the
small Document, 47.6 and 102.7 ms on the long one). The extra time on the long
Document is the model's: the Hermes runtime tests (Release) give 18.1 / 24.0 ms
for a controller keystroke in the middle of a 5,000-item list, against
16.3 / 18.5 ms for the model's own keystroke in one 5,000-item list.

With guarded undo and text splices, three runs on the same simulator (Debug,
December 2026, on a Mac busy with other work, load average 10 to 17) gave
(median / p95):

| | Run 1 | Run 2 | Run 3 |
| --- | --- | --- | --- |
| Paced typing, small Document | 14.9 / 53.1 ms | 15.7 / 32.0 ms | 26.2 / 53.4 ms |
| Burst, small Document | 22.1 / 38.7 ms | 64.6 / 64.8 ms | 22.9 / 67.2 ms |
| Paced typing, 6,015 blocks | 64.0 / 106.1 ms | 65.0 / 106.0 ms | 64.9 / 103.5 ms |
| Burst, 6,015 blocks | 82.2 / 98.8 ms | 97.1 / 98.4 ms | 84.2 / 100.9 ms |

Paced keys in the long Document show at the third or the fourth frame: their
samples sit at about 48 ms or about 65 ms, with one slower key per run. With
twelve samples the median is whichever group holds the sixth and seventh, and
the p95 is the slowest key. Three earlier runs of the same code, on the
previous `main`, gave medians of 48.5, 64.1 and 48.1 ms (the first version
had 47.9 ms, the version before the splice rework 65 to 75 ms). The Hermes
runtime tests show no model time added by the splices
([performance](../edit/README.md#performance)); the hardware run in Release
decides the 100 ms target.

The scripted check uses UIKit's input and position APIs. A physical iPad is
needed to measure hardware input latency and assess candidate providers,
dictation, Apple Pencil Scribble, pointer selection and VoiceOver quality.

## Physical iPad

Debug numbers are not representative, so measure in Release.
`NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE=true` opens the prototype and its scripted
check in a Release build. Export it for both prebuild and the Xcode build:
`app.config.ts` exposes the screen, and the `DocumentInput` pod compiles the
check into Release when `pod install` sees the variable. The switch is off by
default, and the config refuses it for the App Store bundle identifier. Use
another `NIBLOFT_IOS_BUNDLE_ID` so the build installs beside a TestFlight copy
and leaves its data alone.

```sh
export NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE=true NIBLOFT_IOS_BUNDLE_ID=dev.nibloft.ipad
pnpm --filter @nibloft/mobile ios:prebuild
cd apps/mobile/ios
xcodebuild -workspace Nibloft.xcworkspace -scheme Nibloft -configuration Release \
  -destination generic/platform=iOS -derivedDataPath "$SCRATCH/dd" \
  -allowProvisioningUpdates CODE_SIGN_STYLE=Automatic DEVELOPMENT_TEAM="$TEAM" build
xcrun devicectl device install app --device "$DEVICE" \
  "$SCRATCH/dd/Build/Products/Release-iphoneos/Nibloft.app"
```

Run the scripted check on the unlocked iPad, then copy its result off:

```sh
xcrun devicectl device process launch --device "$DEVICE" --terminate-existing \
  dev.nibloft.ipad --nibloft-document-input-check
xcrun devicectl device copy from --device "$DEVICE" --domain-type appDataContainer \
  --domain-identifier dev.nibloft.ipad --source tmp/nibloft-document-input.json \
  --destination result.json
```

The check finishes within about 20 seconds and leaves the screen open. To
type by hand without the script, open the link instead:

```sh
xcrun devicectl device process launch --device "$DEVICE" --terminate-existing \
  --payload-url nibloft://debug/document-input dev.nibloft.ipad
```

Home also links to the prototype while signed out. Timing samples follow the
display link, so they come in steps of one frame.

These numbers were taken before batching, with one edit in flight.
Five runs on an iPad Air 11-inch (M4) in December 2026 gave 16.4 ms median and
16.5 ms p95 over 61 paced keystrokes, one frame at 60 Hz. The nine-key burst
during a remote edit gave 50.9 ms median and 76.2 ms p95 over 46 samples,
91.7 ms at most. Each queued keystroke waits one more frame for the edit in
flight, so the burst climbs in steps of about 16.7 ms. Batching sends the
queued keys together, so the burst should cost about one more frame instead;
it has not yet been measured on the iPad.
