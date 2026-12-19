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
  A selection can span several blocks. The prototype declines multi-block
  replacement except for an explicit join across one separator.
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

## What the input draws

A block is a paragraph, a heading (`heading1`–`heading3`), a list item
(`bullet`, `ordered`, `task`), a `divider` or a `card`. Its style adds `quote`
(the number of enclosing quotes, one bar each), `depth` for list nesting,
`marker` (the bullet or number, computed in JavaScript so numbering follows the
model), `continuation` (a further paragraph of the list item above, without a
marker), `checked`, `align` and a palette `color`. Checked to-dos are struck
through and dimmed, as the read view draws them.

A run is text with marks (bold, italic, underline, strike, code, link,
highlight, colour) or an atom: `{ text: "\uFFFC", atom: { kind, label } }`.
U+FFFC is valid only as a whole atom run, and `applyPatch` refuses it anywhere
else. A known atom (mention, date, page link) is drawn as its label in a filled
box and deleted as one character. An opaque atom is drawn with a dashed outline
and sits under a protected span, so edits touching it are refused.

A divider is one character drawn as a rule. A card is one character for a
block the input cannot edit (a database, code, an embed): it shows its `icon`
(an SF Symbol name), `label` and up to three lines of `preview`, and a View
button that sends `open { block }`. Typing in a card is refused as
`protected`; Enter after it adds a paragraph. The card's character only holds
its place: the card itself is a view laid over it, like the list markers,
checkboxes and quote bars. UIKit loaded `NSTextAttachmentViewProvider` views
for this editable TextKit 2 text view but never put them on screen (iPadOS
26.5), so the input does not use them.

Swift holds no user-visible text. The `labels` prop carries every string it
shows or announces, from `inputLabels()`. VoiceOver hears:

- the text view: the body label, then the text, atoms read by their labels;
- a known atom: its label; an opaque atom: its label and "protected";
- a divider: "Divider";
- a card: its name and first preview line, with a hint to open it, then a
  separate "View, name" button;
- a checkbox: the to-do's text with the value "Done" or "Not done" and a hint
  to toggle it (no hint and not enabled when read-only);
- list markers and quote bars: nothing, as in the read view.

## Edits, refusals and events

Besides text edits, splits and joins, Swift sends `toggleMark`, `setLink
{ range, href }` (a missing or null `href` removes the link),
`paste { range, text }`, `deleteBlock { block }` for a divider, `setBlockType
{ at, blockType }`, `insertBlock { at, blockType: "divider" | "quote" }`,
`indent`, `outdent`, `toggleTask`, `undo` and `redo`. The fixture checks a link
with the read view's rules (`normalizeHref`, then `linkTarget`) and refuses
anything else as `invalid-text`.

Refusals add `too-large` (an insert over 24,000 UTF-16 units or a paste over
200 lines; Swift refuses these itself) and `read-only`. Events add
`open { block }` from a card, `openLink { href }` from Open Link or a tap on a
link, and `scroll { offset }` when scrolling settles. Deliveries add
`{ type: "state", canUndo, canRedo }`; the prototype sends it only when either
changes, since each delivery is a trip to the main thread.

Backspace at the start of a list item or quoted line lifts it out one level
instead of joining. Backspace after a divider, forward delete before one, or a
selection holding only a divider sends `deleteBlock`.

## Commands

Hardware shortcuts, the edit menu and the shortcut bar send the same intents:

| Command | Keys | Edit menu | Shortcut bar |
| --- | --- | --- | --- |
| Bold, italic, underline | ⌘B, ⌘I, ⌘U | yes | |
| Strikethrough | ⌘⇧S (as the web editor) | yes | |
| Code, highlight | ⌘E, ⌘⇧H | yes | |
| Link | ⌘K, a native alert asking for the address | yes | |
| Open link | | yes, on a link | |
| Paragraph, headings | ⌘⌥0–3 | | block menu |
| Bullet, numbered, to-do | ⌘⇧8, ⌘⇧7, ⌘⇧9 | | block menu |
| Quote, divider | | | block menu |
| Indent, outdent | Tab, ⇧Tab in a list | | yes |
| To-do check | | | yes, and the checkbox |
| Line break | ⇧Return | | |
| Undo, redo | ⌘Z, ⌘⇧Z, three-finger gestures | | yes |

The text view's undo manager forwards undo and redo to JavaScript, which owns
the history; it registers nothing itself, and `state` tells it whether undo
and redo are available. The fixture keeps its own history and clears it on a
remote change. UIKit's own formatting actions (`toggleBoldface` and others)
are turned off so every format goes through JavaScript.

## Paste, copy, drop and find

Paste sends the pasteboard's plain text as one `paste` edit; JavaScript turns
each further line into a new block as Enter would, in one patch. A text drop is
a paste at the drop point. Text dragging and Writing Tools are off. Copy and
cut write plain text with atom labels and card previews in place of U+FFFC.
Find works on the displayed text, and Replace goes through the ordinary
replacement path as a `replace` edit.

## Props

`readOnly` turns editing off while selection, copy and find still work; the
commands and checkboxes are disabled, and the fixture refuses edits as
`read-only`. `initialScrollOffset` is applied once the content is laid out.
Timing samples are compiled only into Debug and prototype builds.

See [Expo's view API](https://docs.expo.dev/modules/module-api/#view),
[Apple's TextKit 2 storage](https://developer.apple.com/documentation/uikit/nstextcontentstorage)
and [marked text API](https://developer.apple.com/documentation/uikit/uitextinput/setmarkedtext(_:selectedrange:)).

## R06 adapter

Replace the in-memory fixture behind `DocumentInput` with a controller for
`@nibloft/document-model`. Flatten nested list and quote projections while
retaining each editable leaf ref and a separate mapping to its parent item;
task and indentation commands target that parent. Map hard breaks to U+2028,
inline atoms to atom runs and uneditable blocks to cards, preserving model offsets. Translate
insert, delete and replace into `replaceText` and route structural commands
to the guarded model. Use model revision and expected write origin internally,
and translate them to the bridge revision stream. Diff the authoritative
projection into display patches following both local and remote transactions.
Derive the post-edit selection from the model's result or relative anchors.
R06 owns transport, durability, undo history, rich paste and live presence.

## Simulator

From the repository root, run `pnpm --filter @nibloft/mobile ios:prebuild`
and then `pnpm --filter @nibloft/mobile exec node scripts/ios.mjs document-input`.
Set `NIBLOFT_SIMULATOR_UDID` to select an iPadOS 26 device. The runner uses
the embedded Debug build and writes `apps/mobile/.ios-build/document-input-result.json`.
For manual testing, open **Document input prototype** from Home in Debug.
The fixture is in memory. H0/C06 owns the installable sample and persistence.

The result lists the passed cases and, for paced typing and for the nine-key
burst typed while a remote edit makes the first key stale, the display timing
samples sorted (`samplesMs`) and in arrival order (`inOrderMs`). The burst also
records the size of each batch it sent (`batches`); the check fails unless the
queued keys went out together. On an iPad Air 11-inch (M4) simulator in a
Debug build, an earlier run with one edit in flight gave 173 ms median and
231 ms p95 for the burst. With batches, one run in December 2026 gave 30.3 ms
median and 50.8 ms p95 (`batches: [1, 9]`), the nine keys landing in the same
frame. After this slice added presentation and commands, four runs on the same
simulator gave 46–80 ms median for the burst, still `batches: [1, 9]`, with
paced typing at 18–21 ms median. The model takes about 0.1 ms per batch and
native drawing a few milliseconds; the rest is the trips between JavaScript and
the main thread in the Debug build, not yet explained. Simulator numbers depend
on the load of the Mac; use them to compare.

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
