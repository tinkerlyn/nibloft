# Native Document editor

> **Switched on.** The editor opens Documents on every server that advertises the Document routes ([The
> gate](#the-gate)). What it cannot do yet and its known faults are under [Not yet supported](#not-yet-supported).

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
| Session | `session.ts`, `remote.ts`, `shown.ts` | One per account and page, shared by every pane showing it. Owns the editing `Y.Doc`, its binding and its undo history, merges server changes and records local updates. `shown.ts` gives the reader the body with the page's unsent editor rows on top while it has any. |
| Journal and sender | `journal.ts`, `send.ts`, `migration.ts` | Keeps local updates until the server acknowledges them and sends each exactly once. |
| The "@" list | `mentions.ts`, `MentionList.tsx` | What "@" offers and the node each choice puts in the text; the list under the caret ([below](#the--list)). |
| Screen and gate | `DocumentEditor.tsx`, `EditablePage.tsx`, `editing.ts`, `gate.ts` | Chooses the editor or the [read view](../read/README.md) for a pane and shows the session's state ([the screen](#the-screen)). |

Shared code enters only through `src/reuse/` (`reuse/document` for the model).

## What the editor shows

The adapter turns every editable text block into one display block and every other block into one atom display block
(U+FFFC), in document order. What a [closed toggle](#toggles) holds is not in the display until it opens. Nothing else is
hidden.

| Content | Display | Editing |
| --- | --- | --- |
| Paragraphs and headings 1–3, at the root, in list items, in quotes, in callouts and in toggles | Text block with alignment and text colour | Full text editing and marks |
| Bulleted, numbered and to-do list items | Their paragraphs, indented by depth, with the marker or checkbox the read view draws (`listMarker` for `start` and `a`, `A`, `i`, `I`). Later paragraphs of an item are indented continuations without a marker. | Text, Enter, Backspace, indent, outdent, check; another kind for the whole list |
| Quotes | Their paragraphs with one bar per quote level | Text, Enter, Enter on an empty line ends the quote, Backspace lifts the line out; Quote in the block type menu puts a line in and takes it out |
| Callouts, also in a list item, in a quote and in each other | Their blocks in the box the read view draws: the emoji on the first line, the background of the callout's colour | As the blocks in it. **Highlighted block** in the Block type menu, the web's name for a callout, puts a line in one and takes it out again; Backspace lifts the first line out, and Enter on an empty line ends the callout. The emoji and the colour stay as they are stored: only the web changes them. |
| Code blocks, also in a list item, in a quote and in a callout | One text block of plain text in the read view's box: the language above the text, monospaced type, each line of the code a line of the block | [Typing, Enter, Tab and paste as plain text](#code). **Code block** in the Block type menu makes a line of text code, and the other types make a line of code. The language and the wrapping stay as they are stored: only the web changes them. |
| Toggles, also in a list item, in a quote, in a callout and in each other | The title, a line of text or a heading, with the read view's arrow beside it, and below it, one step in, the blocks it holds while it is open | [Typing and marks in the title, and everything else in what it holds](#toggles). **Toggle** in the Block type menu makes one of a line and takes it away again. The heading level and the colour stay as they are stored: only the web changes them. |
| Dividers | Atom drawn as a rule | Delete as a unit, insert at the root, in the place of an empty line |
| Hard breaks | U+2028 inside the block | Shift-Return inserts one |
| Mentions, dates, page links, link chips, inline maths | Inline atom with its label (name, date in the account's date order, page title, an item's key, title and status, chip title, LaTeX source) | People, groups, pages, database rows and dates inserted from [the "@" list](#the--list); a link shown as a chip and back; deleted as a unit; not editable inside |
| Text with an unknown mark or attribute, opaque inline content | Visible text or a labelled inline atom, marked protected | Edits that touch it are refused |
| Every other block: tables, images, columns, tabs, synced blocks, embedded databases, files, media, maths, diagrams, file quotes, link cards, contents, plugin and unknown blocks, and known blocks the model protects | A card: icon, the read view's name for the block and up to three lines of its text | Not editable. **View** opens the block drawn by the read view's `DocumentBlock` in a sheet. Enter on a root card inserts a paragraph after it. |

Cards are plain views laid over the text: UIKit never put `NSTextAttachmentViewProvider` views on screen here. Each holds
its place with one character, so a selection across several blocks can include them; the model refuses edits that would
take one away or write it anew. Card previews come from the read model
(`readBlocks` over the editing document), located by the block's ref, and refresh at most once a second after remote
changes. A contents card reads the headings of the whole page instead: it shows the first three, and **View** lists all
of them. It also refreshes after the person's own edits, at most once a second. A list item the model protects is read
inside a list of its own kind, so its card is named like the list. Opaque inline content is labelled as the read view
labels it: its text, else its plugin's name, else its wire name. Images inside cards, and richer native drawing of
individual families, are later work.

**Labels that change without an edit.** A relative date ("Today", "Tomorrow") depends on the day and a page link's
title on the catalog. The describer reports a label version made of the local day and the catalog's version; the
adapter checks it on every update and re-describes the inline content of every block when it changes, so the next
patch carries the new labels. `controller.refreshLabels()` sends that patch at once when nothing else changed; the
prototype screen calls it when the app returns to the foreground, and new labels of the account's editing (`setLabels`:
the language, the catalog, the titles of rows) call it for every open page. Golden files record dates by their ISO value, never by a label that depends on the day the test runs.

## Input protocol

These additions to [the bridge](../input/README.md) keep its revision, ordering and refusal rules.

**Batches.** Swift sends queued requests together in one `edits` event, `{ revision, edits: [{ sequence, edit }] }`,
as soon as the previous batch is acknowledged. A batch holds text insertions, replacements and deletions inside one
block, grapheme deletions that stay inside a block and soft breaks, followed by at most one other edit (split, join,
mark, block command, paste, undo, or an edit over several blocks). Swift computes each member's target against a scratch copy of the block text with
the earlier members applied. The scratch copy is never drawn; it is the seam for optimistic display that the bridge
names. JavaScript applies the members in order in one turn, coalescing consecutive insertions that continue at the
previous landing point, and consecutive backward deletions, into one model edit. It replies with one `acks` delivery
holding one acknowledgment per member; a coalesced group's patch and landing selection travel on its last
acknowledgment. When a member is refused, the rest of the batch is refused as `stale`, and Swift queues those requests
again against the displayed state. A request whose captured range depended on a refused member is refused as a
conflict.

**Runs.** A run may be an atom: `{ text: "\uFFFC", atom: { kind: "known" | "opaque", label } }`. U+FFFC is valid only
in atom runs. Opaque atoms are covered by a protected span.

**Block styles.** `BlockStyle` adds `quote` (the number of enclosing quotes), `callouts` (the enclosing callouts, the
outermost first, each with its ref, emoji, background, the depth and quote level it stands at, and whether the block is
its first or last), `toggles` (the toggles it is held in, the outermost first, each with the quotes and callouts around it;
a title counts its own), `toggle` on a title (`open` or `closed`; while it is closed, `preview` has the text it holds, for
a copy), `marker` (the list marker text, computed in JavaScript), `continuation` (a later paragraph or heading
of a list item), `align`, `color`, and for cards `icon` and `preview`. Checked to-dos are struck through and dimmed, as in
the read view.

**Edits.** `deleteBlock { block }` deletes a divider. `moveBlock { range, direction }` moves the blocks of the selection
past the one above or below them ([Moving blocks](#moving-blocks)). `setBlockType { at, blockType }` takes `paragraph`, `heading1`
to `heading3`, `bullet`, `ordered` or `task`. `insertBlock { at, blockType }` takes `divider` or `quote`; with `quote`
the line at `at` goes into a quote, or comes out of the one it is in.
`setLink { range, href }` adds, replaces or (with `null`) removes a link. `paste { range, text, fragment?, html? }` keeps
line breaks, and the structure of what a Nibloft editor copied ([Paste](#paste)).
`insertInline { range, expected, inline }` puts what was chosen in [the "@" list](#the--list) in place of the word it was
chosen for, and `showLinkAs { at, style }` shows the link at a point as a chip or the chip there as a link.

**Refusals** add `too-large`, `read-only` and `closed` (a closed toggle is in the way, which `name` tells).

**Copy.** The view puts the text on the pasteboard and sends `copy { id, revision, range }`; the answer is a `copied`
delivery with the same `id` and the content's `fragment` and `html`, or `stale` when the display it was asked about is no
longer the page.

**Events and props.** `open { block }` asks for a card's sheet and `openLink { href }` follows a link (pages open in
the app, other links in the system). `disclose { block, open }` opens or closes the toggle with that title, and
`find { active, block? }` tells that the find bar came or went, with the block the caret is in; the blocks that come or
go for either arrive as a `remote` delivery. A `state` delivery carries `canUndo` and `canRedo`. The view takes `readOnly`
(selection and copy still work), `labels` (localized strings; Swift holds no user-visible text of its own), an
initial scroll offset, and reports its scroll offset. The page's cover and title stay above it ("Header" under [The
screen](#the-screen)), and it alone scrolls the text, so TextKit 2 lays out only what is visible.

**Other Swift changes.** Backspace, forward delete or a selection next to or over a divider sends `deleteBlock`.
`paste(_:)` sends `paste` with the pasteboard's plain text and the forms of a Nibloft editor's copy; a text drop is a
paste of plain text, text dragging is off, and Writing Tools are off. Copy writes plain text with atom labels and card
previews in place of U+FFFC, and [the content's structure](#what-a-nibloft-editor-copied) beside it. A forwarding undo
manager makes the system undo gestures and the shortcut bar send `undo` and `redo`. Find works; Replace goes through
the ordinary replacement path. The timing samples stay in prototype builds only.

## Adapter

**Flattening.** The adapter walks the projection: a text block becomes a display block whose ref is the model's leaf
ref, with its list, quote and callout context as style; a divider or any opaque block becomes an atom block with its
own ref. It keeps each leaf's parent list item, so task, indent and outdent commands target the item. Display offsets
are model offsets: UTF-16 text, one unit per hard break or inline atom. Flattened blocks are cached by projected block
object and their place (quote level, callouts, toggles, list depth, item, marker, colour); the model reuses frozen block objects
for unchanged content, so after a transaction the adapter re-flattens only the blocks whose object or place changed,
which includes the other leaves of an edited item and ordered items whose index moved.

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
| `replace`, `delete` over several blocks | `replaceAcrossBlocks`, and `deleteBlock` for each divider at an end of the range ([below](#a-range-over-several-blocks)) |
| `paste` | `replaceText` (or `replaceAcrossBlocks`) for the first line, then `splitBlock` and `replaceText` for each further line, as one undo step |
| `paste` of what a Nibloft editor copied | `insertFragment`, and `deleteBlock` for each divider at an end of the range; where the model refuses it, and in code, the plain text as above |
| `split` in code | `splitBlock`, which adds a line to the block, or at its end after two empty lines leaves it ([below](#code)) |
| `indentCode`, `outdentCode`, `exitCode` | The intents of the same names; refused as `unsupported` anywhere but in code |
| `split` | `splitBlock` on the leaf, which takes an empty item out of its list and an empty line out of its quote or callout as on the web, and never divides the title of [a toggle](#toggles); on a root card or divider, `insertBlock` of a paragraph after it |
| `joinBackward` | `backspaceAtBlockStart` on the leaf (joins, lifts out of a list, quote or callout, takes a toggle away from its title) |
| `joinForward` | `joinBlocks` with the next leaf |
| `indent`, `outdent` | `indentListItem`, `outdentListItem` on the leaf's item |
| `toggleTask` | `setBlockAttribute(item, "checked", !checked)`. For a repeating to-do it also writes the day it unchecks by itself (`repeatAt`), or takes it away, worked out as on the web by this iPad's day (`repeating.ts`) |
| `toggleCallout` | `liftFromCallout` on a leaf that stands in a callout, else `wrapInCallout`. A line of a list or a quote inside a callout goes into one of its own there; the first line of a list item is refused as `unsupported`, as the web's command does nothing there. |
| `toggleDetails` | `unwrapToggle` on a title, else `wrapInToggle`. A line with a mention, a chip or anything else a title cannot hold is refused as `unsupported` |
| `toggleMark`, `setLink`, in one block or [over several](#marks-over-several-blocks) | `toggleMark`; `setMark`, which replaces every link in the range with the new one, or takes them off, in one undo step |
| `formatBlocks`, a block type, a quote, a callout or a depth [over several blocks](#block-types-quotes-callouts-and-depth-over-several-blocks) | `formatBlocks` |
| `setBlockType` paragraph or heading | `setBlockType`; paragraph on a top-level list item's first paragraph is `outdentListItem`; on a nested item it is refused as `unsupported` (outdent moves it to the outer list instead) |
| `setBlockType` list | `convertToList` on a paragraph or heading outside lists; inside a list item, the item's own kind is no change, and another kind is `convertToList` on the list: the whole list the item is in changes, as on the web. Refused as `protected` with a card in the list, and as `too-large` for a list beyond the limit of one edit |
| `insertBlock` | For a quote on a line of text, `wrapInQuote`, or `liftFromQuote` on a line that is in a quote; the caret stays where it was in the line. A quote whose rest would be copied beyond the limit of one edit is refused as `too-large`, and a list item's first line as `unsupported`: the web's command does nothing there. For a divider, and for a quote beside a card or a divider, `insertBlock` before the next root block, and `deleteBlock` on the caret's line when that is an empty line of the page; a page body never ends with the new block (the controller adds the trailing paragraph the web would add). The caret goes into the new quote, or below the divider as on the web: to the start of the paragraph or heading after it, or into an empty paragraph the controller adds when anything else, or nothing, follows |
| `deleteBlock` | `deleteBlock` on a divider; a card is refused as `protected`, any other block as `unsupported` |
| `moveBlock` | `moveBlock` from the first line of the selection to its last ([below](#moving-blocks)) |
| `insertInline` | `insertInline` with a space after the item, as an undo step of its own; refused as `conflict` when other characters than `expected` stand in the range |
| `showLinkAs` a chip | `insertInline` of a link chip over the whole link around the point, named after the link's text, with a space after it unless one follows |
| `showLinkAs` a link | `replaceText` over the chip with its name, then `toggleMark` to take the formatting around it off the name and to add the link, in one undo step |
| `undo`, `redo` | The session's undo manager |

Model refusals map to display refusals: `protected-content` to `protected`; `missing-block` and `invalid-range` to
`invalid-range`; `invalid-text` to `invalid-text`; `invalid-attribute`, `invalid-mark` and `unsupported-structure` to
`unsupported`, or to `range-too-large` when it is about the size (`tooLarge`); `stale-projection` and
`active-transaction` to `stale`. The controller never calls `apply` from a
subscriber; remote changes arrive in their own turn.

**Size.** No accepted edit may produce an update over 96 KiB, which keeps each journal row under the server's 128 KiB
limit with room to spare. Before anything is applied, the controller refuses as `too-large` an edit that inserts more
than 24,000 UTF-16 units, a structural edit whose copied content is larger than that (counting a fixed allowance for
each mark run, atom and block), and a paste or soft-break run over the [paste budget](#plain-text), which bounds its model
time. An edit of several intents also stops and is undone as soon as the updates it has written pass 96 KiB, and an
undo or redo step whose updates pass 96 KiB is withheld and refused as `too-large` too (see [Undo](#undo)). A row that
still exceeds the server's limit blocks the page as `too-large`.

**Selection.** The landing selection is the model's relative selection resolved with `resolveSelection`; a null
selection keeps the displayed one. Retyping, converting to a list, indenting and outdenting recreate the block and the
model puts the caret at its start: the controller keeps the caret at the offset the person had, in the block holding the
same text at the same place in the moved unit. Each undo step stores two relative selections: what was selected before
its first edit, which an undo gives back, and the caret its last edit left, which a redo gives back. A redo never gives
back a range: after an edit over several blocks the range's two ends lie around what is left of them, and the next key
would delete that. A place beside a card or a divider has no relative position: an undo then keeps the displayed
selection, and a redo takes the nearest place of the edit that has one.

**Batches and safety.** A coalesced group holds no hard break, since a hard break is its own model intent. A paste of
several lines, soft breaks and the first text typed into an empty Document run as one attempt of the editing context:
their updates are held back until the last intent succeeds, and a refusal half way puts the document back as it was
before the attempt, so nothing it wrote is shown, journaled or sent ([guarded steps](#guarded-steps)). After each text edit the
controller compares the block text with what the view predicted; if they differ, the rest of the batch is refused as
`stale` rather than applied at offsets the person did not see. An empty Document shows one placeholder block
(`nibloft:empty`); text typed or pasted into it inserts the first paragraph.

**Commands.** The editor offers the web's shortcuts, the edit menu and the shortcut bar:

| Where | Commands |
| --- | --- |
| Hardware keyboard | ⌘B, ⌘I, ⌘U, ⌘⇧S strikethrough, ⌘E code, ⌘⇧H highlight, ⌘K link, ⌘⌥0 text, ⌘⌥1–3 headings, ⌘⇧8 bulleted, ⌘⇧7 numbered, ⌘⇧9 to-do, Tab and ⇧Tab in lists and code, ⌘⇧↑ and ⌘⇧↓ move up and down, ⌘Z, ⌘⇧Z, ⇧Return |
| Edit menu on a selection | Bold, Italic, Link, Underline, Strikethrough, Code; Open Link inside a link. Before the system's own items |
| Shortcut bar (`inputAssistantItem`) | Block type menu (Text, Heading 1–3, Bulleted, Numbered, To-do, Quote, Highlighted block, Toggle, Code block, Divider; Move up, Move down; Mention), indent, outdent, to-do check, undo, redo |
| VoiceOver's actions on the text | Move up, Move down, for the line the insertion point is in |
| Checkbox | Toggles the to-do |
| Arrow of a toggle | Opens and closes it, also on a page nobody may edit here |

The link prompt is a native alert. JavaScript validates the address with the read view's link rules.

## Code

A code block is one block of text, however many lines it has. Its text is plain: no formatting, link, mention or line
break of the web's own ever goes into one, because y-tiptap deletes a whole block, for everyone, when its content does
not fit the schema. The model and the controller each refuse it, and the tests read every code block after every edit.
In the Document a line ends in a newline character; between JavaScript and Swift it is U+2028, as every line break in a
block is.

| Key | In code, as on the web |
| --- | --- |
| Enter | A new line in the block. At the end, after two empty lines, it leaves the block for a new line of text below, in the same callout, quote or list item, and the two empty lines go |
| ⇧Enter | Leaves the block for a new line below from anywhere in it, and takes nothing away |
| Tab, ⇧Tab | Two spaces more or less at the caret, or on each line of the selection: on the first one where the selection starts |
| Backspace at the start | Joins the line above, as in any block. Empty code, and code the page starts with, becomes a line of text |
| Backspace at the start of the line below | The line joins the code as plain text |
| Paste | The pasteboard's plain text with its line breaks and tabs, however many lines it has, also of [content copied with its structure](#what-a-nibloft-editor-copied), as on the web |

The keyboard corrects nothing in code: autocorrection, spelling, capital letters, smart quotes, dashes and spaces,
inline predictions and calculations are off while the caret is in a code block, and "@" offers no list. The edit menu
offers no formatting there.

- **A line with a mention, a date, a page link, a chip or a formula does not become code**, neither from the menu nor by
  joining a code block: it would be lost. The edit is refused as `unsupported`. The web makes it code without them.
- **Code made a line of text** (another type, a join, the rest of a deletion over several blocks) gets the web's line
  breaks for its newlines ([the difference](#known-differences-from-the-web)).
- **Which update writes what.** Enter, Tab and a paste write only the characters they add or take away, so what someone
  else types in the same lines meanwhile stays where they typed it. Another type and a join write the text anew
  ([Edits that move text](#edits-that-move-text)).
- **Quote, Divider and another list kind in the Block type menu** take code as it is. Divider goes below code, and empty
  code stays above it where an empty line of text would give up its place, as on the web.

## Toggles

A toggle is a title and a box with the blocks it holds. Which toggles are open is this reader's own, as on the web: they
are closed when the page opens, nothing about it is written to the page, and it is kept for as long as the page is on
screen (`Pane.openToggles`, by the toggle's ref). An edit, an undo or a move that writes a toggle anew leaves it as it
was: the adapter finds it again by its title.

| Key or command | In a toggle, as on the web |
| --- | --- |
| Enter in the title | Never divides it. An empty line, first in an open toggle and below a closed one. Where an open one holds a single empty line, the caret goes there |
| Backspace at the start of the title | Takes the toggle away: the title is a line of text again, or a heading, and what it held stands below |
| Backspace on an empty first line | The line goes, and the caret to the end of the title. One with text stays |
| Enter on the empty last line | Leaves the toggle for a new line below ([the difference](#known-differences-from-the-web)) |
| Backspace on an empty line below | The line goes, and the caret to the last text that shows |
| **Toggle** in the Block type menu | Makes the line the title of a new, open toggle with an empty line in it; on a title, takes the toggle away |

- **A title holds text and formatting, nothing else.** A line break typed in it is refused, and one that is pasted becomes a
  space. A line with a mention, a date, a page link, a chip or a formula does not go into one, neither by a join nor with
  the menu: the edit is refused as `unsupported`, never made without the item, as the web makes it. "@" offers no list there. The web deletes a
  whole toggle, for everyone, when its content does not fit the schema, so the model and the controller each refuse it.
- **A paste into a title** takes one line with its marks. A copy with more than that, or with a mention, a chip or a formula,
  goes in as its plain text, as if Enter were pressed between the lines. The web cuts the toggle in two there, and what it
  held goes on in a second one without a title.
- **Nobody deletes what they do not see.** A selection that goes over a closed toggle is refused as `closed` for Delete,
  typing, cut and paste, by Swift before anything is sent and by the controller again, and for marks and links by the
  controller. The message names the
  toggle and asks to open it first. A selection that ends in the title does not reach what the toggle holds. A block type, a
  list, a quote or a callout over a closed toggle is refused only where it would change what the toggle holds
  ([over several blocks](#block-types-quotes-callouts-and-depth-over-several-blocks)). A closed toggle
  moves up and down whole, as the block of the page it is, and a line moves past one whole.
- **Copy** takes along what a closed toggle holds, as the web does.
- **A change by someone else inside a closed toggle** is a change all the same: an edit that takes the toggle away and an
  undo follow the same rules as with the text in plain sight.
- **What opens a toggle by itself:** the paste that brings it; a search result, a link to a block and an entry of the
  contents, with every toggle around their target (`DocumentPane.reveal`); undo and redo, when the caret goes into one; and
  Find on the page, for as long as its bar is up. The one with the selection stays open after it. A caret or a selection
  in a toggle that closes goes to the end of its title.
- **VoiceOver** hears a button with the title's text, "expanded" or "collapsed", and a hint for what it does.

## Moving blocks

Move up and Move down put the caret's block past the one above or below it, as the web's ⌘⇧↑ and ⌘⇧↓ do: the list item
the line is in, with all it holds, or else the whole block of the page, so a line in a quote, a callout, a
[toggle](#toggles) or [code](#code) takes the box along. Nothing goes into a list, a quote, a callout or a toggle or comes
out of one. The first one up and the last one down is no
change. The rules are the model's, compared with the web's own keys there
([moveBlock.ts](../../../../../packages/document-model/src/moveBlock.ts)).

- **The caret stays in its line,** at the same offset. Yjs cannot move content, so the model writes one of the two sides
  anew, and the lines in it get other refs. The controller finds them by their place among the lines written anew. Keys
  pressed while the view waits for the answer go to the moved line (`InputQueue`).
- **A selection over several lines moves all of them together** and stays. A line it only touches at its edge stays
  behind: the next one's start, where ⇧↓ ends, or the end of the line before. The items of one list move in it; from a
  list to a line outside it, the whole list goes. The web does this for its block selection; with a text selection over
  several blocks its keys move the first one alone.
- **One undo step,** which gives the selection back too. As on the web, moves less than 500 ms apart are one step.
- **Refused, and nothing written:** two cards beside each other (`protected`), because one side has to be written anew
  and the iPad does not know all that is in a card; more than 24,000 units of text on both sides (`too-large`). A card
  moves past text and text past a card.
- **With someone else in the same lines** a move is one more edit that moves text: typing that the iPad reads before its
  move is sent follows the line ([Edits that move text](#edits-that-move-text)). Typing that arrives after the move, and
  a move of the same line by both, are under [What remains](#what-remains).

## A range over several blocks

Backspace, a typed key, a cut and a paste over a selection of several blocks take the whole range away and put the text
in its place. The first block keeps its type, and what is left of the last one moves up into it, as on the web
(`replaceAcrossBlocks` in [the model](../../../../../packages/document-model/README.md)). A range deleted from the very
start of its first block takes that block along: what is left of the last one stays where it is, with its own type. A list
whose every item is taken whole goes altogether.

Where the range starts in code, what is left of the last block joins it as plain text, and pasted lines stay lines of the
code. Text that code cannot hold (formatting, a mention) stays a line below it, as on the web. Where the range starts
in a line of text and ends in code, what is left of the code joins that line, with line breaks for its newlines, and its
box goes, as on the web. Deleted from the very start of that line, the rest of the code stays in its box.

A callout is treated like a quote. One that lies whole in the range goes with it. One that the range starts or ends in
keeps its box, emoji and colour, and loses the lines in the range. An open toggle is treated the same: one that the range
starts or ends in keeps its title and its box.

- **One undo step.** Each such edit is an undo step of its own, never joined with typing just before or after it. Only
  typing over a selection takes the keys after the first along, as long as they follow within the [capture
  window](#undo) and the undo so far writes less than half of what the server takes: one undo gives the selected lines
  back in place of the word typed over them.
- **All or nothing.** It runs as one [attempt](#guarded-steps), a paste of 200 lines too. If any part is refused, the
  Document is as it was.
- **Refused, and why.** A card in the range (a table, an embed, a callout, a toggle or a code block with an attribute this version
  does not know, anything the iPad cannot edit) refuses the edit as `protected`, and the message names the card; dividers go with the range. So does protected text in
  a line. A closed toggle refuses it as `closed` ([Toggles](#toggles)). An edit whose undo would write more than 96 KiB is refused as `range-too-large`: what undo cannot bring back
  is not deleted. A card or a divider the selection only touches at its edge stays and is in nobody's way.
- **Someone else's edit in the range** that arrives before this one is applied refuses it as `changed`
  ([the rule](../input/README.md#a-range-over-several-blocks)): words the person never saw are not deleted.
- **Size.** Before anything is written, the rest of the last block and the new lines are held to the copy limit, and the
  lines to the [paste budget](#plain-text).

### Marks over several blocks

Bold, italic, underline, strikethrough, code, colour, highlight and links go over a selection of several blocks as well
(`marks.ts` in the model, compared with the web's commands in the web's `documentModelMarks.test.ts`).

- **On or off is the web's rule:** the mark comes off only if all the selected text that can have it has it. Otherwise all
  of it gets it.
- **What cannot have a mark is passed over**, as on the web: dividers, code blocks, images, formulas and empty lines. A card
  with text the web would mark (a table, columns) refuses the edit as `protected`, and so does text with something this
  version does not know. The message names the card.
- **One undo step, all or nothing,** within the limits of one update, and the selection stays where it is. Someone else's
  edit in the range that arrives first refuses it as `changed`, as it does a deletion.
- **A link** goes on every selected line with one address. Lines that have that very link keep it as it is stored.
  Where the selection starts or ends with a space or an empty line, the web's link dialog replaces all the lines by
  a single one; the iPad keeps them.
- **"Edited by"** changes on the lines whose marks change. The web also marks the ones it went over without a change.

### Block types, quotes, callouts and depth over several blocks

The Block type menu, its shortcuts, Tab and ⇧Tab apply to every line of a selection over several blocks, also to those it
only touches with an end (`formatBlocks.ts` in the model). The page ends up as the web's own commands leave it: its
`documentModelFormatBlocks.test.ts` compares every range of ten pages, and random ones. In short:

- **Text and headings** change each line where it stands. The first line of a list item has to be text, so a heading
  leaves it alone, or takes the lines out of their lists if no line can change where it stands.
- **A list** makes an item of each line, in one list with those of its kind right above and below. Lines that are a list
  of another kind change the whole list. The kind they are already takes them out.
- **Quote and Highlighted block** wrap the lines in one, and take them out of the one they stand in. Items of a list go in
  only with their whole list, when the selection reaches a line outside it.
- **Tab and ⇧Tab** move the items with all that is under them.

What to know beside that:

- **One undo step, all or nothing.** The selection stays over the same text. Someone else's edit in the range that arrives
  first refuses it as `changed`, as it does a deletion.
- **Refused as `unsupported`** where the web's command does nothing: Tab with the first item of a list or with a line
  outside one, a quote or a callout around items of one list alone. Code block and Divider are for one line; so is a to-do's check.
- **Refused as `protected`, by name:** a card, or a line with something this version does not know, that the edit would
  write anew. Text and headings write nothing but the lines they change, so they pass over a card without text lines.
  Dividers go along.
- **Toggles.** A title never changes its type. A quote, a callout and a list take a toggle along whole, a list in the item
  of the line above it. Text and headings also change the lines an open toggle holds, and so does a list whose first line
  cannot start an item, such as a heading: the web then makes plain lines of all that is selected. Where that would change
  what a closed toggle holds, the edit is refused as `closed`, with its title.
- **Refused as `range-too-large`:** more than one update can hold, which is some 300 to 800 lines, depending on the format.
- **Code** keeps every line it has. Text and headings leave it alone beside other lines, as on the web, and make text of it
  if only code is selected. In a quote, a callout or an item it stays code. Only code that would have to be the first line
  of an item becomes text, with a line break for each newline ("Code" under [Known
  differences](#known-differences-from-the-web)).
- **Different from the web.** Text on lines that are text already takes those of a list out of it, as for one line here;
  the web does nothing. Highlighted block chosen again takes the lines out; the web puts another one inside. To-dos made of
  bullets join the lists of their kind around them, where the web can join others, as it loses the selection.
  "Edited by" changes on the lines that change; the web also marks the others of a list that changes its kind.
- **For one line** two things are otherwise, as before: the kind a list already is changes nothing, and a heading on an
  item's first line is refused.

## Paste

### What a Nibloft editor copied

What was copied on the iPad or in the web app keeps its structure when it is pasted on either: the kinds of blocks, lists
and their depth, quotes, callouts, dividers, code with its language, alignment and colours, and in the lines the marks,
links, chips, mentions, dates, page links, equations and line breaks. The model's README, "[Copied
content](../../../../../packages/document-model/README.md#copied-content)", says what a copy holds, what is dropped from a
pasted one and how it is written. Here is what the app adds:

- **Three forms are on the pasteboard** after a copy or a cut: the plain text; the model's own form as
  `com.nibloft.document-fragment`; and the HTML of the web's editor, which Chrome and Safari hand to the web app (Safari
  takes it from a web archive that holds the same). The view puts the text there at once, and a cut deletes only then.
  The other two come from the model a moment later (`copy` and `copied`), and only if nothing else was copied meanwhile.
  A paste within that moment, or a cut while an earlier key is still on its way, has the plain text alone.
- **A paste reads** the own form first, then HTML that a Nibloft editor marked as its own (`data-pm-slice`; Safari keeps
  the mark). Any app can write either, so neither is trusted. An address has to pass the check of a typed link
  (`typedAddress`), a repeat rule that of a to-do, and a page link has to name a page of this server; otherwise it is a
  link to that address, and without an address only its title. What cannot be read, cannot go where it is pasted, or
  fails on the way is pasted as its plain text, never by half. Nothing is written before the whole edit is planned, so the
  undo steps before such a paste stay. (Only an edit that fails while it writes takes them with it, as any
  [guarded step](#guarded-steps) that is given up.)
- **A mention that is pasted tells nobody**, and a pasted date has no reminder, as on the web.
- **A page link is copied with the page's title** as this iPad knows it, for other apps and servers. Pasted here, it is the
  page alone: a Document holds no title of a page it links to.
- **A card is never copied.** Its name and first line stand for it, in every form.
- **A toggle that was copied is pasted as a toggle**, with its heading level, its colour and what it holds, and
  [open](#toggles), so that a person sees what they pasted. One that is not whole, with two titles or with its lines before
  its title, is pasted as the lines in it: the web deletes such a toggle for everyone.
- **Where it goes** is as in the web app, with one difference: lines from inside a quote, a callout or a list go on in
  the one they are pasted into, where the web would put a quote in the quote. So what is cut and pasted back in the same
  place is the same page again. The exceptions are the web's: the first pasted line takes the type, the level or the
  tick of the line it is pasted into, the last item of a list that was cut as a whole joins the line below, and a cut that
  ends in the title of a toggle leaves that one with an empty title. Lines cut from a title on go back into it as
  [text](#toggles).
- **The limits:** 24,000 units of copy weight for a paste, eight times that for a copy, 1 MiB for either form and for the
  text beside them, 20,000 elements and pieces of text in the HTML, and the update and undo limits of [a guarded
  step](#guarded-steps), which the model checks before it writes. It is one undo step.
- **Paste and Match Style**, and a text drop, take the plain text.

Rich text from other apps is pasted as its plain text.

### Plain text

Each line after the first becomes a new block, exactly as if Enter had been
pressed, so lines pasted into a list item become items. A blank line pasted into a quote stays in it, where Enter on an
empty line would end the quote. Over whole lines, blank lines at the start of a paste come last: the first line with
text takes the place of the selected ones, with their type, and Enter at its start makes the blank lines above it.
Otherwise a list whose lines are all selected would be gone before that line is there, and it would join the block
below.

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

## The "@" list

Typing "@" at the start of a line, after a space or after an inline item opens a list by the caret, as on the web. The
block menu's Mention types the "@" for the person. The list offers people, groups, pages, database rows and dates in the web's
order and numbers (`mentionChoices` follows `mentionItems` of the web's `commands.tsx`), and a choice puts in the web's node with
the web's attributes and a new random `id`: the server tells a person once per `id`
(`apps/server/src/mentions.ts`), however often the iPad sends the edit and wherever its line is copied.

- **Swift follows the word**, from the "@" to the caret (`InputMentions.swift`), and sends `mention { id, query, x, top,
  height, bottom }` when the word or its place changes, and an event without a mention when no such word stands before the
  caret any more. Each "@" has its own `id`. JavaScript draws the list over the text view and tells the view when it is
  open (`setListOpen`): then the up and down arrows, Return, Tab and Escape come as `listKey` events and do nothing in the text.
  Return and Tab of the on-screen keyboard reach the view as typed text and count the same (`choosesFromList`).
- **A choice travels through Swift** (`insertInline(id, node)`), because only the view knows what was typed since. It waits
  there until everything typed before it is on display and goes out as an edit like any other, so it is rebased with the
  keystrokes around it.
- **Someone else changed the word meanwhile.** The view ends the word when another device's change touches it or puts text
  between it and the caret. The controller compares the characters in the range with `expected` when the edit arrives, and
  refuses it as `conflict`: nothing is replaced, and the screen says that the text changed. What someone types in the word
  without either side having seen the other stays, right before the item.
- **The list closes** with Escape, a tap on an entry, a space right after the "@", or a space after a word nothing matches.
  It stays closed for that "@"; words with spaces ("ann ex") go on matching.
- **VoiceOver** hears how many entries there are and the first one, then each entry the arrow keys reach. The entries are
  buttons named "Ann Example, Person".
- **Where the entries come from.** Pages from the catalog, dates from the shared `parseNaturalDate`, people and groups from
  the route the task assignee picker reads (`engine.taskAssignees`), asked with each "@" and kept in the replica for the
  page. So offline, people and groups are offered on a page where the list or that picker was opened online before. Those
  of another page are not offered instead: they may not see this one. Database rows, by title and by key, from the copies
  of databases on this iPad (`items.ts`), with or without a connection; the titles are read once for each "@".

**Keys.** With the caret in a key (WEB-12), right after it, or behind the one character that ended it, Swift sends `mention`
with `key: true` and the key as its `query` (`keyAtCaret`, the web's rule for what a key is). The list then offers the item
with that key, if this iPad has it, and says nothing if not. The arrow keys and Return stay the text's: the list is chosen
from by touch or VoiceOver. A choice puts a page link in place of the key, without a space after it, as an undo step of its
own. Undo gives the key back, and so does Backspace while the caret is still where the choice left it and nothing else was
written in the paragraph, by anyone (`unlinkKey`). The key is not offered again until the caret comes back to it. The web makes the link by itself once the key is finished; here a tap does.

**Links to pages and items.** The text holds the page's ID alone. `LinkedPageStore` (`../linkedPages.ts`) says what a link
shows: the catalog for a page, this iPad's copy of the database for an item, with unsent changes, and for an item that is
not here the server (`GET /api/pages/:id/links?ids=`), whose answer is for this reader and stays in memory. An item has its
key, title and status. Without an answer the link says "Not on this iPad"; one that is gone and one the person can't read
are both "Page not found". Open Link in the menu opens it, and a tap does where the text is only read.

**Undo.** A choice is one undo step: it leaves the word as it was typed. A mention undone before it was sent never reaches
the server's list of people to tell: rows that were not sent yet are merged before they leave.

**When people are told.** Within a minute of the edit's arrival: the server's worker looks for mentions in Document updates once
a minute, or sooner when another command of an iPad wakes it. A mention made on the web is told of when the page is stored.

**In a record**, an item is typed text of one unit, U+FFFC, like the hard break's U+2028. Where typed text becomes text for a
person (recovery text, the search index, the unsent edits' Copy), the item is left out. The name of a chip that became a link
can be someone else's words, so it does not count as typed, and that row's record is not complete.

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
- **Text back in its place, all of it and once.** An undo or redo writes what it brings back as copies, and Yjs 13.6.33
  finds the copy of an item by its first character alone. Two things go wrong once a line that was brought back is edited
  again, and the context cures both before the step runs:
  - *A copy that merged with the text behind it.* Yjs deletes the whole, so undoing a paste of two lines after Return and
    Backspace took the line away as well. The context tells Yjs exactly which characters the step wrote (`latest`).
  - *A copy that was typed in, or holds more than one item.* Yjs puts the text beside it in the wrong place: "X-Ythree"
    came back as "X-threeY". It also splits such an item while it restores, and then forgets the end. The context splits
    the items and their copies alike first (`splitAtCopies`).

  After each step it still checks: when something the step deleted is not back, or something is gone that the step had not
  written, the step is refused as for divergence. One rare case of text in the wrong order remains, listed under
  [Not yet supported](#not-yet-supported). `undo.order.test.ts` has the cases, and `undo.alone.random.test.ts` walks at
  random through one person's edits and compares the page after every undo and redo with the one it should give.
- **Changes by someone else.** They can take steps from the history; [below](#changes-by-someone-else).

**How far the protection check reaches.** The context looks at each Yjs type the step changes: a run of text (the
text of a text block between two inline elements), the children of a block, a block's attributes, or those of an inline
item such as a mention, which every copy of it writes again. It refuses the step when:

- an opaque block holds the changed type, at any depth: a block of an unknown type or with an unknown attribute, so a
  list a newer client gave an unknown attribute refuses steps in all of its items;
- a changed inline item is opaque (a remote change that makes it so has taken the step from the history already);
- a changed run of text holds protected text or an opaque inline anywhere, even away from the change. This is the
  model's own unit: it refuses typing anywhere in a run of text holding a mark it does not know;
- the step would delete a block or inline element that holds protected text or an opaque block or inline inside it.

Nothing else counts. Protected content in a sibling item, in another run of text of the same block (after a hard break
or an inline element), or anywhere else in the Document does not stop the step. So one protected item in a list does
not disable undo for edits in its sibling items, and a step that adds or removes a sibling item is allowed as long as
that item holds nothing protected. The undo tests cover each of these cases.

### Changes by someone else

Undoing an Enter deletes the paragraph it made, with whatever someone typed in it meanwhile. So a step goes from the
history as soon as someone else changes a block it reached: one it inserted, deleted or changed, or a copy of one that an
undo brought back. Steps in other blocks stay.

A step that is typing alone stays while the change is typing too. Such a step wrote or deleted only characters and their
marks: typing, deleting, replacing, cutting in one paragraph, bold, a link. Yjs keeps the characters by their IDs, so
undoing it takes away the person's own characters, wherever they stand by now, and brings back what the person deleted;
nobody else's go. That is also so for typing still on its way: the first characters of an empty paragraph come with a new
`Y.XmlText`, and undoing them leaves that text in place, empty, for what someone else typed in it. What someone else
deleted of the person's typing stays deleted, and a step of which nothing is left is passed over.

| The step on the iPad | Someone else types in its block | Someone else does more there |
| --- | --- | --- |
| Typing, deleting, bold and other marks, links, in one paragraph; in [code](#code) also Enter, Tab and pasted lines | Stays | Goes |
| Enter, also the one that leaves code, Backspace and Delete that join, a block type, a callout, indent, a move up or down, a pasted line break, an edit over several blocks | Goes | Goes |
| A mention, a date, a page link, a chip, or typing over one; anything not named here | Goes | Goes |

"More" is an Enter that moved characters of the paragraph, a join, another type, a line break or a mention in it, an
attribute other than the stamps of who edited it last, or its deletion; the first characters of a paragraph that was empty,
which come with a text of their own; a mark this device does not know; and a repair of the iPad's own typing after a move.

A step that goes takes the older ones with it, since they can only be undone after it. The newer ones stay. On the
redo stack it takes the ones that could only be redone after it. The view hears of it only when nothing is left to undo or
redo. A step of a kind that is in doubt goes: a refused undo is an annoyance, an undo that deletes someone else's words a
loss.

The browser finds what was typed by comparing the text before and after, so a letter typed in front of an equal one of
the iPad's can count as the iPad's, and the other as the browser's. Undo then takes the wrong one of the two, as it does
between two browsers.

`undo.others.test.ts` has each kind of step and of change, and `undo.others.random.test.ts` a random walk of both sides
in which every character says who wrote it.

### The undo manager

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
read-only and the session fetches a full snapshot before allowing edits. Rows the server took that build on text no
copy holds are left out as far as they wait for it, and the page takes edits once a read of the server's state shows
that what is left is whole (Set-aside rows, under [The session as built](#the-session-as-built)). A body larger than the
4 MiB reply limit opens read-only. While a session is open it holds the page's download, so the body cannot be evicted
under it.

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
- **Live reads.** While a page is on screen, its [live room](../live/README.md) tells the session that someone else
  changed it. The session then asks for the same snapshot difference as above, soon instead of after the next probe.
  Nothing of a room's frame is applied or stored: all text comes through the one read path, with everything that
  path mends. See "Live reads" under [The session as built](#the-session-as-built) for their pace.
- **Body refresh.** When the queue has a newer body for an open page, it stores it through the session, which applies
  the part its state vector lacks in that same write ([A body stored under an open
  page](#a-body-stored-under-an-open-page)). Remote rows and acknowledged local rows are deleted once the body covers
  them (state vector and delete set). When the last pane closes, the body refresh becomes due at once. The next reader
  view of the page must not show older text than the editor just showed, so while the page has unsent editor rows the
  reader shows the body with those rows on top (see [Body refresh](#the-session-as-built) under As built).

The snapshot route can include browser typing that the server has not saved yet. If the server loses it, local
updates can depend on items it no longer has; the [refusals](#sending-and-refusals) recover from that. The session
also notices the loss itself and sends the lost part again (see Server loss under
[The session as built](#the-session-as-built)).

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
[Drafts made on the iPad](#drafts-made-on-the-ipad)). Migration 605 adds `document_edits.server`
(`INTEGER NOT NULL DEFAULT 0`, 0 or 1): the row carries server state, not typing (what the server lost, or the
sender's repair), so that reconciliation drops it across a restore generation (see Restore reconciliation under
[As built](#as-built)). The mark is set when the row is written and lives as long as the row; a replica whose
migration list ends before 605 marks nothing. Migration 608 adds `document_updates.written`: the row's record, which says
what its bytes wrote ([Records of edits](#records-of-edits)), `NULL` for every row that no editor wrote and every row
from before it. It also adds `sync_detached_updates.ended` (0 or 1), for recovery text left when access ended, which
nothing sets yet.

The migration takes the next free ID in the Document range (600–699) and is appended at the end of
`replicaMigrations` when its pull request is rebased for merge. IDs are allocated per owner, so parallel work in other
ranges never collides; only the append position changes, and the release-order transcript in the
[downloads README](../../downloads/README.md) follows it.

- **Queueing.** After each acknowledged batch the session writes its rows: the batch's merged update, a lowercase
  UUIDv7 made at that moment, its typed text and its record, in as many rows of at most 128 KiB as it needs (see
  Recording under [The session as built](#the-session-as-built)). The write is issued in the same JavaScript turn as the
  acknowledgment, so rows commit in edit order. While a write is in flight, later batches join the next write. Display
  does not wait for the commit, so a kill in the interval of one replica commit between display and commit loses that
  batch; every committed edit survives. Moving to the background waits for pending writes.
- **Merging.** A row is marked dispatched in a committed write before its first request. Before dispatch, the sender may
  merge the undispatched rows that follow the last dispatched row into one row with a new UUIDv7, kept at the first
  row's sequence, up to 128 KiB. The server has never seen undispatched rows. Dispatched rows keep their ID and bytes
  until acknowledged. Rows without a `document_edits` row (drafts) and rows that carry server state are never merged,
  and neither are rows of two editing builds: each build (each time the pane opens, each relaunch) is a Yjs client of
  its own, and a row of one build can be placed without another's (Missing dependencies, below), so merged with them it
  would share their fate. A row of deletions only has no items and so no client: between two rows of one client it is
  that build's, since builds follow one another in sequence order. Elsewhere it could be either neighbour's, or a
  build's that journaled only deletions, so it merges with nothing, not even with another such row (`buildKeys` in
  `journal.ts`). A row whose bytes cannot be read names no client and merges with nothing. Neither does the last row a
  strict round planned for (the naming row, when there is one) or the last row of a fallback ([Strict
  updates](#strict-updates)): the sender holds its ID (`through`, `plainThrough`), and a new ID would leave that
  pointing at nothing. A naming row after the round's repair row would otherwise merge with it and with typing after
  it, both of the editing build.

  A build's rows merge whatever each of them builds on, so typing the server could place shares the fate of later typing
  it cannot ([Not yet supported](#not-yet-supported), typing merged with typing nothing can place). Rows of one build
  belong together: a deletion and the text it goes with (undo, cut and paste, a move) are separate rows until they
  merge, and a server that takes one and not the other loses the text or shows it twice. Where they do not merge, that
  can still happen (Not yet supported, a deletion and the text it goes with).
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
| `423 locked` | Block as `locked`, make the editor read-only, retry the same IDs once the catalog shows the page unlocked. A row the catalog does not list: after 10 minutes, when it is opened, or on Retry ([As built](#as-built), Blocks). |
| `409 unsupported_page_type` | The body is no longer a Document: access ends for the editor, and the page stays read-only until the catalog changes. |
| `409 mobile_generation_changed` | Stop and follow [restore generation](#restore-generation). |
| `400 invalid_input` | Block as `rejected`. Offer Copy and Discard. To a strict request, see [Strict updates](#strict-updates) instead. |
| `400 invalid_document_update` | Send the batch's rows one at a time to find the first refused row, then block as `rejected` from that row on. Offer Copy and Discard. A strict request first goes once more without `strict` ([Strict updates](#strict-updates)). |
| `409 document_update_hides_content` | Only to a strict request: a round that reads, repairs and names, then the same rows again; or the rows without `strict`. See [Strict updates](#strict-updates). |
| `409 document_dependencies_missing` | Fetch a full snapshot in every round. If the iPad's stored copy (with the editor open, also the bodies the editing build replaced) holds server state the server now lacks, journal the difference as a new row ahead of the person's rows. Server-state rows never dispatched that the snapshot and that row hold are deleted in the same write, and the others move ahead of the person's rows too (the order: Missing dependencies under [As built](#as-built)). Every round waits before the rows go again; a wait, a timeout or a `5xx` between the refusals leaves their count, and signing in again starts it over. At the third refusal in a row, each row is tried in order on the snapshot, that row and the rows placed before it: a typed row that cannot be placed becomes recovery text, a server-state row that cannot be placed is deleted, and the others are sent with their IDs. When every row places, block as `dependencies`. A page created on this iPad blocks at the third refusal. |
| `409 document_update_id_reused` | Give that row a new UUIDv7 in a committed write and send again. A second refusal blocks as `rejected`. |
| `409 document_update_expired` | Fetch a snapshot. If the server already contains the row's items and deletions, acknowledge it; otherwise give it a new UUIDv7 and send again. |
| `409 document_clock_skew` | Keep the rows and show that the iPad's clock is wrong. When the clock changes, give the refused rows new UUIDv7s and send again. |
| `413 payload_too_large` | Halve the number of rows per request, down to one. One row that is still too large blocks as `too-large`. |
| `413 document_too_large` | Block as `too-large`, make the editor read-only, offer Copy and Discard. |
| `429 too_many_requests` | Wait for `Retry-After`; same IDs and bytes. |
| `503 catalog_checkpoint_unavailable` | Retry after five seconds; same IDs and bytes. |

A refused batch changes nothing on the server, and Yjs ignores items it already has, so a row given a new ID after a
refusal cannot duplicate content. Discard deletes the page's unacknowledged rows and rebuilds the editing document
from the body; when the body can still hold what was discarded, it goes too and is downloaded again (Discard is final,
under [As built](#as-built)).

#### Strict updates

A server that advertises `documents.strictUpdates` refuses, with nothing committed, a batch that would hide content
its delete sets do not name: content that existed and that the batch deletes (`deletes_unnamed`), or content the batch
inserts that arrives deleted (`arrives_deleted`), as the server's README describes under "Strict updates". The iPad uses
it so that its typing no longer lands silently in a place someone else removed, and so that it no longer reads before
every send to make that unlikely.

**What goes strict.** Every request of an editor page while the cached discovery advertises `strictUpdates`
(`SendContext.strict`, wired in `sync/native.ts`), at most 14 rows, so that the round's repair row and naming row fit
beside them in the resend, which may carry the server's 16. Never a
page created on this iPad while its draft lasts. A strict request answered `400 invalid_input` comes from a server that
does not know the field: discovery is read again (`refreshDiscovery`), strict sends stop until the sender is attached
again (the next launch or account opening), and the same rows go without the field, after the read a plain request
makes first (the read before a send, below). A strict request answered `400 invalid_document_update` goes once more
without `strict`, after that read too; a plain refusal then follows the table above. The rows of a fallback (below) go
without `strict` until they are acknowledged; the next batch is strict again.

**The round after `409 document_update_hides_content`.** Nothing was committed. The sender (`strictRound` in
`send.ts`):

1. Reads the server's full state once. With the editor open the session stores it as a remote row, applies it and
   journals the tracker's repair (rescues, follows and settles, which name what they account for through
   `markCopied`); with the editor closed `repairStored` does the same in the replica, in one write.
2. Builds the page from the replica in sequence order (`openInOrder` in `moves.ts`) and runs the naming plan
   (`planNames` in `strict.ts`) on every row it now has to send: the refused rows, unchanged, then the repair. The plan
   uses the iPad's own copy of the server's check (`hiddenContent`), on the server's state with those rows applied, and
   decides each unit still unnamed by the table below.
3. Checks the naming row before writing it (`namingGuard`): every range it names must lie inside what the batch's own
   rows inserted, and every unit must be deleted in the server's state as read with the batch applied. A batch row is
   own while the journal marks it an editor row that carries no server state; the mark lasts until the row is
   acknowledged, and no row of the batch is. A unit under this iPad's Yjs client that no own row of the batch inserted
   (an acknowledged row's, a server-state row's) does not pass. Otherwise nothing is written and the rows fall back
   (`guard`).
4. Writes, in one transaction (`amend`, which writes nothing when the refused rows are no longer the head of the
   page's rows or its context changed): the typed characters the plan recovers move out of their rows' typed text into
   the page's recovery text, each character once, and the naming row, an editor row holding deletions only with no
   typed text, is journaled after the others. The recovery list above the editor shows that text at once: the drafts'
   subscription fires on the write.
5. Sends at once, strict: the refused rows with the same IDs and bytes, the repair, then the naming row, in one request.

With the editor open, a round whose read the session did not take writes nothing, neither recovery text nor a naming
row: the editor still shows the typing the round would move, which would then show twice until the next pull. That is
when the session could not store the read, or returned before it because it is not open, or read-only for any reason but
`incomplete` (too large, not writable, or another `readOnlyReason`): such a round takes this branch rather than planning
on the replica. A page that is `incomplete` takes the read all the same, whatever waits (Typing from before, in
Set-aside rows under [The session as built](#the-session-as-built)). The rows go strict again as they were; the server's
next refusal starts another round, and the round counts toward the limit below. When no round reached the editing
document, the third refusal sends the rows plain with no read first (a fallback for `refusals` sets no `plainRead`):
nothing is repaired, named or recovered, and the server hides what a plain send hides. That is what `main` loses in the
same situation, where its read before the send cannot reach the editing document either. On a page the server does not
answer whole the rows wait instead (Edits that wait for a smaller page under [The screen](#the-screen)).

**Fallbacks.** When the plan leaves a unit unaccounted, or the iPad's check says the server would refuse the batch
still, the rows through the naming row go without `strict` (`unaccounted`). The rows fall back too at the third refusal
in a row (`refusals`), so a batch gets at most two rounds and six requests: three strict sends, two reads and the plain
send. Also when a resend would take the strict requests of these rounds past 12 write units (`units`), on a page
without the snapshot route (`read`), and when the rows through the naming row no longer fit one request (`size`). These
limits are stated here only; `send.ts` names them as constants and points here.

| Unit still unnamed after the repair | Decision |
| --- | --- |
| Another person's unit inside a node the batch deletes (`deletes_unnamed`) | Never named by the naming row. Unaccounted: the rows fall back. Only the tracker's rescue may account for it. |
| A unit of another Yjs client, or inserted by a row that carries server state | Unaccounted. |
| Own text an own move copied, whose source the server had deleted before the batch | Named: another device moved the source, so its copy shows the text, or deleted it knowingly. Delete wins, as for a settle. The plan cannot tell a copy the tracker left because its text may be shown nowhere: to fix before the switch ([Not yet supported](#not-yet-supported)). |
| Own text an own move copied from a source the server still has, which the batch deletes | Unaccounted: the text would be nowhere. |
| A copy of a copy | Decided by the first unit in its chain the server had (`MoveTracker.copiedFrom`, at most 32 steps). |
| Own typing, found in its row's typed text, as the page showed it or in the order it was typed (below) | Moved into the recovery text as the page showed it, then named. Each character is found once: a word typed into a live and a dead place in one row leaves once and stays once, and a word split over two rows is found in each. |
| Own typing not found in its row's typed text (an undo's rewrite, or typing out of order beside one or moved by the same row: [Not yet supported](#not-yet-supported)) | Unaccounted. |
| An own node (paragraph, list item, text node, hard break) | Named when everything inside it is named, accounted for, or not hidden. A hard break in a paragraph someone joined away is named and lost (decided; see [Not yet supported](#not-yet-supported)). |
| More than 50,000 units to decide | Unaccounted. |

**Finding typing in typed text.** A hidden unit in an own row is not always typing: an undo or redo writes text again,
and Enter, a join or an indent writes copies, of other people's text too. The tracker names the source of most of it,
not of all: it sees no move inside one row, for one. Only the row's typed text records what the person typed, and only
as characters, so the plan (`planNames`, `withoutTyped`) takes a unit for typing when typed text accounts for it.

Typed text lists the characters in the order they were typed, and the page shows them in the order they stand: " one",
then " two" before it, shows " two one" and is " one two" in typed text. The clocks of a row's units give the first
order, as a row is one Yjs client's. Each row's hidden runs are looked up in three steps, and each step takes what it
finds out of the typed text the next one sees:

1. **Each run as the page showed it**, in one piece, from the end of typed text. This is the one rule there was before,
   and it needs no count. It comes first so that what it finds keeps its letters: typing out of order in one paragraph
   would otherwise take them out of a longer text typed in order in another.
2. **If a run is missing, all of the row's hidden typing at once, in the order of its clocks**, in all of its typed
   text. Units with consecutive clocks, or with only attributes written between them (the editor notes in a paragraph
   who edited it, after the first key there), were typed together: each such stretch must stand in typed text whole,
   after the stretch typed before it. Between two stretches typed text may hold anything (a letter corrected since,
   typing elsewhere). A copy the tracker knows counts as the unit it copied. At once, because runs found one after the
   other can take each other's characters: "b" in one paragraph, then "a" and "cb" before it in another.
3. **Otherwise each run still missing on its own, in the order of its clocks**, as something in the row is not its
   typing. What is not found is unaccounted and the batch falls back, but what is found is recovery text all the same.

Steps 2 and 3 can gather a word out of letters that were typed apart, so they hold only under three conditions:

- **The row shows the character no more often than the person typed it.** Shown is every unit of the row's own text that
  is live after the batch or hidden by it; a copy counts for the row that typed what it copies, and copies of the
  server's text do not count. A character shown more often was written again by something else, and nothing tells which
  one that is. Without this rule, "ba" that an undo wrote again would be found in an "ab" typed into a paragraph that
  stays.
- **Where the text may be someone else's, written again, the row also wrote the character no more often than the person
  typed it**, what the batch deleted since included. Otherwise " noon" typed and deleted again would stand in for
  someone else's "noon", which the person deleted, brought back and typed "about " before. Two rules say where that may
  be:
  - text an undo wrote again, by where Yjs puts it (`writtenAgain`): right before the text it replaces, or in a new node
    right before the node it replaces. Text replaced and since collected (the deletion was sent and the page downloaded
    again) cannot be compared and counts as equal; text written again, deleted and written once more is followed through
    the first rewrite; the person's own typing written again is not held to this. Typing right before an equal letter of
    someone else's looks the same and is held to it too, which costs it only when the row also wrote that letter again;
  - anywhere in the batch, a character the batch deleted from text it did not type, or from its own copy of such text,
    unless the tracker knows the copy that took its place. An undo that writes someone else's word and a letter of the
    person's in one piece, an undo of a copy not sent yet, and Enter and a join back in one row all write such text
    again where the first rule does not see it.
- **The text does not stand beside a known copy in the same insertion without a source of its own.** Enter and a join
  write a line again in one insertion, so all of it is a copy. Where the person typed equal text elsewhere, the tracker
  can give that as the source of part of the line, and leaves someone else's text in it without one.

**The limit of matching by text.** The recovery text holds each run as the page showed it, once, and never more of a
character than the person typed in that row. But typed text says which characters the person typed, not which units they
are. So the recovery text can hold a short run of someone else's characters equal to characters the person typed in that
batch, and typing that is still on the page can be offered again in it. The ways known:

- **a run of text that an undo wrote again, or a copy whose source the tracker did not find, when the person typed that
  whole run in one piece elsewhere in the row**, deleted since or not. Mostly that is someone else's word with nothing
  typed beside it. Step 1 finds it, as it did before, and takes it out of the typed text of the words that stay. Pinned
  in `send.strict.typing.test.ts`, "FAULT: alone in its place ...". Holding step 1 to the counts too would close most of
  it, but lose typing in order beside a rewrite, which step 1 finds (99 of 10,000 random plans with typing of letters,
  75 with words);
- **characters equal to typed ones, in a line that a join or Enter wrote again, on a page with a row that has no
  complete record**: with equal letters on both sides the tracker can take someone else's for the typed ones. They change
  places in the recovery text ("onand " for "and on": `send.strict.typing.test.ts`, "joined to the line before ...", with
  records and without), or stand in for typed ones deleted since (`strict.test.ts`, "FAULT: someone else's letter, joined
  to the line before ..."). Step 1 finds both, as before. With records the tracker is told which is which;
- **seldom, what steps 2 and 3 still let in.** In 34,070 random plans made for it (someone else's words typed elsewhere,
  deleted, moved and brought back) there are 5: a letter, a space, "the" and "Monday", each in place of equal characters
  the person typed and lost, and once a whole phrase, "the cat", which the person had also typed in a line that stays.
  In 59,926 ordinary random plans there are 19, of at most three letters, that step 1 alone would leave out: 18 in place
  of equal ones the person typed and lost, and one where nothing equal was lost.

**The exact cure** is to record with each row which units the person typed, as clock ranges beside its typed text, and
the copies that edits and undos made of them (from, to and length). The plan would then look for units and not for
letters: equal characters, typing beside text written again and typing moved within its row would all be decided
exactly, and only rows written before would need the lookup above. Every row is stored with such a record since
migration 608, and the plan's tracker already knows the moves by them; the plan itself looks for units from step C of
[Records of edits](#records-of-edits) on. The lookup by text is not refined further.

**What strict mode guarantees on the iPad.** A batch the server takes strict hides nothing this iPad did not account
for. Every unit it hides is named by the batch itself (a deletion the person made, a rescue or settle of the tracker)
or by the naming row. The naming row names only units the batch's own rows inserted, only units the server's state with
the batch shows deleted, and only after the typed characters among them are in the recovery text, in the same write. Another
person's text is never named away. The round is journaled before it is sent: a kill before its write leaves the round
to the next launch; a kill after it sends the rows and the naming row at the next launch; a lost reply sends the same
IDs and bytes again, and the server's receipts keep anything from applying twice.

**What a fallback can lose.** The fallback sends those rows as every request went before strict mode, and as `main`
sends always. The server then hides what a plain send hides:

- another person's text inside a node this iPad deleted, joined or moved, when no rescue kept it: delete wins, as
  between two browsers (the iPad deleting a paragraph the browser typed into meanwhile, with no move, is pinned as
  "decided:");
- this iPad's own typing in a node someone removed, when the plan did not find it in its row's typed text (typing out
  of order that the same row moved, for one: [Not yet supported](#not-yet-supported));
- an own copy whose source the server still had, which the batch deletes;
- after a fallback for `refusals`, `units`, `read`, `size`, `invalid` or `guard`, whatever the batch hides, the plan
  not having run or not being trusted.

Typing a round already moved into the recovery text stays there. Each fallback is counted by its reason.

**Counts.** `DocumentSender.strictCounts()` gives the strict requests, the refusals, the rounds, the naming rows, the
rounds that recovered typing, the discovery reads after `invalid_input`, and the fallbacks by reason (`refusals`,
`units`, `unaccounted`, `guard`, `size`, `read`, `invalid`). The walks print them with `NIBLOFT_SEND_STRICT=1` and
`NIBLOFT_SESSION_STRICT=1`, and the harness with its strict devices (`MIXED_STRICT=1` makes every device strict).

**The read before a send, strict.** Only while an own move that has not reached the server takes text the server holds
(`MoveTracker.heldMoveUnsettled`): two devices moving the same text, which only a settle keeps from showing twice, or
another device having deleted the source. With the editor closed the cheap check on the rows becomes "a row that both
deletes and inserts". Everything else the read was for, the server now refuses. Plain sends keep the rule under
[Edits that move text](#edits-that-move-text). So Enter at the end of a paragraph, or inside typing not yet sent,
reads nothing; Enter in the middle of text the server holds (its own earlier typing included) reads first. Two cases
read by the plain rule before a strict request: while an editor row of the page was sent and not acknowledged (a lost
reply, a failed request), since the server may hold it without the tracker knowing, so Enter inside text whose reply
was lost reads first; and when strict rows go plain without a round's read (after `invalid_input` or
`invalid_document_update`, and a `units` fallback at the first refusal; `plainRead` in `send.ts`). Not after rounds
the open editor did not take (above): their third refusal sends plain with no read.

**Tests.** `strict.test.ts` (the iPad's check gives the server's verdicts on the shared fixtures, collected and not;
each rule of the table; repeated strings, a string over two rows, characters outside the basic plane and composed ones;
typing out of order at one place, 400 random ones included, half of them a key at a time with the editor's attributes
after the first, and what typed text does not prove; the guard; what the server reports unnamed and what the plan
recovers when the batch itself deleted part of the typing; a copy of a live source, an embed, a text kept as an
attribute, a batch with something pending, `mayMove`), `send.strict.typing.test.ts` (through the session, mostly a key
at a time: typing in one paragraph takes no letters from typing in another, typing in one paragraph, another and the
first again, someone else's word deleted and brought back), `typing.random.test.ts` (below), `send.strict.test.ts` and
`send.strict.guard.test.ts` (what goes strict, the round with the editor open and closed, kills before the read, after
the write and after the resend, a lost reply, access ending during the round and after the write, a restore during the
round, the refusal cap, the unit and size limits, the guard on a live unit, another client's unit and an own unit no
batch row inserted, the read rule after a lost reply and on each plain route, a typo fixed in a paragraph the browser
deleted, a cut and paste, typing out of order with the editor open and closed, across a relaunch, a lost reply and a
kill, and while the round reads, typing during the round's read, a round the open editor did not take, discovery that
still advertises strict, the request body without `strict` byte for byte), `journal.test.ts` (rows a round planned for
are not merged; moved text kept exact; at most 14 rows per strict request), `access.test.ts` (a draft is never strict),
`strict.real-server.test.mjs` (the iPad's prediction against the real server on the fixtures and on 300 generated
batches per seed, both ways, with attributes, map entries whose value is a Yjs type, hard breaks, embeds and rows that
list a client twice; an embed in live text is refused by the projection after the check, as the server's README says),
`strict.mixed.mjs` in the harness, and the model's `moves.accessors.test.ts`.

**The typing walk** (`typing.random.test.ts`) types in random order gathered at one place, mixed with undo, redo, paste,
replacement, deletion, Enter and Backspace joins, in one unsent row or several, some of it sent before; the browser then
removes or joins away paragraphs before the send, as it lands and before the resend, with lost replies, kills and
relaunches. Every character typed is unique, and so is every one someone else wrote. It asserts that typing ends on the
page or in the recovery text, unless the browser took it from the server, never on both but for one known fault, and
that the recovery text holds only what the person typed or pasted. In seeds 1-90, 1001-1165 and 2001-2100, 2 lose typing
(1161, 2019), recorded under [Not yet supported](#not-yet-supported) and pinned. Before the rows were replayed by their
records 1043 and 2055 did too (pinned as cured), before the iPad put a joined line back ("A line put back", under [As
built](#as-built)) also 35 and 1017, and before the plan looked typing up in the order it was typed, 90 did. The known fault,
typing that such a line shows and the recovery text holds too ("Shown and recovered", under [What
remains](#what-remains)), is in 3 of these seeds (48, 2046, 2081), pinned with 104029. No seed breaks anything else.

The wider ranges were run with one of the two changes at a time, not with both. With lines put back and no records, 12 of
3001-3200, 4001-4100 and 6001-6200 lose typing (3076, 3081, 3082, 3130, 3133, 3197, 4013, 4032, 6014, 6043, 6090, 6189) and
11 of 20001-20300 and 21001-21200 (20115, 20179, 20192, 20268, 20273, 20289, 21019, 21036, 21042, 21181, 21195), and the known
fault is in 6 (3010, 4025, 6119, 20056, 20058, 21127). With records and no line put back, 8 lose typing (3047, 3082, 3130, 4013,
6014, 6110, 6174, 6189) and 9 (20058, 20108, 20192, 20273, 21036, 21038, 21042, 21181, 21195). All for the reasons recorded there.
Before the lookup in order it was 141 in each. Unique characters cannot show one letter taken for an equal one: the other two
test files do. `NIBLOFT_TYPING_SEED`, `NIBLOFT_TYPING_SEED_FROM` and `NIBLOFT_TYPING_SEEDS` choose the seeds (20 from 1 by
default, with the 8 pinned ones), and `NIBLOFT_TYPING_SHOW=1` prints each.

**Mutations of the lookup in typed text.** Each taken out or changed on its own, on the finished code, with Vitest's
module cache off, run on `strict.test.ts` and `send.strict.typing.test.ts`:

| Mutation | Tests that fail |
| --- | --- |
| Units in the page's order, not in the order typed | 19, "a word before an earlier one" first |
| A copy ordered by its own clock, not by the unit it copied | 1, "moved by a later row ..." |
| Each unit looked up alone, not each stretch whole | 4, "text written in one go whose letters were typed apart" among them |
| Attributes between two keys end a stretch | 2, "typing in order with typing in another paragraph in between, whose first key stands apart ...", "key by key, back in the first paragraph at the end ..." |
| Anything between two keys joins a stretch | 12, "a letter corrected between the pieces" first |
| A stretch may stand anywhere in typed text, not only before the one after it | 2, "beside a letter the same row moved into a new paragraph ..." and the random rounds |
| Steps 1 and 2 swapped: all at once, then each run as shown | 1, "typing in order whose last letter was deleted and brought back ..." |
| Step 1 last | 2, that one and "a longer text typed in order is not taken apart ..." |
| Step 3 first | 2, the same two |
| Step 3 before step 2 | none; in 54,042 random plans no difference at the first refusal, and 9 more lose typing at a second |
| No lookup of a run as the page showed it | 7, the same two among them |
| Each run as shown looked up in all of typed text, not in what is left | 2, the random rounds and "the server reports a stored unit's whole range ..." |
| A run as shown looked up from the start of typed text | 1, "the same word typed first into the live place ..." |
| No lookup of a row's typing at once | 2, "in two places of one row that share a letter ..." and the random rounds |
| No lookup of a run on its own in the order typed | 2, "beside something typed text does not explain ...", "a longer text typed in order ..." |
| Each run in the order typed looked up in all of typed text | 2, the same two |
| A row's typing at once, or a run in the order typed, under no condition | 20 each |
| What the row shows not counted | 3, "letters someone else wrote and an undo wrote again ..." first |
| Text the batch deleted counts as shown | 4, "beside a letter the same row moved into a new paragraph ..." among them |
| Hidden text does not count as shown | 3, as for what the row shows |
| A copy of the server's text counts as shown | 1, "in a row that moves the server's text with the same letters ..." |
| A copy counts for the row that made it | 1, "the same after a later row moved the typed letters ..." |
| No count of what the row wrote | 16, all on someone else's word |
| Text that may be someone else's never found, whatever the count | 1, "a letter typed before the same letter of someone else ..." |
| Text an undo wrote again (`writtenAgain`) not held to it | 7, "the deletion sent before" and those in a node made again among them |
| All text held to it | 4, "the person's own typing written again is still found ..." among them |
| The person's own typing written again held to it | 2, that one and "the same in a paragraph the person made ..." |
| Collected text counts as different | 2, "the deletion sent and the page downloaded again ..." and its session test |
| Text right before any text of someone else's counts, equal or not | 1, "the person's own typing written again is still found ..." |
| Text right before the text it replaces not looked at | 4, "the deletion sent before" among them |
| Text in a node made again not looked at, or only its own text node | 5 each, "in a node the undo made again" first |
| A node before the person's own node counts as made again | 1, "the same in a paragraph the person made ..." |
| Text replaced counts once one unit of it is someone else's, not all | none, and no difference in 54,042 random plans |
| Characters the batch deleted from someone else's text not held to the count | 4, "deleted and brought back in one go with a letter typed after it", "its line joined up before a relaunch ...", "moved into a new line of a quote ...", "moved by Enter and back by Backspace ..." |
| Of these, only the server's text, or not the row's own copies of it | 2 each, the second and the third |
| Of these, only the row's own copies | 1, the fourth |
| Of these, also those with a copy the tracker knows | 1, "moved by a later row ..." |
| The person's own deleted text counts among them | 3, "the person's own typing written again is still found ..." among them |
| Text written again a second time not followed by `writtenAgain`, or its deletion not counted | none for either alone, as each covers for the other (in 54,042 random plans the first changes 3, the second lets someone else's text into 2 more and loses typing in 47 fewer); both together 2, "in a node the undo made again a second time" and "deleted and brought back a second time" |
| Text beside a known copy in one insertion not refused | 1, "its line joined to the one before, with typing inside it ...", without a record |
| The conditions asked of the copy, not of the unit it copied | none; in 54,042 random plans 5 fewer lose typing and 1 more, no other difference |
| Text of two rows side by side is two pieces | 2, "text typed by two rows side by side ...", "spread over two rows ..." |
| A correction splits a piece | 8, "a letter corrected between the pieces" first |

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
  minute. The snapshot and updates routes also share 30 requests a minute per device session, recorded in
  the account's `DocumentRequestBudget` as they leave, after their last check: the sender's updates and its own
  snapshots (after `document_update_expired` and missing dependencies), and the snapshots the downloads read for an
  open page (`downloadWire`, retries included). Downloads only record; they wait for the server's `429`. What they
  read in bulk and their change probes have allowances of their own on the server and are not recorded: they used to
  be, and a large database kept offline then held up typed text for minutes. Each request
  is recorded with its source. The sender sends only while fewer than 20 requests other than the editing session's
  were made in the last minute and fewer than 30 in all; the editing session keeps to 10 a minute of its own (see
  Budget under [The session as built](#the-session-as-built)). Counting the session's requests against the sender's
  20, as an earlier version did, cost the sender half its pace while a page was open: 11 sends a minute instead of 20
  while typing. Waits, schedules and both budgets run on a
  monotonic clock (`performance.now()`), so moving the iPad's clock neither stretches nor shortens them; the wall
  clock is used only for new IDs and the clock check below.
- **Scheduling.** Drafts are scheduled like editor rows, 2 seconds after the last save or 10 seconds after the oldest
  unsent one, and by nothing else: their field used to send after every pause of 400 ms as well, which used up the
  minute's requests while someone typed. A draft whose page the server does not know yet waits for the creation, and is
  sent as soon as the sync confirms it (`sendConfirmed` in `drafts.ts`). Attaching the sender (app start, account switch) runs a pass at once, and a page a pass finds without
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
  grants edit rights again. For `locked` that holds only for a page the catalog lists. A database row it does not list
  comes without its lock, so a newer catalog says nothing about it: its rows go again 10 minutes after the refusal
  (`LOCK_RETRY`, kept in memory, so also once after a relaunch), whenever the row is opened (`opened`), or on Retry,
  which the banner offers then. `gone` clears that way once for an editor page, because a newer catalog that lists the
  page as writable contradicts the refusal and an access refusal changes nothing on the server; a second `404` for
  the same head row lasts until Retry. A page created on the iPad keeps `gone` until Retry, as before.
  A draft refused with `unsupported_page_type` blocks as `rejected` until Retry or Discard. A refusal blocks only while
  the refused rows are still the page's first rows to send: a reply that arrives after access ended, after the rows
  were acknowledged or discarded, or after the head was deleted writes nothing, so a late `404` cannot write a head
  again for a page whose rows are gone. A page that regains access with nothing to send does not keep an old block
  either: the editing session clears `gone`, `locked` and `forbidden` when it opens a page that the catalog lists as
  writable and that has no unacknowledged row.
- **Refusals of a batch.** `invalid_document_update`, `document_clock_skew` and `document_update_id_reused` on a
  batch of several rows resend its rows one at a time from the head, so the refusal names one row. A halved row limit
  after `413` stays for the page until Retry, Discard or the page has nothing left to send.
- **Missing dependencies** (`dependencies` in `send.ts`, `serverStateFirst` and `recoverUnplaceableRows` in
  `access.ts`). For an editor page every refusal is a round, and every round, with the editor open or closed:
  1. fetches a fresh snapshot, inside the request budget;
  2. takes the repair: what the iPad's stored copy (the readable downloaded body, when there is one, and the remote and
     acknowledged rows) holds beyond the snapshot and the page's dispatched server-state rows (`storedBeyond` in
     `access.ts`), as far as it integrates on them: a part that builds on text no copy holds stays out, so the rounds
     can end, and a stored part that cannot be read adds nothing. While such a part waits, a deletion can be half of a
     move whose insertion is in it, so the repair leaves out every deletion of text the server holds
     (`withoutHeldDeletions`): moved text can then show at its old place, and twice where its new one is known. Of the
     text it sends itself it keeps the deletions, as that text would show again. What this rule still gets wrong is
     under [Not yet supported](#not-yet-supported). With the editor open the editing session supplies it (`setRepair`;
     Repair under [The session as built](#the-session-as-built)) and adds the bodies only it still holds; with the
     editor closed the sender computes it the same way from the replica. Open or closed, the same rows are sent and the
     same rows recovered, but for what only an open editor's replaced bodies hold;
  3. in one write, journals the repair, if any, as a new row and sorts out the server-state rows (what the server
     lost, an earlier repair) with it: one that was never dispatched and that the snapshot, the dispatched ones and the
     repair hold is deleted, since the server would otherwise accept the same server state again under another ID. A
     dispatched one keeps its ID and is sent again, as every dispatched row is until the server acknowledges it, because
     the server may hold it under that ID. Every row that stays keeps its ID and bytes. The rows are then in the order
     below;
  4. waits before the rows go again, whatever the round did, and refreshes the catalog: 5 seconds after the first
     refusal in a row and 10 after the second; a round that changed something counts from zero, so the waits after it
     are 5, 5 and 10 seconds. No pass runs two rounds of a page, so another replica (an iPad, a browser) has time to
     send back what the server lost before this one places the rows without it.

  **The order of a page's rows after a round** (`serverStateFirst`). The server applies a request's rows in order and
  refuses all of them when one needs a later one, so each group comes after what it builds on. Within a group the
  rows keep the order they had:

  | | Rows | Why there |
  | --- | --- | --- |
  | 1 | Dispatched server-state rows the snapshot places, one after another | The repair was worked out without what they carry and can build on it. |
  | 2 | The repair | It holds what the rows below build on. |
  | 3 | The other server-state rows: dispatched ones the snapshot cannot place, and undispatched ones nothing above holds | They hold only server state, which never depends on a row the server has not acknowledged. |
  | 4 | The person's rows, the tracker's repair rows and a naming row among them, as journaled | Typing in text the server lost depends on the rows above. |

  Rows change places only here, and never on a page that holds a draft row or a draft that has not retired. Two other
  orders stand beside it: a strict round after `document_update_hides_content` resends the refused rows
  with their IDs and bytes, then the tracker's repair, then the naming row ([Strict updates](#strict-updates)), and the
  pull stores what the server has again as a remote row ahead of its own (`regained`, Server loss). `storedBeyond` is
  still only what integrates on the snapshot and the rows of group 1 and 3, and a round that repaired, moved or deleted
  a row places nothing. Without a snapshot route there is no repair, and the server-state rows go first as they are.

  A round that deleted, moved or journaled a row starts the count again, as an accepted send and any other refusal do:
  the rows sent next are not the rows refused. A wait (`429`, the checkpoint's `503`, clock skew), a timeout, a `5xx`,
  another transport error, the end of the session or a `413` without the server's code refuses nothing the rows hold and
  leaves the count as it is, so such answers between the refusals cannot keep a page from its third
  (`KEEPS_DEPENDENCY_COUNT` in `send.ts`). The count belongs to one catalog session and restore generation
  (`PageState.counted`): the first refusal after signing in again, or after a restore, is the first of a new row of
  three, since the server may have changed in between and another replica gets the rounds' time again. So it is for a
  page created on this iPad, and for the refusals a strict batch falls back after. The third refusal in a row, in a
  round that changed nothing, places the rows: each is tried in sequence order on the snapshot, the repair and the rows
  placed before it. A row that integrates and leaves nothing pending stays and is sent again with its ID. A typed row
  that does not becomes recovery text; a server-state row that does not is deleted. Deleting it is safe: it is server
  state whose base is gone, the person typed none of it, and the iPad's stored copy still holds what it carries if the
  copy held it at all (the row is a copy of the stored body and rows, or of a body only the editing session kept in
  memory). The head is deleted in the same write, so the session opens again on what is left. That happens when the only
  copy of the text the rows were typed into left the iPad before the server lost it: the trash's hold purged the body
  and remote rows, for example (see Trash). While a body the build replaced still holds that text, the repair carries it
  and every round journals it, so the rows are not placed then. A row that depends on a row that was not placed cannot
  be placed either. Within one editing build that is every later row, deletions included: Yjs integrates a client's
  items only in clock order, and the rows of a build are one client's. So the person's later typing in the same build
  becomes recovery text with the first row, while rows of another build (after the pane reopened or the app relaunched),
  never merged with them (Merging, above), are placed on their own merits. An earlier row of the same build fares no
  better when the merge joined it to such a row before the first send (Merging, above): it becomes recovery text with
  it, though it could be placed alone (decided; see [Not yet supported](#not-yet-supported)). Restore reconciliation
  keeps its own rule (`placeRows`): there every typed row after the first that cannot be placed becomes recovery text.
  When every row places, nothing explains the refusal and the page blocks as `dependencies`, its rows kept until Retry
  or Discard.
  Without a snapshot route nothing is placed: server-state rows only move, and the third refusal blocks.

  What the person sees: while the rounds run, the page stays open and editable with the typing in it. When typing
  becomes recovery text, the session opens again without it, on the server's text and the rows that placed, and the
  typed characters of the recovered rows are offered once, in order, in the sidebar's recovery list and in the reader
  with Copy and Discard (`documentReader.draft.dependencies`, see Recovery text). Nothing else of those rows comes back:
  deletions, Enter and formatting made in them are undone without notice, and the message says only that the edits
  could not be placed because the part of the page they were made in is no longer there (see
  [Not yet supported](#not-yet-supported)). The typed text loses its place in the document too, because the text it
  was typed into is gone from the server and from the iPad. When another
  replica sends that text back after the third refusal, the typing stays recovery text, offered once, and is not sent.
  When the page blocks, the editor turns read-only with the `dependencies` block, shown before `incomplete`, with Retry,
  which sends the same rows again and counts from zero, and Discard. With the editor closed the same happens without it,
  and the editor opens on the result: the page without the recovered typing, or the block, also after a kill and
  relaunch.

  A page created on this iPad whose draft has not retired keeps the drafts' path, as before, also when its only unsent
  rows are the editor's (typing in the editor journals editor rows on such a page too): with the session's repair the
  first two refusals fetch a snapshot, journal the repair ahead of the rows and send again at once; without one they
  wait 5 and then 10 seconds; the third blocks as `dependencies`. Nothing on such a page is moved, deleted or placed.
- **Merging** joins the typed text of the merged rows. Journal rows whose update another feature deleted are removed
  at the next pass.
- **Restore reconciliation** (`reconcile` in `send.ts`, `knownServerState` and `reconcileDocumentRows` in
  `access.ts`). Before it sends a page, the sender looks for editor rows of another catalog session or restore
  generation. While there are any, none of the page's rows is sent or merged. The rows are measured against the base,
  what the iPad knows the server holds of the page in the catalog's generation:
  - after signing in again (the session changed, the generation did not), the downloaded body together with the
    page's remote and acknowledged rows: the server took them in this generation. None is of an earlier one, because
    the catalog's write that sees a new generation deletes them from the replica: a catalog page's in its purge, a
    database row's body's in `endRowBodyGeneration` (`rows.ts`). A body downloaded before a row was acknowledged lacks
    that row, and a row typed on top of it can only be placed on top of it;
  - after a restore (the generation changed), the new generation's downloaded body alone: what the server took in the
    old generation, the old acknowledged and remote rows included, is not known to be in the body it was restored to.
    The catalog's write has deleted those rows already;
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

  A row that carries server state rather than typing (what the server lost, or the sender's repair: marked in
  `document_edits.server`, migration 605) follows its own rule:
  - of an earlier restore generation, it is deleted without being placed. It holds server state of that generation,
    which the restore went back from, and sending it into this one would bring that state back: text the server lost
    before the backup, deletions the backup undid. The rows after it are placed without it, on their merits: typing
    that builds on what it held becomes recovery text, other typing is sent;
  - of the current generation (only the catalog session changed, after signing in again), it is placed like the
    person's rows: deleted when the server's own copy holds it, otherwise renumbered and sent, as the server state of
    this generation it is. The iPad's stored copy cannot show that the server holds it: the row is a copy of what is
    stored there, journaled because the server lacked it. On that base it is renumbered and sent even though the base
    holds it (`own`). When the server has the text again by then, it takes the row once and its body stays as it was;
  - it never becomes recovery text and never makes the rows after it recovery text: one that cannot be placed, or that
    comes after a row that cannot, is deleted. One of the current generation that the stored copy cannot place is first
    placed on a snapshot from the server.

  The head is deleted. After signing in again the remote and acknowledged rows stay, as the server's copy they are,
  until a body covers them. After a restore, those the new generation's downloaded body holds are deleted
  (`coveredRows`); the others are rows the server took in the new generation, stored after that body was downloaded
  (the old generation's went in the catalog's write), and stay. Without a downloaded body of the new generation, all
  stay. A page created on this iPad whose draft is of an earlier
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
  also keeps its acknowledged rows, and is held while its draft lasts, with or without unsent rows, so an empty draft
  restored from the trash takes typing again. The purge removes its downloaded body, so once restored the draft waits
  for the body before it offers its text again (Body gone, rows kept, below). When a newer catalog lists the page
  again, the hold is released and the `gone` block clears as above: the rows are sent with the same IDs, after
  reconciliation if the generation changed meanwhile. A page listed again as something other than a Document (a
  restore can bring back an older page type) has nothing to send its rows to: access ends for it in the write that
  releases the hold. While a page is in the trash with unsent text, a draft's or editor rows', the sidebar's recovery
  list offers it (Typing out of view, below, for editor rows). When the trashed page no longer shows in the trash
  (deleted for good, or the trash emptied), access ends. The trash lists the first 50 trashed pages, and only to readers
  with full access, so a page it does not confirm counts as removed and access ends at once: the person keeps the typed
  text rather than rows the iPad may never be able to send. The hold purges the server state the iPad stored for the page (body, remote and
  acknowledged rows), so a held row typed into text that only that copy held, and that the server lost before the
  page came back, cannot be sent: it becomes recovery text at the third refusal in a row, with the editor open or
  closed (Missing dependencies, above).
- **Access lost, edits locked** (`policy/document-access.ts`, table `document_edit_holds`). Unsent work of a page whose
  access can no longer be confirmed is locked before anything else looks at it: in the catalog write that drops the
  page's grant or its workspace, when the server refuses the page, at the policy deadline and at sign-out. This comes
  before the trash rules and the end of access below, which then leave the page alone. A locked page keeps its unsent
  rows, their typed text and its draft as they are stored. The cached copy (body, remote and acknowledged rows, head,
  snapshot, search entries) goes when the server refuses the page or the catalog no longer shows it. A page that can
  still be read keeps it, and the reader shows it without the unsent rows (`readShownDocument`). Search finds the unsent
  words of a page no more from the write that locks it (`retireDocumentSearch`, called by `holdDocumentEdits`), as after
  Discard; the [search README](../../search/README.md#unsent-edits) has the rest.
  `readPlan`, `readPendingRows` and `readRecoveredText` give nothing for it, and `queue`, Discard, a strict round and Copy refuse or
  give nothing, so its unsent work is not shown, copied, exported, discarded or
  sent. Nor do the recovery list and the reader offer its typing as that of a page out of view (below): `hiddenTyping`
  and the draft reads beside it give nothing. A read or a send that was under way when the lock came drops its result.
  While the catalog awaits a grant check (`sync_catalog.reset`), which locks nothing by itself, the unsent work of a
  page not known to be the account's own counts as locked too (`accessUnknown`), in every form: a draft, its plain-text
  buffer, recovery text and editor rows. The recovery list leaves the page out, the reads, Copy, Retry and Discard give
  or do nothing, and the read view shows the downloaded body without the unsent rows (`withheld`). Nothing is changed or
  deleted, and an open page shows it all again once a catalog has been written; one that drops the page's grant locks
  it. What `LocalDocument` typed before the check began is still stored (`overtakenDraft`), so that it is not lost with
  the open page, and is as locked as the rest. The reset is stored, so a relaunch or a failed request does not end it,
  and being offline does not begin it. Recovery text of a page this iPad deleted for good, itself or with its space, is
  offered during a check as before it: that the page is gone is known (`deletedHere`).
  A change that `LocalDocument` typed just before a lock, and whose save comes after it, is not lost with the open page
  either. That is a shared page, or one of the account's own whose policy deadline passed, which is all that locks it.
  `save` refuses it, as it refuses everything under a lock, and `keepOvertaken` stores it, on the proof that `typing`
  gave as it was typed: that this store had the page open to edit then, in this draft, session, restore generation and
  space. It joins the locked rows, and counts as the person's own only if the live policy confirmed the space as theirs
  as it was typed. When the page had nothing unsent, nothing was locked and the draft retired with the access: the
  change is then stored with a lock of its own (`holdOvertakenDocument`), and once that is released the draft waits for
  the page's body. An event that arrives after the app was told of a commit that can have ended access gets no proof,
  and is stored nowhere while the page is locked.
  `SyncEngine.recheckHeldDocuments` alone releases a lock, on the server's exact proof for the page. The rules, and
  which work counts as the person's own, are in [Client policy](../../../../../docs/CLIENT-POLICY.md).
  Released, the rows are sent before the page's body has been downloaded again. If one of them moves text, the sender
  opens the page on one read of the server's full state instead (`repairStored`, and the strict round the same), as a
  session would on the new body: sent unrepaired, the move would take along what a browser typed into that text
  meanwhile. Rows that only type take no such read. While the account's policy has not been read, at launch and after
  the connection changed, the sender tries nothing (`sendable`): the sync that reads it flushes the sender when it is
  done.
  An edit is the person's own only by the record it left when it was typed (`document_personal_origins`,
  `recordPersonalDocumentOrigin`): in a workspace the live policy confirmed as the account's own, for a database row the
  one its database is in. When a catalog drops a page, only the person's own work reaches "Access ends" below.
  `addRecoveredText` takes `exact` (keep a leading line break) and `personal` (every edit of it was the person's own)
  separately: neither says anything about the other, and text of unknown origin stays unknown when more is added to it.
- **Access ends** (`endDocumentAccess`, `endDocumentBody`, `endAccountDocumentAccess` in `access.ts`) runs in the same
  write as the purge when the catalog removes a page for any reason but the trash, when its trashed page leaves the
  trash, when a page stops being a Document (in the catalog, or on `409 unsupported_page_type`, which then refreshes
  the catalog and records the catalog watermark it refused under: `sender.unsupportedIn(pageId)`), and in the account
  recovery scrub when the session ends for good. Editor rows become recovery text;
  the page's journal rows, head and trash hold are deleted, and the catalog's purge deletes the body, remote and
  acknowledged rows, snapshot and search entries as before. The write removes the page's row from the search index.
  When it ends access to one page, its search entries are deleted in it (unless the page has more entries than one
  purge batch); when it ends access to several, it retires them instead (`purgeSearchPage`), and their text stays in
  `replica_search_entries` until `finishSearchPurges` deletes them, one page per write. Each of those writes owes a log
  scrub too (below), which the worker pays once, at its end. Either way the index has no
  secure-delete, so the page's words stay in older index segments until `finishSearchPurges` rewrites the index
  (`optimize`, see [the search README](../../search/README.md)). The sync engine runs it right after the catalog's
  write commits and at its start; after a kill in between, at the next sync or launch. No query matches a removed row
  or a retired entry, and a hit needs the page in the catalog, so search never returns them.
  **The write-ahead log.** Deleting a row leaves earlier versions of the database pages that held it in the replica's
  write-ahead log (`replica.sqlite-wal`): passive checkpoints copy pages into the database file but do not empty the
  log, and SQLite keeps up to 8 MiB of it. So every write that deletes a page's text owes a log scrub (`oweLogScrub`
  in `storage/base/log.ts`, marker `replica_log_scrub`, storage migration 4): the purge (`purgePageData`), the account
  recovery scrub (`purgeReplicaDerivedData`), removing or evicting a download (`removePages`) and the search index
  rewrite. The commit queues the scrub (`Replica.scrubLog`) behind the writes already queued: on the writer, outside
  any transaction, a truncating checkpoint that folds the log into the database file, whose freed pages secure-delete
  has overwritten, and cuts the log to zero bytes. A reader holding a snapshot keeps the log from being cut: the
  checkpoint then returns busy at once, nothing fails or waits, and the scrub stays owed until the next try: the end
  of the replica's own read that held it off (its lane held meanwhile, as after WAL pressure), the next write that owes
  one, the search removal worker (which calls it after its `optimize` has committed), opening the replica (after a
  kill) and closing it. A database row's body is indexed like a page's when the download queue stores it, but only
  in `replica_search_entries`: it has no `search_pages` row, so the FTS index never holds its words and needs no
  `optimize`; deleting its entries, in the purge's write or retired and deleted later by the worker, is all that
  removes them, and the log scrub owed by each of those writes cuts the log after them. So no file holds the text of a
  page, a draft or a row body once its access has ended and the worker has run. `scanFiles` in
  `test/document/edit/replica-scan.ts` reads the files themselves. On the 2,000-Document search benchmark (M3 Pro,
  under load) the scrub right after the index rewrite took 7 to 9 ms with 6.4 to 7.4 MB in the log, and the removal
  worker as a whole 30 to 50 ms longer than without it. A page created on this iPad ends the same way, in the same write
  (`endDraftAccess`): its unsent draft rows and its plain-text buffer become recovery text holding what each save
  typed, the rows, their typed text and the buffer are deleted, and the draft retires (see
  [Drafts made on the iPad](#drafts-made-on-the-ipad)).
  `DocumentDrafts.watchAccess(id, { session, generation }, ended)` calls `ended` once when the page stops being a
  Document this account may read in that session and generation; the editing session will use it to close and destroy
  its document.
- **A database row's Document body** (a row that is no catalog page; `rows.ts`). The iPad may read it while
  `readableDocument` (`downloads/store.ts`) holds: a Document body of the catalog's generation, and the row's frame in
  its database's source projection (`readableRows` in `policy/copies.ts`: the selection of the whole database, current, in the catalog's
  session and generation, the database in the catalog). A row-scoped selection never grants it. What makes a row
  unreadable: a catalog that no longer lists the database (`replaceCatalog`, `applyChanges`), a source projection
  batch without the row (`publishProjection` in `database/model/replica.ts`, at every batch of the database's source
  selection, with or without changes, whoever fetched it: the database model's refresh or the download queue's pulls),
  and a refusal of the database's or the row's projection (`invalidateProjection`, 403, 404 or 410). A row with no
  unsent work ends in the write that makes it unreadable. Every row, with unsent work or without, ends in the same
  write as:
  - a batch that lists the row as another page type than a Document;
  - this iPad deleting for good the row or its database (`purgeConfirmedPermanentDelete`), or a page above the
    database or its space (`removeConfirmedSpace`) while the catalog lists the database under that page or in that
    space, as the server's answer confirms it (`endDeletedRowBodies`);
  - the account recovery scrub (`endAccountDocumentAccess`, `purgeReplicaDerivedData`), which signing out runs.

  Dropping a projection ends nothing: unfollowing, trimming, a new session, `grants_changed` and
  `generation_changed` clear projections that come back, and the next batch that does not list the row decides. So
  that a frame deleted by any of these still names the row's database, migration 606 keeps it
  (`document_row_sources`: a trigger on deleting a row frame of a row with Document rows, a body, a snapshot or a
  draft; 10,000 row frames deleted at once took 41 to 59 ms with it, 39 to 41 ms without). The migration also
  records the rows that already had such data when it ran, from their frames and row-scoped selections; a row whose
  frame went before the upgrade (a dropped projection, a trimmed one) is not recorded, and its Document state stays
  until the account recovery scrub or a restore generation. When access ends (`endRowBody`) the row is treated as a
  catalog page removed: editor rows become recovery text (`endDocumentAccess`), a row created on this iPad keeps only
  what was typed (`endDraftAccess`), and the body, remote and acknowledged rows, head, snapshot, search entries and the
  association go (`purgePageData`).

  **A row body with unsent work (an unretired draft or unsent editor rows) is never ended by inference.** Nothing the
  iPad is told tells a row in the trash, or out of the account's reach for a while, from one deleted for good: the
  projection routes answer `404 not_found` whatever happened to the row (below), a batch leaves out a trashed row as
  it leaves out a deleted one, and a catalog's trash lists a trashed page only to a member of its space (never to a
  guest, and no space frame covers the account's own workspace) whose role on it is full, and only the first 50
  (`more`; `catalogTrash` in `apps/server/src/mobile/catalog/trash.ts`). A row restored on the web and trashed again
  between two fetches looks, to every fetch, like one deleted for good. So every signal that makes such a row
  unreadable holds it (`holdRowBody`), whatever the roles, the trash and `more` say: a batch that leaves it out, a
  refusal, and a catalog that drops its database. In the write that holds it, the body, remote rows, snapshot and
  search entries go (and acknowledged rows, but a draft's), the unsent rows stay with their IDs, an editor head is
  blocked as `gone`, a draft's plain-text buffer stays as it is and is shown only as its typing (below), and the row
  is not readable, so nothing is sent and the reader shows nothing of the body. The hold (`document_trash`, migration
  606) names the row itself as its trashed page, and its database (`database_id`). Every catalog write settles the
  hold in `settleTrash`: through `settleHeldRow` while the catalog does not list the row itself, and as a catalog
  page's hold, released in that write, once it does; never with the purge of a catalog page, which would clear the
  database's projections.

  **A row the catalog lists itself.** The catalog lists a row as a page of its own when it is shared with the account
  directly, a favourite, one of the twelve recents, the home page or the capture target (`visible_pages` in
  `apps/server/src/mobile/catalog/projection.ts`). While it does, the row is the catalog's page: its own frame lets it
  be read, whatever its database's projection says, and the batches leave it alone. When the catalog stops listing such
  a row with unsent work, the row rule takes over: being dropped from those lists ends nothing by itself. In the purge
  of the catalog's own pages (`replaceCatalog`, `applyChanges`), `dropRowPage` (`sync/catalog.ts`) removes only what the
  catalog kept of the page (its library entry, saved searches, sidebar revisions, personal page, outbox receipts and
  proofs, and the database projections that list it, except its database's source selection), its ink, and its title in
  the search index. Its body, rows, download, the people a picker offered on it (until a hold purges them with the body)
  and its database's source projection stay, and its database is recorded (`document_row_sources`). Once the write has
  saved the catalog's state, `settleDroppedRows` (`rows.ts`) decides: readable through its database's source projection,
  nothing more happens; otherwise it is held in that write (`holdRowBody`), as a batch that leaves it out would hold it.
  From then on the same facts hold, release and end it as any row with unsent work, and what the catalog's trash shows
  plays no part; a catalog of another restore generation that drops it deletes its old generation's body and
  acknowledged rows as any row body's (`endRowBodyGeneration`), and a delta catalog (`applyChanges`) drops it as a whole
  one does. Its database is its parent in the catalog that listed it; with no parent there (shared directly, its
  database not listed), the database the replica recorded (`rowDatabase`: `document_row_sources`, the draft's
  `database_id`, a projection frame that lists the row); and with none of these, the row itself. A hold under the row's
  own id is released once the row can be read again (a catalog that lists it, or its database's projection listing it,
  at the next catalog write), and ends only by the facts that name the row: this iPad deleting the row for good, its
  last unsent work going, Discard and the scrub. While the catalog lists the row itself, this iPad deleting a database
  ends it only when that database's current source projection lists it, read before the deletion's purge
  (`listedRowsOf`, `endDeletedRowBodies`): the evidence that makes a row readable through its database. A database the
  replica only recorded for it may be stale (the row moved), so deleting that one ends nothing, and the catalog's next
  write decides, as on `main`. A row page without unsent work, and a page that is no row or no Document (an ink row
  keeps `suspendRowInk`), keep the catalog-page rule (`purgePage`). An editing session open on such a row reloads when
  the catalog drops it (`refreshAuthority`): it stays open while its database's projection lists it, as any row reached
  only through its database, its rows kept and sent; it is `ended` once it is held (`row-session.test.ts`).

  Builds before this one gave such a row, when the trash showed it, a catalog page's hold that records no database
  (`database_id` NULL), and ended its access once the trash no longer showed it. `settleTrash` turns such a hold into a
  row hold when the replica knows the row's database (`knownRowDatabase`: `document_row_sources`, or the draft's
  `database_id`); with neither, the hold keeps the catalog page's rule. A catalog that lists a page as no row (a row
  moved out of its database on the web) forgets the database recorded for it (`forgetListedPageSources`), so its hold
  keeps the catalog page's rule, and this iPad deleting its former database ends nothing (`row-hold-table.test.ts`, "a
  row moved out of its database…").

  The hold ends only by a fact:
  - the row is readable again, and its rows are sent once under their IDs. Three writes release it: the batch that
    lists it with its database listed (`endRowBodies`); the catalog that lists its database again after such a batch
    (`settleHeldRow`); and a catalog that lists the row itself, for example restored on the web and opened there, so
    that it is one of the recents (`settleTrash` releases it as a catalog page's hold, not through `settleHeldRow`).
    None of them changes its draft's buffer. `settleHeldRow` records the database the row is read through when it
    releases it: a hold under a database the replica could not name (the row itself), or under one it recorded before
    the row moved, would otherwise be taken again in the same write (`endUnlistedRowBodies`), write after write;
  - a batch lists it as another page type: its rows have no Document to go to, and access ends;
  - its last unsent work goes: the person discards the draft, or the draft retires (an end of access, rows that cannot
    be placed) and no unsent row is left, or the last unsent row is acknowledged or deleted and no draft is left (the
    `document_row_hold_*` triggers of migration 606);
  - the account recovery scrub, or signing out, which runs it;
  - this iPad deletes for good the row or its database; or a page above the database, or its space, while the
    stored catalog lists the database under that page or in that space as it is just before the deletion
    (`endDeletedRowBodies`, with the pages the catalog lists below the deleted page, or in the space, walked before the
    purge). Access ends, and the typing is offered once. A database the catalog does not list may have moved since it
    was last listed, under another page or to another space, so the deletion may not have touched it: its held rows
    stay held.

  Two known limits of the delete rule, both from reading the stored catalog rather than the server:
  - this iPad deletes a page for good, the reply is lost or the app is killed, and a catalog that no longer lists
    the page lands before the retry's confirmation: the walk then finds nothing below the page, and the rows under it
    stay held, as when the database left the catalog before the deletion;
  - the stored catalog can be one refresh out of date, so deleting a page here can end a held row whose database was
    moved away from under it on the web in the meantime. It needs the page still listed when it is deleted for good,
    and a move at the same time.

  **Refusals.** The source projection routes (`/v1/database/projection`, `/v1/database/changes`) check access with
  `requireDatabase` and `requireRow` (`requirePageRole` in `apps/server/src/permissions.ts`), which answer
  `404 not_found` alike for a page deleted for good, a page in the trash or under one, no role and a role below
  viewer; 403 and 410 come from the device session's and the route's own checks, not from the page.
  `row-refusals.real-server.test.mjs` shows the real server's answers: a row in the trash leaves its database's
  projection, which still answers, and its own row-scoped projection answers `404 not_found`; its database in the
  trash, the page above it in the trash, the account removed from the space and the database deleted for good each
  make the database's projection answer `404 not_found`. The row is held each time and stays held through the
  catalogs after it; restored, it is released, and after the deletion for good it stays held until the scrub.

  Every state and event of a row body with unsent work, as `test/document/edit/row-hold-table.test.ts` runs it, one
  test event per row, every state, each for a draft's rows and for editor rows unless the event names one of them:

  | Event | Not held | Held, its database listed | Held, its database not listed |
  | --- | --- | --- | --- |
  | A batch lists it as a Document | Nothing changes | Released | Held until a catalog lists its database, which releases it |
  | A batch lists it as another page type | Its rows stay, out of view (see Not yet supported) | Access ends | Access ends |
  | A batch leaves it out | Held | Nothing changes | Nothing changes |
  | Its database's projection refused (403, 404, 410) | Held | Nothing changes | Nothing changes |
  | A batch while the catalog awaits a grant check (`access_changed`): not published | Unreadable until the next batch | Nothing changes | Nothing changes |
  | A catalog lists its database, and its trash shows the row | Nothing changes | Nothing changes | Held, its database listed |
  | A catalog lists its database, and its trash shows nothing | Nothing changes | Nothing changes | Held, its database listed |
  | A catalog drops its database, and its trash shows the database | Held | Held, its database not listed | Nothing changes |
  | A catalog drops its database, and its trash shows nothing, complete and with full access | Held | Held, its database not listed | Nothing changes |
  | This iPad leaves its space, and the next catalog lists neither the space nor anything in it | Locked | Locked | Locked |
  | A catalog of another restore generation, which lists its database | Unreadable until the next batch\* | Nothing changes | Held, its database listed |
  | A catalog of a new session (signed in again), which lists its database | Unreadable until the next batch\* | Nothing changes | Held, its database listed |
  | This iPad deletes the row for good | Access ends | Access ends | Access ends |
  | This iPad deletes its database for good | Access ends | Access ends | Access ends |
  | This iPad deletes the page above its database for good | Access ends | Access ends | Nothing changes (where its database is now is unknown) |
  | This iPad deletes its space | Access ends | Access ends | Nothing changes (as above) |
  | The catalog lists the row itself (a favourite or one of the recents), then drops it while it still lists its database | Nothing changes‡ | Held, its database listed‡ | Held, its database listed‡ |
  | Discard | Discarded | Discarded | Discarded |
  | Its last unsent row acknowledged by a late reply while its draft stays | Nothing changes | Nothing changes | Nothing changes |
  | Its last unsent editor row acknowledged by a late reply, with no draft | Nothing changes | The hold goes | The hold goes |
  | The account recovery scrub | Access ends† | Access ends | Access ends |

  \* A draft of an earlier session waits for its row to be listed again, and the sender then sends its rows once under
  new IDs (`reconcileDocumentRows`); rows of another restore generation are never sent, and the reader offers their
  typing with `documentReader.draft.generation`. † The scrub's later step purges every downloaded body
  (`purgeReplicaDerivedData`), a readable row's too. ‡ Listed itself, the row is the catalog's page, and a held row is
  released; dropped again, its database decides (the second table below): readable through its projection, nothing
  happens to it; otherwise it is held.

  "Locked": the account lost the workspace, so the row is locked as any page is (Access lost, above) until the server
  proves access to it again. "Released": the hold goes in that write, and the unsent rows are sent under their IDs
  once. "Access ends": unsent editor rows and the draft's typing become recovery text, offered once in the recovery
  list, the reader and the account recovery export; the draft retires, and the row's source is forgotten.
  "Discarded": as the person asked, nothing of the typing is kept or offered. "The hold goes": nothing is left to keep
  or send.

  Every state and event of a row body with unsent work while the catalog lists the row itself, as the second table of
  `row-hold-table.test.ts` runs it. "Readable": the catalog lists the row under its database, whose projection lists
  it. "Left": the same, but a batch left the row out, so only its own frame lets it be read. "Alone": the catalog lists
  the row with no parent (shared directly, its database not listed), and the replica knows its database. "Unnamed": as
  alone, with unsent editor rows, no draft and no recorded database, so a hold records the row itself. "Still listed":
  the catalog still lists the row, which stays readable through its own frame, nothing held or ended.

  | Event | Readable | Left | Alone | Unnamed |
  | --- | --- | --- | --- | --- |
  | A batch lists it, as a Document or another page type, or leaves it out; its database's projection refused; a batch while the catalog awaits a grant check | Still listed | Still listed | Still listed | Still listed |
  | A catalog lists it and its database; a catalog drops its database and still lists the row, its trash showing the database or nothing | Still listed | Still listed | Still listed | Still listed |
  | A catalog of another restore generation, or of a new session, which lists it | Still listed | Still listed | Still listed | Still listed |
  | The catalog drops it (out of the recents, no longer a favourite), its trash showing nothing, showing it, or past its first 50, or with edit access only | Nothing changes | Held, its database listed | Held, its database not listed | Held under its own id |
  | The catalog drops it and its database, its trash showing the database or nothing | Held, its database not listed | Held, its database not listed | Held, its database not listed | Held under its own id |
  | The catalog drops it and another row of its database that it listed, without unsent work | Held, its database listed§ | Held, its database listed | Held, its database not listed | Held under its own id |
  | A catalog of another restore generation, or of a new session, which no longer lists it | Held, its database listed‖ | Held, its database listed | Held, its database not listed | Held under its own id |
  | This iPad leaves its space, and the next catalog lists neither the space nor anything in it | Locked | Locked | Locked | Locked |
  | A catalog lists it as another page type | Access ends¶ | Access ends¶ | Access ends¶ | Access ends¶ |
  | This iPad deletes the row for good | Access ends | Access ends | Access ends | Access ends |
  | This iPad deletes its database for good | Access ends | Access ends | Still listed◊ | Still listed◊ |
  | This iPad deletes the page above its database for good | Access ends | Access ends | Still listed | Still listed |
  | This iPad deletes its space | Access ends | Access ends | Access ends | Access ends |
  | Discard | Discarded | Discarded | Discarded | Discarded |
  | Its last unsent row acknowledged by a late reply, with or without its draft | Still listed | Still listed | Still listed | Still listed |
  | The account recovery scrub | Access ends† | Access ends† | Access ends† | Access ends† |

  § Row `r2` has no unsent work, so its drop follows the catalog-page rule, which clears its database's projection
  (`purgeDatabasePage`): the row with unsent work can no longer be read through it, and is held, not ended, until the
  database's next batch lists it. ‖ Its database's projection is of the earlier restore generation or session, so it
  cannot be read through it: held until the database's next batch, which lists it in the new one and releases it. ¶
  Editor rows, which that row of the test runs; a draft keeps the drafts' rules, as on `main`: it is neither held nor
  retired, and its unsent row stays (see Not yet supported). ◊ Listed alone, it ends only where its database's current
  source projection lists it, and none does once the catalog dropped the database: the database recorded for it may be
  stale, so the catalog's next write decides. If that catalog drops it, it is held under that database until another
  fact ends it. "Held under its own id": released once the row can be read again, and ended only by the facts that name
  the row. Every held cell checks the hold's purge: nothing of the server's text is left in the replica, and only the
  person's own typing stays. A row shared directly whose database this iPad never saw, with editor rows
  (`row-hold-table.test.ts`, "a row shared directly…"), is held under its own id when the catalog drops it, stays held
  through a catalog whose trash is past its first 50, and is released and sent once when a catalog lists it again.

  After every cell the test checks four invariants: the typing is still sendable or offered once, and while the row is
  held both listed once and shown by the reader, in a draft's rows as in editor rows, and editor typing also while the
  row is out of view without a hold (or the server has it, or the
  person discarded it); nothing is sent twice; nothing of other people's text is readable for a row its database's
  projection does not list; and a row readable as a Document is not held, and shows:
  - right after a release, before its body is downloaded again (the hold deleted it): the draft waits for the body
    with the reader's loading state, offering no text and refusing saves; the earlier typing stays in its unsent
    rows, and is sent once;
  - once its body is back: its body, the server's text with the typing, editable; what is typed then is kept, and
    sent once with the rest.

  Every released cell checks both moments, typing a line in the second. A row draft that never had a body stays
  editable on its rows (row-hold-ends.test.ts).

  **The price of the rule.** A row deleted for good on the web or by another device, a row whose database's space this
  account lost for good, and a row in a database the catalog never lists again stay held until the person discards them
  or signs out: the typing, a draft's or editor rows', is listed once in the sidebar's recovery list, and the reader
  shows it with Retry, Copy and Discard, all along. So does a row whose database the catalog no longer lists when this
  iPad deletes the page it was under, or its space: the database may have moved, so only deleting the row or the
  database itself ends it. With no catalog for days, the row stays held the same way. All that time, what is listed
  below stays on the iPad. The hold is in the replica, so a kill between any two writes changes nothing, and nothing a
  fetch saw while another write committed matters: only facts end it.

  **What of other people's text stays for a held row**, and why, in the replica's tables and main file:
  - its unsent rows and, for a draft, its acknowledged rows (`document_updates.bytes`). They hold what the person's
    own edits wrote, which can include copies of other people's characters: the draft's editor writes line by line
    (`editDraft`), so splitting, joining or reordering lines or editing inside another person's line rewrites that
    line as the person's insertion, and Enter inside a line moves its end to a new paragraph. The unsent rows are what
    the hold is for. The acknowledged rows are kept as a trashed page's are (`purgeBody` with `keepUnsent = 'local'`,
    as `holdTrashedDocument` decides). A released draft that had its body does not show them on their own: the hold
    purged that body, so the draft waits for it with the reader's loading state, keeping the earlier typing in its
    unsent rows, sent once, and is editable with the whole text once the body is back (Body gone, rows kept). A row
    draft that never had a body stays editable on its rows;
  - a draft's plain-text buffer, as it was (`document_drafts.recovery_text`, and its bytes kept for the account export
    in `sync_detached_updates`): the whole text the person saw, other people's lines included (Out of view, below).

  Nothing shows any of it while the row cannot be read. Nothing else is kept: the body, remote rows, snapshot and
  search entries go in the write that holds the row, and that write owes a log scrub, so the write-ahead log is
  truncated after it. Once the hold goes, what is left of the row's body goes with it: at once when the row is
  readable again or its access ends; while no catalog lists its database, at the next catalog write
  (`endUnlistedRowBodies`), since the triggers that release the hold cannot end a body; and when its last unsent work
  goes while its database is listed, at that database's next batch or refusal. That may never come: the iPad fetches
  a database's projection when someone opens the database or the download queue follows it, so for a database this
  iPad does not follow and nobody opens, a draft's acknowledged rows stay until a catalog drops the database, a
  restore generation, the scrub or signing out.

  A row body's hold is released in the write in which nothing is left to keep, as `holdTrashedDocument` decides what
  to keep: the `document_row_hold_*` triggers delete it when the draft retires (Discard, an end of access, rows that
  cannot be placed) and no unsent row is left, and when the last unsent row is acknowledged or deleted and no draft is
  left. A catalog page's hold with nothing left stays until the catalog's purge of that page, which is its rule. The
  two writes that rewrite a page's unsent rows keep an unsent row in place at every step, so the triggers never see a
  page without one mid-write: merging rows updates the first in place before the others go
  (`replaceLocalDocumentUpdates`), and putting a row ahead inserts it before the others are deleted and inserted again
  (`prependLocalDocumentUpdate`, `storage/base/documents.ts`).

  **Out of view.** One principle: while a page is out of view, the reader shows none of other people's text from its
  drafts, whoever is asking. A page is out of view (`outOfView` in `rows.ts`) when the reader can show nothing of it:
  the catalog does not list it, and no current source projection of its database lists it as a Document. That is a page
  in the trash, a held row, and a row that is not held but cannot be read for now: the account's access is being checked
  again (then only a page of the account's own is offered: Access lost, above), the iPad signed in again or another restore generation came, and the row's database has not been fetched since;
  or its database now lists it as another page type. What its unsent rows hold cannot be shown in place, so the reader
  offers it with `documentReader.draft.forbidden`, Retry, Copy and Discard, by the two rules below. The sidebar's
  recovery list has editor typing all that time, and a draft as before: while the trash holds it, once it was refused,
  or after a restore, and not while its row merely cannot be read for now.

  **In view, but not to edit now.** A page the catalog lists, or a row its projection lists, is in view whatever else is
  true of it. While the account cannot edit it (it is locked, the server was restored, access is being checked again on a
  page of the account's own), its draft, refused or not, is offered by the same two rules, in a shared space and in the
  account's own: never the rows' bytes, and a plain-text buffer only as the typing recorded in it. The first rule is
  narrower there: the unsent rows must be readable on their own, without the draft's acknowledged rows, whose text the
  page itself shows. The same goes for a refused draft on a page that got formatted text, also when the refusal (a lock,
  say) comes before the catalog that explains it. Only reading changes: the rows, the buffer and every lock stay as they
  are, and a page that can be edited again shows its draft whole and sends it once. The buffer still shows whole on a
  page of the account's own while access is checked again, as that check cannot end access to it.

  **A draft out of view** shows as the person left it only when its unsent rows are known to hold nobody else's text;
  otherwise it shows what was typed into it, as an end of access would keep it (`endedAccessText`). Its rows' bytes can
  carry copies of other people's text, which Enter inside their line makes, and those never show.
  - Known: every insertion in the unsent rows is the person's own by the rule of `ownRowTexts` (`onlyOwnText` in
    `typed.ts`), and the rows can be read on their own, or on the draft's acknowledged rows when those are the person's
    own too (`ownDraftText`). A note made on this iPad that nobody else edited is known, so it shows as it was left,
    after any text recovered earlier. Words someone else typed inside a line of the person's are left out of it: "Do not
    call: Buy milk today", where they typed "Do not call: ", shows as "Buy milk today". "Someone else" is any client but
    this iPad's drafts: text the person typed on the web or on another iPad counts too, so a page also written there is
    mostly read by the next rule.
  - Otherwise the reader shows the typing each save recorded, joined. Known limit: that record can be old or incomplete.
    It keeps text a later save deleted, puts text typed in the middle at the end, and lacks what a save replaced when
    the change was ambiguous (`addedText`): "Call Anna at 5" changed to "Call Anton tomorrow" below someone else's line
    shows as "Call Anna at 5", and "Salary 4000", cut to "Salary " and continued as "Salary to discuss", as "Salary
    4000to discuss". The draft itself is unchanged, and once the row can be read again it shows, and is sent, whole.
    When nothing can be shown the text is empty and there is no Copy.
  - A note typed on build 11, whose saves recorded nothing, can lack its start or show empty. Every row carries the
    deletions made before it, so when the page's text had one by anyone else, the first save may be the one that made it
    to copy a line, and gives nothing (`trust` in `typed.ts`); the saves after it stand on the first and give their
    text. "Call Anna at 5 about the contract", typed in two saves below a line with a deleted letter, shows as "out the
    contract", and in one save as nothing. The missing part cannot be told from a copy, so it is not shown.
  - The reader says so. When something the person typed may not be in the text (`missing`, `draftTyping` in
    `access.ts`), its message ends with `documentReader.typedTextMissing`, in the same text, which VoiceOver reads as
    one element, and Discard's question adds `documentReader.confirmDiscardMissing`, as Discard deletes that part too.
    An empty text says it too, with Retry and Discard (a buffer has no Retry), so the person knows of typing the reader
    cannot show. It is said when, of the unsent saves,
    - one gave no text but inserted some: an ambiguous save, or a row of an earlier build that may be a copy. Also when
      it only moved a line, which looks the same;
    - one deleted text of someone else's (`deletesOthersText` in `typed.ts`). A letter typed over the same letter of
      theirs adds nothing to the page: "ask Anna" typed over a line of theirs that begins with "a" shows as "sk Anna",
      and the first save looks like one that deleted the rest of their line. Nothing tells the two apart, so it is also
      said when nothing is missing: after a word of theirs deleted, or Enter in the middle of their line, which deletes
      its end to move it. A letter lost without a word, beside a Discard that deletes everything, would be worse.
      Text already sent counts the same way, the person's own ("Meet at noon", sent and then changed to "Move it", shows
      as "ove it") or theirs that the person had moved, with Enter or by joining two of their lines;
    - one may have, where the rows cannot tell: each row carries every deletion made before it. That is so when a
      deletion by someone else reached the iPad between two unsent saves, and for the first unsent save after one, when
      it types right where they deleted, or deletes or moves the person's own text;
    - or when there is a plain-text buffer, whose saves are recorded together, unless its text is shown whole.

    It is never said of a draft shown as it was left, nor of a note that only adds text, or deletes only the person's
    own that was not sent, on a page nobody else deleted anything from; elsewhere only as the third point says.

    Known limit: on a page that also has someone else's text, a letter typed over the same letter is missing and nothing
    says so in three cases.
    - The new text contains what it replaces whole, so nothing was deleted: "folder and the keys" pasted over "folder"
      shows as " and the keys".
    - The first unsent save replaces part of their line and leaves a letter standing next to it: "00" pasted over "10" in
      "Call at 10:30" shows as "0".
    - The first unsent save takes away the end of their line, or whole lines, and puts its text elsewhere, within 400 ms
      of typing or in one paste. Its row holds the same bytes as a note typed below a line someone else had shortened.

    Only a mark stored with each save could tell, which needs a replica migration. The rule ends here: these cases go
    with the plain-text drafts when the editor replaces them. While this iPad's own request to trash the page waits, a
    refused draft used to show whole, other people's text included; it follows the same rule now, so those letters can be
    missing there too. Each is pinned in `hidden-draft.test.ts` as a "known limit".

    How often: in 600 random histories through the app's store (`hidden-draft.test.ts`, "the same three letters"), 108
    drafts lacked a letter the person had typed and their field still showed, and 6 of those said nothing. This is no
    real-life rate: both people type only the letters a, b and c there, so a letter meets the same one far more often
    than in a real text, and every save is one change at a random place, never a word typed letter by letter.
  - Two limits, as on `main`. Text in a field that is being typed in when the row becomes held stays whole, other
    people's lines included, while that save fails, until the page is opened again. And what a save brings back counts
    as typed: a word of someone else's line deleted and undone, or their line cut and pasted back.
  - A plain-text buffer (`recovery_text`, the whole text the person saw, other people's included) shows only as the text
    the draft records as typed into it, after its rows' typing (`shownBuffer`). Being out of view never cuts or drops
    the buffer or its bytes kept for the account export (`sync_detached_updates`): in view again, it shows whole,
    exactly as it was, with Copy and Discard.
  - A page in the trash is no exception, for the person who trashed it or for anyone else: the Trash list offers its
    title, Restore and Delete and opens no page, the catalog write that finds it there deletes its body
    (`purgePage`), and the server answers `404` for it. Someone without full access is not shown the page in the trash
    at all, so for them access ends (Trash, above).
  - While this iPad's own request to trash the page, a page above it or a row's database waits for its answer, the app
    shows the page no more, though the catalog still lists it (`trashRequested` in `rows.ts`). A draft the recovery list
    has for another reason (refused, or a buffer) then shows by the same rule, with its message, and as it was again if
    the request is refused. The text of a field that can still be edited is never shortened: a save would take what is
    left out for deleted. The app has no such field open for such a page.

  The buffer is reduced to the person's typing only when a fact ends the row's access (this iPad deletes it, a batch
  lists it as another page type, the scrub or signing out), as a catalog page's buffer is when its access ends
  (`endDraftAccess`): the typing recorded for it is kept as recovery text with its rows' typing, and the buffer and its
  bytes go. A buffer with no typing recorded (the person only deleted text, or an earlier build wrote it) gives nothing
  then, by the rule for an earlier build's buffer in "Rows written before migration 604" below, the rule a catalog
  page's buffer of build 11 ends by ("After the upgrade from build 11"). The price: while the row is held, the buffer
  stays on disk as it was, possibly with other people's lines; nothing shows it; `main` and v0.2.0 keep it too (they
  also keep the row's whole body, which the hold deletes); and it can last until Discard or signing out.

  Discard ends the draft and deletes its unsent rows, its buffer and the buffer's bytes in one write, which owes a log
  scrub, so they leave every file. Rows of the draft that were already sent are not unsent text and are not deleted by
  it: a row's go with what is left of its body, at its database's next batch or refusal (above). They can hold a copy
  of the end of someone else's line; nothing shows them.

  **Typing out of view.** Unsent editor rows of a page out of view are offered as such a draft is: the sidebar's
  recovery list has the page once (`hiddenTypingPages`), and the reader, in place of the editor, shows the typed text
  (`hiddenTyping`). The text is what an end of access would leave (`endedAccessText`): text recovered earlier, each
  editor row's typed text, and the draft's typing when the page has a draft too, each once and none of the rows' bytes.
  Nothing marks such a page: its unsent rows and what the iPad can show say it, so it is listed from the write that
  takes the page out of view, and also after a relaunch or an upgrade, and leaves the list in the write that brings it
  back. The sidebar refreshes on changes of `document_trash`; where a write changes the list without changing a row the
  replica reports (a batch that lists a row nothing held, a hold a trigger deletes), the write says so (`relistTyping`).
  A row's typing is offered the same way while this iPad's own request to trash its database, or a page above it, waits
  (`trashRequested`): the app shows the database no more, though the catalog lists it until it answers. If the request
  is refused the list lets go of it. The sender still sends such rows, as the server still takes them. In view again,
  the rows are sent once and the editor shows them in place; ended by a fact, the same text is recovery text, offered in
  the same places. Retry sends nothing while the page is out of view. Discard deletes the rows, the recovery text, the
  head's block and a held row's hold in one write, which owes a log scrub, as the rows can carry copies of other
  people's text; nothing is sent or offered afterwards, whatever is restored. A page of the catalog's own in the trash
  keeps its hold until the catalog's purge of the page. Its question is the editor's
  (`mobileDocumentEditor.confirmDiscard`, by `edits` in `DraftRead`), as the rows can hold more than the typing shown:
  an image, formatting, a deletion. When what the iPad stored of the page goes too (Discard is final, below), the
  question says so, as the editor's does (`mobileDocumentEditor.confirmDiscardServer`). Rows that typed nothing
  (formatting, deletions, moves) are not listed, as an end of access leaves nothing of them; they stay with the page.
  While a recovery of the account is pending the reader offers none of it, as for a draft; the account recovery export
  has it.

  **Discard is final.** Nothing Discard deleted is sent afterwards, whichever Discard it was: the editor's
  (`discardEdits`) or the recovery list's (`discard`). A request that has already left cannot be called back, and one
  case is left to fix, a repair the sender writes just after Discard ([Not yet supported](#not-yet-supported)). A row
  that gives back what the server lost (`document_edits.server`) is a second copy: the first is in what the iPad stored
  of the page, the downloaded body or rows the server took, and the next editing session would find it there and not on
  the server, and send it again (`restoreLost`): at its first read, or, when only the body holds it, with the next
  change on the server, showing it until then. So when such rows are among those deleted, the same write deletes that
  copy too (`dropStoredPage`): the snapshot, the acknowledged rows, the downloaded body with its attachments and search
  entries, and the page's head, so that an open session builds itself again (`headHeld`) and nothing of the old build is
  stored. The page is then downloaded again, as the server has it; a download asked for before Discard is refused
  (`grant_epoch`), as the server can have answered it before the loss. The same goes when no row gives anything back but
  the stored copy holds some of what the person's own rows do (`discardsStoredPage`): typing the server took though its
  answer never came, or a deletion someone else made as well. If the server lost it since, the person's own row carries
  it already and no other is written (`held`), so nothing tells of the loss. Otherwise the body stays. The question
  names the lost text whenever the stored copy goes. Every Discard owes a log scrub. The search index's older segments
  are rewritten a moment later, by the download queue (`finishSearchPurges`).

  **Text the server lost, out of view.** When nothing the person typed is unsent and some rows give back text the server
  lost (`givesBackText`), the iPad can hold the only copy of it. The page is then listed as well, in the same writes,
  and the reader says that the iPad has such text and tries to send it back if the page returns
  (`documentReader.serverLostText`, after the sentence for a page that is gone). Only a held page is listed: until then
  it may only be out of view for now. That text can be anyone's: the reader's answer (`DraftRead`, `text: ""` with
  `server`) does not carry it, and there is no field, Copy or Retry. Discard asks first, then deletes every unsent row
  of the page, changes of the person's that typed nothing among them, as above and with the same log scrub; nothing of
  it is sent afterwards. Left alone, the rows are sent once the page can be read again. They go by themselves, unsent,
  as any such row does when access ends: this iPad deletes the row for good, the catalog's trash no longer has the page,
  a batch or catalog lists it as another page type, or the account signs out, which asks first. A database row deleted
  for good on the web stays listed until Discard or signing out, as its typing would. The sentence must hold for each
  page listed, so two kinds of row alone do not list one: a row that adds no text (a deletion, formatting), and one from
  before the server was restored from a backup, which is never sent (`reconcileDocumentRows`) and goes when the page is
  back. Where it can still say too much, and what a page that never shows in the trash loses unasked, is under [Not yet
  supported](#not-yet-supported).

  Tests: `hidden-draft.test.ts` (drafts, with random histories in which two people type different letters),
  `row-hold-typing.test.ts` (held rows), `hidden-typing.test.ts` (the trash, and rows that are not held),
  `locked-typing.test.ts` (the same in a shared space, once access to it ends), `lost-text-discard.test.ts` (text the
  server lost, found by the editor's own session and discarded), `discard-final.test.ts` (both Discards, with the
  editor's own session before and after), `discard-final-own.test.ts` (the person's own edits that the stored copy holds
  too), `discard-late-body.test.ts` (a download under way) and `stored-copy-costs.test.ts` (what a final Discard costs).

  Recovery text of a row shows like any page's: in the sidebar's recovery list, and in the reader with Copy and Discard,
  as `documentReader.draft.gone` while the row is out of view and with the reason for a page that is still there when it
  can be read; the account recovery export offers it too. The row itself is not shown below the text, unlike a page the
  catalog lists: `AppShell` shows a row of the recovery list only as its text, and says nothing below it.
  On a restore generation, the catalog's write deletes the downloaded body, snapshot, search entries and acknowledged
  and remote rows of every page the previous catalog did not list that holds any (`endRowBodyGeneration`), as its
  purge does for the catalog's own pages, and keeps unsent rows for reconciliation.
- **Recovery text.** A page's recovery update is its row of `sync_detached_updates` with operation ID `recovered-text`:
  a fresh Yjs document whose plain paragraphs hold the recovered rows' typed text, joined in sequence order as merging
  joins it. Text recovered later for the same page follows on a new line; rows recovered whole give text that never
  starts with an empty line, though the line breaks between rows stay. Typing a strict round moves out of its rows is
  added as it was typed, a leading line break included, each character once. Rows that typed nothing (formatting,
  deletions, moves) leave no text. The sidebar's recovery list includes these pages, and the reader shows the text with
  Copy and Discard and no Retry: `documentReader.draft.gone` when the page is out of view (above). Otherwise the page
  shows below the text (a database row the catalog does not list does not), which says `documentReader.draft.ended` when
  the draft of a page created on this iPad records that access ended (`access_ended`, set when an access end kept text
  and cleared by Discard), and `documentReader.draft.dependencies` otherwise: for editor rows, editor rows recovered on
  a page whose draft retired normally included, and for a draft whose rows could not be placed after signing in again.
  The account recovery export offers the same: each page's unsent editor and draft rows as one update with operation ID
  `unsent-text` that holds only their typed text, and the recovery update as stored. No other row is exported as bytes.
  When a damaged replica's `document_edits`, `document_draft_edits` or `document_drafts` cannot be read in full, the
  export lists it as unreadable; a row whose typed text was lost gives the text it inserted if it changed nobody else's
  text, as a draft row written before migration 604 does (see [Drafts made on the iPad](#drafts-made-on-the-ipad)), and
  nothing otherwise. Without a readable `document_drafts`, no row set aside in `sync_detached_updates` gives text, since
  any of them could be a plain-text buffer. A replica whose migration ledger shows it never applied migration 602 has no
  journal, and nothing of it is unreadable. The storage layer itself counts the recovery update as unsent work
  (`hasPendingRows` in `storage/recovery.ts`), as it counts unsent Document rows, whatever the features registered, so
  it never deletes a replica that holds either without the person's choice. A replica opened with a migration list that
  lacks the sync feature holds none. The quarantine salvage reads the recovery updates too.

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
typed text. A row that carries server state of the old generation (what the server lost, or the sender's repair) is
deleted, not placed: the restore went back from that state. The session then reopens. A new catalog session for the
same account, after signing in again, is reconciled the same way, except that the base also holds the acknowledged and
remote rows, which stay (see Restore reconciliation under As built). A database row's Document body is treated the
same: the catalog's write that shows the new generation deletes its old acknowledged and remote rows, and the sender
reconciles its unsent rows.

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
database row's Document body ends the same way when its database leaves the catalog, the row leaves its database's
projection or the projection is refused, and a trashed row is held like a trashed page. The write-ahead log is then
truncated, so no file keeps the text either (see As built).

### Kill, relaunch and lost replies

After a kill, the session rebuilds the editing document from the body and the journal. Dispatched rows are sent again
with the same IDs and bytes, and the server answers a replay with the saved outcome; undispatched rows may be merged
first. A lost reply is the same case without the relaunch. A replica restored from a device backup stays read-only
until the account is reconciled.

### The session as built

`session.ts` and `remote.ts` implement the sections above for catalog pages and drafts. Nothing mounts them yet: no
screen, `DocumentEditor.tsx` or gate uses them, and `sync/native.ts` does not create them.

- **API.** `new DocumentSessions(options)` per account slot holds one `DocumentSession` per page; `open(pageId, send)`
  returns a pane (`receive`, `snapshot`, `close`), and every pane of a page shares its session, its `EditingContext`
  and one controller per pane. The last pane closing ends the session: it releases the download hold, stops watching
  access, and flushes the sender once the journal has settled. `resume()` probes at once (connection or foreground
  returned); `destroy()` closes every session. A session's `state` is `loading`, `waiting` (no body yet),
  `reconciling` (rows of another catalog session or generation wait for the sender), `unsupported` (a page
  or row that is no Document, or one the server refused as no Document in the catalog the iPad still
  holds), `ended`, `closed` or `open` with a `readOnly` reason, the first of `restored`, `failed`, a sender block other
  than the clock wait, `incomplete`, `too-large` and `not-writable` that holds. A block shows before `incomplete`:
  rows the server refused can be what leaves the document incomplete, and only the block's Retry or Discard ends it.
- **Opening.** The body and the rows are read in one write, through the same `readableDocument` condition as
  `queue.readDocument` (body of the catalog's generation, page a Document) rather than through the queue, so that the
  body and the rows belong together; the same write adds the page's head if there is none (see the next bullets). A
  replica restored from a device backup is only read. The load first waits for every row the previous build queued.
  Each build makes a new `Y.Doc` with a fresh client ID. Pending structs or deletions after loading open the page
  read-only (`incomplete`) and fetch a full snapshot; a body over 4 MiB opens read-only (`too-large`) and is never
  probed. The session holds the page in the download queue (`DownloadQueue.holdForEditing`) for as long as it is open.
- **Set-aside rows.** A stored row the server took (a remote row, an acknowledged local one) can build on text no copy
  holds: the server lost that text, and the iPad's body went with the trash's hold or was replaced by a newer one while
  the session could not compare the two. When such rows are all that is pending (`setAside` in `moves.ts`: the body and
  every unsent row are applied whole), the page need not wait for them. It opens as `incomplete` and takes edits once
  one read of the server's state is stored and applied, since that read can bring the missing text. Offline it stays
  read-only until then.
  - **What is left out, and what is not.** Only what has no place is left out: an insertion next to or inside text no
    copy holds, a deletion of such text, and what the same device wrote after either in that row. The rest of the row is
    applied, and it need not be whole. Text moved into a lost paragraph is a deletion where it was and an insertion
    where it went, in one row (Enter, a join, the browser's cut and paste) or two: the deletion applies, the insertion
    waits, and the page does not show the text. Sent alone, that deletion would take the text from everyone.
  - **Read-only while a move may be torn** (`torn`). As long as rows are set aside and the stored copy deletes anything
    the server's state does not, the page stays `incomplete` and the session sends nothing the server lost. What a
    set-aside row deletes of the iPad's unsent typing counts too: the server can have taken that typing without its
    reply arriving, and a browser can have moved it since. This is decided in the turn that applies a server state,
    before anything else can run, and again at each read; when a newer body lets a waiting row delete something, the
    page is read-only until the next read compares that with the server, and a reply older than that body does not
    settle it: the session reads once more. The page takes edits once the rows have their place, or the server has
    deleted the same text. The rule cannot tell a torn move from a plain deletion the server lost next to an unrelated
    set-aside row: the page then stays read-only too, as every page with such a row did before rows were set aside.
  - **What is sent while rows wait.** On a page that takes edits, what the server lost besides those rows goes as lost
    state, without the deletions of text the server holds. It has them all when the row is written, or the page would be
    read-only, but it can lose one before the row leaves, and the row would then send it without the insertion that
    waits. The sender's repair follows the same rule (Missing dependencies under [As built](#as-built)). With the editor
    closed the sender does not repair the iPad's own moves on such a page.
  - **Typing from before.** The page can open, or become read-only, with typing unsent. While it is `incomplete`,
    whatever waits, the session still takes the read the sender needs after a strict refusal (`moveRepair`), so that
    this typing gets its place or becomes recovery text. It also repairs this iPad's moves against that read, as on a
    page that takes edits (`read` in `repairMoves`), but for the copies it leaves (below): typing a browser moved stays
    with its text, and a browser's words in a line the person joined are kept. The same goes for a read before a send
    that is the first to find half of a move. With rows not read yet (`unread`) the page still takes edits only after a
    read of its own; otherwise it takes them once nothing waits any more, and the sender's read can bring what was
    missing as any other read can. A read of the page's own repairs nothing while the page is `incomplete`.
  - **What it repairs against** is the sender's read alone, not all the server is known to have held (`known`). That can
    hold a deletion the server lost again, and the person's copy of that text, not sent yet, can then be the only one
    that shows: a repair that takes the text for deleted would delete the copy as well. For the same reason nothing is
    repaired while the server's own state waits for text the iPad has not got either: it can hold the deletion of a move
    and not its insertion yet, and it refuses every send until then (`document_dependencies_missing`).
  - **What it leaves** on such a page is the iPad's own copy of a text that another device moved or deleted, and a line
    put back that another device deleted (`settle: false` in `MoveTracker.repair`). A page deletes that copy because it
    notices when the server loses the other one, and sends it back (`restoreLost`). A page that waits, or that has no
    `known`, does not: the text would be gone from every device. A page that opened incomplete is built again once it is
    whole (step 5 under [Storing a read](#storing-a-read)), and is then like any other. Only these deletions are left
    out, and not where the repair itself wrote the whole text again (`writtenAgain`): that text is the iPad's own. All
    else is decided as on any page, also while a move may be torn, where every reply looks as if the server had lost
    something: what another device wrote into text the iPad moved is copied, typing another device moved follows its
    text, and the copies whose text may show nowhere else are noted (`unseenCopies` and `keptCopies` under [Edits that
    move text](#edits-that-move-text)), so that no later repair deletes them.
  - **What shows twice for it.** A line that the person and a browser both joined is on the page twice from that read
    on, where a page that does not wait shows it once. What becomes of the iPad's copy:
    - The page is whole, and stays open, before the row leaves: the next repair deletes the copy, unless it is one of
      those noted.
    - The row leaves before that: the server has the line twice, and so has everyone, until somebody deletes one of
      them. No repair takes a copy back that the server holds. That is what happens when the request after the read
      works, and on a page that never becomes whole. `main` ends in the same way there, and unless a move may be torn it
      also loses refused typing that is recovery text here.
    - Not when the person joined it to the line above and that one further up, and the browser made only the first of
      the two joins. The browser's copy is then in a line that the person's row deletes. The repair writes it again
      where the person's text went, and the person's first copy goes: the line shows once, also on the server. It shows
      twice when the line has fewer than four characters, when the repair wrote only a part of it, when it wrote it
      into another line than the person's copy is in (a browser that has not read that line can delete it), or when the
      browser's line was not written in one go: a part of it typed again, or by someone else.
    - The page is closed or the app killed before the row leaves: the same, also when the page opens whole, but once
      where the person joined it further up. `main` shows a single join once then only where a change has no place, and
      only while the page has not read the browser's change by itself. An open page looks every ten seconds, and after
      that `main` shows it twice as well, also where the person joined it further up ([Not yet
      supported](#not-yet-supported), "A page that waits, opened again before its row leaves").
    - The page opened with something waiting, and what it waited for has come: the line shows once, however the page is
      left.
    - Access to the page ends first: nothing is sent, and the server has the line once.

    What becomes of the copy is pinned in `waiting-page.test.ts`, and counted in a walk of the tracker alone ([The loss
    walks](#the-loss-walks)).
  - **What the server can lack for it.** The person joined a line to the one above, a browser joined that one further
    up, and another browser joined the person's line to the one below. The sender has read all that when the server
    loses the last of the three. The line then shows on the iPad and nowhere else, until the page is opened again
    there: that sends it back, once. The repair had given up following the person's copy, because the server showed the
    text it was made from as deleted. In 240 cases built around this, `main` keeps the line on the server in 10 where
    this does not, and in 26 it has lost the line for good where the server has it here. Giving up later was tried: the
    line then came back twice in 10 of 20 cases.
  - **When it does not run**: when the page took other server state while the read was under way. That can be newer, and
    words a browser deleted or moved since would come back from the older one. After a strict refusal the sender's next
    round reads again. A page with `known` that takes edits is repaired against that instead. Nor does it run on a page
    that is view-only as well, which `incomplete` hides.
  - **What that read costs.** Until it works the page's rows wait, those the server would take too. The server does not
    answer a page over 4 MiB whole, so there they wait until the page is smaller, and the person is told (Edits that
    wait for a smaller page under [The screen](#the-screen)). While a move may be torn, each of the sender's reads makes
    the page's next poll read once more. The rest `main` does on a page it has read, and here it can also happen before
    the first read:
    - When the page's own read is answered first and arrives last, what a browser wrote between the two looks lost and
      goes to the server once more, as lost state. The server holds it already, and nothing changes.
    - When the sender's read is answered first and arrives last, it lacks what was deleted since, which looks like half
      of a move: the page is read-only again until its next poll, which reads once more.
    - When the page is closed and opened again during the sender's read, it is built without that read and shows typing
      that is recovery text by then, until its next read that works.
  - **Tried again** (`placeAside`) each time server state is applied: a row that has its place back shows. What a row
    adds, whole or in part, counts as state the iPad knew the server held, so the next read compares it, and what the
    server lacks is sent as lost state (Server loss, below).
  - **How long they stay.** The rows stay in the replica and every build sets them aside again. Nothing deletes one on a
    guess; it ends when a downloaded body covers it (Body refresh, below), or with the page's other server rows: a new
    restore generation, the end of access, the trash (a database row's too), signing out. While unsent typing waits as
    well, the page stays `incomplete` until the sender has placed it (Missing dependencies).
- **Recording.** The session journals exactly what `EditingContext.onUpdate` releases, never the `Y.Doc`'s own events:
  held updates are never journaled, and releases with the session's remote origin are skipped because they were stored
  before they were applied. The controller reports which model edits of a batch it applied and which updates each
  released (`ControllerOptions.attempted`); each such member's updates are merged and carry the text it typed. The
  members of a batch go into rows in order, as many to a row as fit in the journal's 128 KiB limit (`rowsOf`): a row
  is cut only between members, a member is never split, and its typed text goes with the row that holds it. A batch
  under 128 KiB (every keystroke, and the first keystroke's edit with its metadata stamp) is one row, as before; two
  pastes of 70 KiB that Swift sends in one batch are two rows. One member over 128 KiB cannot happen: the controller
  refuses an edit whose updates add up to more than 96 KiB (`UPDATE_LIMIT` in `context.ts`). A batch is therefore sent, or becomes
  recovery text, member by member: with a row per update and the text on the first, a paste whose first row could be
  placed after a restore and whose next could not reached the server without its second line, and that line was not
  in the recovery text either. Rows are queued in the turn they are released, so they commit in release order, and the
  display does not wait for the commit. The journal commits the first queued row in a write of its own and the rows
  queued meanwhile in the next, so a kill can fall between the rows of one batch: the earlier members are committed
  and sent, the later ones are gone, as a keystroke shown but not committed is. A member is never half stored.
- **A write that fails** breaks the session's chain: every row queued behind it is refused too, the controllers refuse
  edits in the same microtask (read-only `failed`), and the session rebuilds from the replica. No committed row can
  follow a lost one; what was shown but not committed is gone, as after a kill. `retry()` reopens editable. Each row is
  admitted inside its write (`journal.queue(entry, admit)`; a read and its repair go in as one group,
  `journal.queueRead`, [Storing a read](#storing-a-read)): once the catalog no
  longer shows the page as a Document, or the page's head is gone, the row and every later one are refused, so nothing
  typed after access ended is stored. Such text is not recovered: it was never committed. **A refused row** breaks
  the chain the same way, but the session does not turn `failed`: whatever reaches it first, the refusal or the
  session's own read of the purge, it rebuilds from the replica, which then shows the page `ended`, `unsupported`,
  `waiting` or open again. `failed` is only for a write that failed, which `retry()` answers. A write that holds a
  read's group or a repair is tried once more first, with the rows behind it. When it fails again with a read's group
  and no typing behind it, the session rebuilds editable instead: only server state was lost, which the next read brings again. Meanwhile the
  page's rows wait ([Storing a read](#storing-a-read), step 5).
- **The head marks what a build stands on.** Every write that turns a page's rows into recovery text, renumbers
  them or deletes rows the editing document built on deletes its head in the same commit: access ending
  (`endDocumentAccess`), which the sender also runs on `409 unsupported_page_type` while the catalog still lists the
  page as a Document, restore reconciliation, and the third refusal for missing dependencies when it recovers or
  deletes rows (`recoverUnplaceableRows`). The
  editing document still holds what those rows added, and the server never received it, so a row built on it could
  never be sent (`document_dependencies_missing` until it blocks). The session therefore writes nothing once the head
  is gone: rows are refused, server state is not stored (a snapshot that arrives afterwards would otherwise write the
  head again), and the session rebuilds from the replica as soon as it sees the head missing. A keystroke in the
  moment between that write and the rebuild is refused, as after access ends. The load waits for the previous build's
  queued rows so that the head it writes never admits one of them, even when the journal is busy with another page.
- **Server changes.** `DocumentPoller` probes every open page with the changes route, up to 64 per request and per
  generation, on open, every 10 seconds after the previous probe left, and at once on `resume()`; only while
  `active()` (online and in the foreground). A changed page fetches a snapshot difference with its state vector, or a
  full snapshot when the vector exceeds 4 KiB. A pull belongs to the build that started it: a rebuilt document never
  joins or applies an earlier build's pull, whose difference was taken against the earlier document, and starts its
  own. The reply is applied with `SESSION_REMOTE_ORIGIN`, outside any transaction, and repaired against; then one
  write stores what it adds as a remote row, if it adds anything, advances the head and stores the repair, in that
  order ([Storing a read](#storing-a-read)). A full snapshot is stored as `Y.diffUpdate` against
  the editing document's state vector when the reply arrives (the delete set stays whole), so a page with a wide state vector stores the
  change, not the whole state, at every changed probe: an earlier version stored about 254 KB for each 5-character
  paragraph the browser added. The write happens only while the catalog still shows the session's catalog session
  and generation, the page is a Document, its head exists and no editor row of another session or generation waits: a
  reply that arrives after a restore generation stores nothing.
- **Own sends.** The update route's reply carries a revision but no sequence, and the changes route compares
  sequences, so after the sender's rows are acknowledged the session's head is behind the server and every probe
  would report the page changed. Instead, a page whose acknowledged rows are newer than its last pull, or whose
  rows on top of the body were never compared with the server (after a build or a body refresh), is pending: the next
  poll fetches its snapshot difference directly, without a changes probe, and that pull brings the head up to date.
  A pending page therefore costs what an unchanged one does, one request per 10 seconds, and an earlier version's
  extra snapshot after every own send is gone.
- **Live reads.** `DocumentSession.readSoon` hands the page to `DocumentPoller.ask`, which reads it a quarter of a second
  after the first change of a quiet time, and at most every 6.7 seconds while changes go on, however many pages others
  type on (the page that waited longest goes first). It asks for the snapshot at once, without a probe: the
  snapshot has text the server has not saved yet, for which the sequence the changes route compares does not move. A
  change the editing document already holds, as the room sends back every edit of the iPad's own, asks for nothing. A
  page read this way less than 10 seconds ago is not probed too, unless the read failed; so a page others type on costs
  nine requests a minute, of the session's ten, and one that is quiet costs its six probes as before. The read view of
  a page the person cannot edit is read in the same turn and the same share (`DocumentEditing.joinReader`, which has the
  download queue fetch the body again: `DownloadQueue.readAgain`). What is asked for while the app is not active waits.
- **Budget.** Sessions draw from the account's `DocumentRequestBudget` under `SESSION_REQUESTS` and keep to 10
  requests a minute of their own; those do not count against the sender's 20. Each request waits until both its share
  and the account's 30 allow it, counts as it leaves, and is refused at dispatch if another took the last place
  meanwhile. A `429` makes every session request wait for `Retry-After`; a terminal refusal stops probing until the
  next `resume()`. An open page costs one request every 10 seconds, whether it changes or not and whether the person
  types or not: while typing, 20 requests in 3 minutes against the sender's 60 sends, which keep the pace they keep
  with no page open (`session.test.ts`, "request cost"). Within this contract the request after an own send cannot be
  saved: the iPad must learn the sequence its rows reached. Saving it needs the update reply to carry the head's
  sequence before and after the batch, or the changes route to accept a revision; neither is in the contract.
- **Body refresh.** The queue stores a newer body through the session, which applies what its state vector lacks in the
  same write ([A body stored under an open page](#a-body-stored-under-an-open-page)), then deletes the remote and
  acknowledged local rows the body covers: applied in sequence order to a document built from the body,
  a covered row changes nothing and leaves nothing pending. A row that leaves something pending is kept, since the body
  does not hold it, and the rows after it are tried without it. A page created on this iPad keeps its rows, which the
  drafts' lifecycle uses, and a replica restored from a device backup changes nothing. While a hold lasts the download
  queue checks the page for nothing newer, whatever made it due (the routine refresh, a journal write, a reconnect):
  the session probes it. Releasing the last hold makes the refresh due at once, so the body catches up if a pin or a
  reader still selects the page, and otherwise when a reader next opens it. Meanwhile the next reader view must not show older text than the editor just
  showed, so `queue.readDocument` reads the page through `readShownDocument` (`shown.ts`), which follows one rule:
  - A page with no editor rows reads as its body alone, with the body's version, exactly as before the editor. Editor
    rows are unsent local rows with a `document_edits` row of the catalog's session and restore generation; only the
    session writes them. Rows of a page created on this iPad (drafts, which `LocalDocument` shows itself, and which
    the server may refuse) have no `document_edits` row, and a database row's body has none because the session
    refuses it, so every page a build without the editor can hold reads exactly as it did.
  - A page with editor rows reads as what the editing session builds from: the body with every row of the page
    applied in sequence order, editor rows, draft rows of a page created on this iPad, remote rows and acknowledged
    local rows alike. Each row that throws or leaves something pending is left out. A page that also has a
    `document_edits` row of another session or generation reads as its body alone: the session is reconciling, and
    its rows wait for that.
  - `version` stays the body's, so card previews, `previewAvailable` and `canPreview` compare what they compared
    before. A separate display key, `shown` (the body's version and a 128-bit digest of the rows' IDs), names what is
    shown, and the parsed-block caches (`loadDocument`, Home, plugin documents) and the reader's remount key use it.
  - The queue keeps the layered result of the last eight pages, under the exact list of their rows' IDs; a read whose
    rows did not change reads their IDs and applies nothing. It drops a page's entry when the page's rows, body or
    access change, and every entry when it stops (sign-out), so it holds no text the replica no longer holds; a read
    that began before a drop stores nothing. With 5,000 editor rows the first read takes about 30 ms and a cached one
    about 4 ms (`shown.test.ts`, `NIBLOFT_SESSION_MEASURE=1`).

  Once the server has acknowledged the last editor row, the reader shows the body alone again until the body refresh
  brings it up to date: releasing the last hold makes that refresh due at once, but until it lands a reader can show
  older text than the editor did.
- **Server loss.** The server builds each state from the previous one within a restore generation, so its state only
  grows. If a snapshot lacks something the iPad already knew the server held (the body, the acknowledged rows, the
  snapshots it applied and the newer bodies the download queue gave it: items by state vector, deletions by delete set),
  the server lost it. A row of the iPad's own counts from the first read that leaves after the server took it (`taken`):
  the server can lose just that request, and a reply already on its way may not hold it yet. What the server lost is for
  example browser typing in a live room that stopped before it saved. The editing document still has it and treats it
  like any replica's own state: the session journals what the server lacks, from what the replica stored, as a local row
  with no typed text, and the sender sends it once like any row, except while a move may be torn (Set-aside rows,
  above). A newer body can replace one that held the lost part before the session's next pull: the session keeps a
  replaced body that the newer one does not cover in memory and counts it as stored for the rest of the build, since the
  server can get that part back from another replica and lose it again, and it makes the next probe fetch a snapshot to
  compare even though the newer body moved its sequence. When the server holds that part again (another replica sent it
  back), the pull stores it as a remote row ahead of its own row, in the same write (`regained`, called from `fetch`): a
  pull asks only for what the editing document lacks, and the editing document still shows the replaced body, so without
  that the replica's copy would lack server state the iPad shows until a relaunch, and the next loss, repair or
  reconciliation would be measured against the incomplete copy. It goes first because the pull's row can delete items of
  it, and a row that deletes items the stored copy lacks waits at its place, so the reader, which layers the unsent rows
  on the stored copy in order, would show text the browser deleted. One write keeps both rows or neither. It is stored
  once the server's snapshot holds all that the replaced bodies add beyond the copy: while the server still lacks part
  of it, that part is the lost-state row's, and once that row is acknowledged a later pull stores the rest. If access
  ends before it is sent, the row is deleted with the other editor rows and adds nothing to the recovery text, which
  holds only what the person typed; the text the server lost is then gone from the iPad too. Each rebuild compares
  again, so a reopened pane, or a launch after a kill between journaling the row and sending it, finds the same loss; it
  journals nothing while the unsent local rows already hold the missing part (items by their ID ranges, deletions by the
  server's delete set merged with the rows'), so the row is stored once however often the page reopens while sends fail.
  A missing part over 128 KiB is not sent (see [Not yet supported](#not-yet-supported)). No contract change was needed.
  Until the iPad learns of the loss, rows it sends can depend on the lost items, and `document_dependencies_missing`
  with the sender's repair covers that; a row typed into the lost text before the loss was found is journaled ahead of
  the row that restores it, and that refusal moves the restoring row ahead (see Missing dependencies under [As
  built](#as-built)). The row, like the sender's repair, is marked as server state (`document_edits.server`, migration
  605) for as long as it exists: merging never joins it with the person's rows, and renumbering, dispatching and a kill
  keep the mark. Within its restore generation it is sent once. Across a restore it is deleted unsent (see Restore
  reconciliation under [As built](#as-built)): the server keeps what the restore gave it, and the iPad never brings back
  text or deletions from before. After signing in again it gets a new ID and the new session and is sent once, with the
  editor open or closed (Restore reconciliation). An open editor finds it unsent and journals nothing more. When the
  server got the text back meanwhile, the one request changes nothing there; when the rows are placed on the server's
  own copy and that holds it, it is deleted and not sent.
- **Access and generation.** The session watches its page with `DocumentDrafts.watchAccess`. When access ends it
  closes and destroys its document at once and reloads: the purge has turned the rows into recovery text, so the
  state becomes `ended`. A new restore generation or catalog session closes the document the same way; the state is
  `reconciling` until the sender has reconciled the rows, then `waiting` until the new generation's body is
  downloaded, then `open`. A replica restored from a device backup opens read-only (`restored`), stores nothing and is
  not probed.
- **Repair.** The session supplies the sender's repair for `document_dependencies_missing` from what the replica stored:
  the readable body, when there is one, and the acknowledged and remote rows, less what the server's snapshot and the
  page's dispatched server-state rows hold (the sender passes both as the snapshot), as far as it integrates on them; a
  stored part that cannot be read adds nothing. With no editor open the sender computes the same from the replica, with
  the same function (`storedBeyond`), so whether the editor is open changes only what the session adds: the bodies the
  build replaced (`replaced`). Those can hold the last copy of text the server lost; with them, every round journals
  that text, and the third refusal never turns the typing into recovery text and rebuilds the session, dropping them,
  while they hold text the server lacks. The repair does not read the unsent rows: in the repair's write the sender
  deletes the server-state rows never dispatched that the snapshot and the repair hold and moves the others ahead of the
  person's rows, so what the server lost goes once and ahead of the typing that builds on it, also when only a replaced
  body held it.
- **Replaced bodies and the end of a build.** The bodies a build replaced (`replaced`) live in its memory and go when
  the build ends; while one holds text the server lacks, nothing else on the iPad may hold it. What ends a build, and
  why each is right: the third refusal's recovery deletes the head and rebuilds, but it runs only in a round whose
  repair, those bodies included, added nothing, so they hold nothing beyond the server and the dispatched server-state
  rows. Retry clears the block and keeps the head, and the build with it. Discard deletes the unsent rows. When it takes
  what the iPad stored of the page too (`discardsStoredPage`), it deletes the head, so the build ends and its bodies go:
  the person was asked, and nothing brings that text back (Discard is final, under [As built](#as-built)). Otherwise it
  keeps the head, and the screen builds the session again (`session.retry()`): no row gave anything back, so the bodies
  held nothing the iPad was sending. Access ending deletes the head and the rows: nothing can be sent to the page any
  more, and the person typed none of that text. Reconciliation after a restore deletes the head too: the bodies are
  server state of the old generation, which the restore replaced, and a loss in the new generation sends only what it
  lost. Signing in again, closing the editor, a relaunch, and the reload after a failed journal write end the build too,
  and with it what only its bodies held (see [Not yet supported](#not-yet-supported)).
- **Refused as no Document.** After `409 unsupported_page_type` the sender ends access for the page's editor rows,
  asks for a catalog refresh and records the catalog watermark it was refused in (`sender.unsupportedIn`). While the
  iPad still holds that catalog, the session opens the page `unsupported`, with no document and no edits, so nothing
  typed in between is accepted only to be refused again. A newer catalog decides: it lists the page as something else
  (access has ended) or as a Document again, and then the page opens editable. Any newer catalog watermark ends the
  record, also one that changed nothing for this page, and the record lives in the sender's memory: after a relaunch
  or a newer catalog the page can take edits once more until the server refuses them again, and those become recovery
  text in the same way. That costs one refused request each time, never a loop, because each refusal records the
  watermark again.
- **A row the catalog does not list itself.** Most rows are on the iPad through their database alone. Their body opens
  and is sent like any page's: `readPageAccess` (`pageAccess.ts`) reads what the account may do with it from the
  catalog's frame of the page and, where there is none, from the database's: its role there, and the row's type in the
  source projection. The session, the sender and every save ask it in their own transaction, so a row its projection
  drops takes no more rows, and what was unsent is held (`rows.ts`). Whoever may not edit the database keeps the read
  view.
- **Not covered.** A draft the catalog does not list yet ends at once, because `watchAccess` ends an unlisted page; editing a new
  draft before the catalog lists it needs `watchAccess` to accept a draft of the current catalog session and
  generation.
- **Limits of the model, not the session.** Two of the model's edits replace text instead of adding to it, and Yjs
  keeps whatever another device adds to the replaced part on the deleted copy:
  - The model can delete a paragraph's text nodes and write their text into a new one, for example when concurrent
    typing on two devices left a paragraph with two text nodes. Text that another device types into one of the old
    nodes, on a copy that does not have that change yet, stays inside the deleted node: it shows nowhere and is not
    recovery text. A known fault of the model, not yet cured (see
    [Not yet supported](#not-yet-supported)).
  - Enter, or a paste with a line break, moves a paragraph's tail by deleting it and inserting a copy into the new
    paragraph. A mark or paragraph attribute that another editor adds to that text at the same time stays on the
    deleted text: the words survive in the copy, their formatting does not.

  Online the window is the time until the next probe (10 seconds) plus the send; a page edited offline on an old body,
  or across a restore, can have a much longer one. The session journals and sends exactly what the model releases, so
  its random test allows both, narrowly, and counts them. A token is allowed to be on the server but deleted
  (`rewritten`) only when the first update that deleted it, or a text node or paragraph it sits in, came from an iPad
  that had not stored the token when it journaled that deletion. The same rule covers an ordinary concurrent deletion:
  undoing Enter deletes the paragraph the Enter made, and text another device typed into that paragraph meanwhile
  goes with it, as it does when a paragraph is deleted on the web. A web mark or attribute is allowed to be gone only
  when every item that carried it is deleted on the server (`carriedAway`). See [Tests](#tests-of-the-session) for
  the counts.

- **What the session needs from `reconcileDocumentRows`.** When any row of a page belongs to an earlier session or
  generation, it deletes every acknowledged and remote row of the page and its head, rows of the current target
  included. The session never stores a remote row while such rows wait (see Server changes), so it does not depend on
  that; a fix that deletes only the earlier target's rows would need rows to carry their generation, and the session
  would then stay correct unchanged.
- **Sender scheduling.** An edit during a wait (clock refusal, back-off, write budget) never starts a pass before the
  wait ends, and a page whose rows are gone is forgotten by the next pass, so a session that ends with a send
  scheduled leaves the sender idle.

#### Notes for the editor screen

The next slice mounts the session in a screen. What the screen has to handle:

- **A state change clears the view.** When the session closes its document (access ends, a new generation or catalog
  session, the head goes, a write fails or is refused), it tears its controllers down and sends the panes nothing.
  The screen must clear what it shows on every state change away from `open`, and take the snapshot the pane sends
  when the session opens again.
- **Read-only reasons and what ends them.** `failed`: only `retry()` on the session. A sender block (`rejected`,
  `too-large` from the sender, `dependencies`): the sender's Retry or Discard (`drafts.sender.retry`, Discard in the
  reader), after which the session opens again. `gone`, `locked`, `forbidden` and `not-writable`: a newer catalog, no
  action (`gone` clears that way once; a second `404` for the same row needs Retry). `incomplete`: clears by itself
  after the full snapshot, also when a stored row of the server's builds on text that no copy holds, unless the page
  then deletes text the server still shows: it lasts until that text's new place comes back or the server deletes it too
  (Set-aside rows under [The session as built](#the-session-as-built)). When rows were typed into text that the server
  and the iPad no longer hold, it clears when the sender turns them into recovery text at the third refusal for missing
  dependencies and the session opens again without them; a `dependencies` block shows instead of it. Offline it lasts
  until the first read.
  `too-large` from a body over 4 MiB: stays for that body.
  `restored`: lasts while the replica is marked restored from a device backup; the session does not reopen when that
  changes, so the screen opens its panes again after the account is reconciled. `unsupported`: a newer catalog, or never
  for a database row's body.
- **`LocalDocument` or the editor, never both, for one page.** After typing in the editor on a page created on this
  iPad, `drafts.read` reports the draft as `rich`, its text holding the editor's typing too ("Draft words\n and more"),
  while the reader shows that typing on the draft's text. The screen offers one editor per page, so the same text is
  never shown, or edited, twice.
- **A draft the catalog does not list yet ends at once** (`watchAccess` ends an unlisted page). Until `drafts.ts`
  accepts a draft of the current catalog session and generation, which comes after the other pull request that
  changes it, a page created on the iPad cannot be edited in the native editor before the catalog lists it.
- **The moment the head goes.** Between the write that deletes the head (access ends, `unsupported_page_type`,
  reconciliation, the third refusal for missing dependencies that recovers or deletes rows) and the session's rebuild,
  which starts as soon as the session sees the head missing, keystrokes are refused (`read-only` acknowledgments). The
  screen shows the refusal like any other and then the new state.
- **Request cost.** One open page costs one request every 10 seconds, typed in or not. Pages that do not change share
  one changes probe (up to 64 pages per request), but a page with a send of its own fetches its snapshot directly, so
  one typed page next to idle open pages costs two requests per 10 seconds: 12 a minute, over the session's 10, and
  probes then wait for the budget. The screen should keep sessions open only for pages on screen.

#### Tests of the session

- **`session.test.ts`** (Vitest, fake server and fake catalog, the real replica, journal, sender and controller):
  opening, recording, rows cut between batch members, kills between writes and between the rows of one batch, access
  ending mid-write, refusals in both orders, late replies, restores, sender blocks, body refreshes, the reader after the
  last pane closes (with the real download queue), the request budget and its cost while typing, the size of rows stored
  from full snapshots, server loss (also of browser typing learned from a body that a later body without it replaced
  before the next pull, and lost again after the server got it back; what the server got back of a replaced body stored
  without a relaunch, also once the row of what it still lacked is acknowledged, as in seeds 70169 and 90299 of
  `session.random`, stored once, kept out of the stored copy while the server still lacks it, stored ahead of the pull's
  row in one write so that the reader leaves out what the browser deleted, and nothing stored when access ends while the
  pull compares), server state across a restore generation (a lost-state row and a repair row dropped, the typing after
  them sent or, when it builds on them, recovered, a kill between the restore's catalog write and the reconciling write,
  two restores in a row, signing in again, a body kept before a restore), what the server lost journaled behind a row
  typed into it (sent once, also when the repair holds the same text, as in seed 7202 of `session.random`, moved ahead
  of the typing when only a replaced body held it, with the editor open or closed, at each of ten phases of the poll and
  when its row is journaled just before the third refusal; a dispatched row of it sent again under its ID, an
  undispatched one the repair or a dispatched row holds deleted), drafts (the drafts' path for missing dependencies with
  one write, also when a page created on this iPad holds only editor rows, and its count kept across another refusal),
  and one test for each guard a mutation run found unguarded. `session.random` accepts the same update once for each
  iPad that sent it and never more. Seed 61243 of `session.random`, reduced, is a test too, and in the real-server
  tests: typing into browser text that the trash's hold purged from the iPad and the server then lost becomes recovery
  text at the third refusal in a row, with the editor open or closed, where it used to stay unsent behind a session
  read-only as `incomplete`. One scripted sequence run twice, with the editor open and with it closed, sends and
  recovers the same rows: with the stored body kept, removed or unreadable while the remote row stays, with a stored
  copy that cannot be integrated, and with typing into purged text. The refusal tests cover the rest of the rule: rows
  of another build after a recovered row are sent and only that row is recovered, later rows of the same build are
  recovered with it, a server-state row nothing places is deleted and the typing behind it sent, every round waits and
  takes a snapshot inside the request budget, the count starts again after another refusal (a `413` that halves the
  request too), a moved row, a journaled repair or a recovery and stays across a timeout, a `5xx`, a `429`, no
  connection, the end of the session, the checkpoint's `503`, clock skew or a `413` without the server's code, a round
  that moved a row or journaled a repair places nothing, a later build's typing or deletion journaled offline is sent
  while the earlier build's typing is recovered, the browser's text that only a replaced body holds is sent once ahead
  of the typing while the session's polls fail, also past the third refusal, typing a second iPad sends back only after
  the third refusal is offered once, the stored copy's repair goes ahead of the typing with the editor closed, also next
  to a stored row that cannot be read, the rounds end at the third refusal when the stored copy builds on text that no
  copy holds (closed, reopened, with the body unreadable, and in the real-server tests), a later build's deletion after
  an earlier build's deletion is sent, and a third refusal nothing explains blocks as `dependencies`, keeps the rows,
  shows the block rather than `incomplete` (also after a kill and relaunch) and places the rows on Retry. With no
  snapshot route server state only moves and the third refusal blocks, and neither write touches a page holding a draft
  or a row of another session, and no row is placed on an incomplete snapshot and repair. The epoch checks in
  `refreshBody` and `apply` have none: each backs the other, and a body that reaches a later build adds nothing that
  build lacks, because the body is server state the build read itself, so no test can tell either check apart.
- **`rounds.test.ts`**: unsent rows meeting a server whose state changed under them, on the same fakes. Typing merged
  with typing nothing can place (recovered whole; a deletion and the text it goes with, through undo, replacement, cut
  and paste, and a join into lost text, plain and strict, and after a restore); set-aside rows (read-only until one
  read, offline, with typing that cannot be placed, the text coming back with a read or a body, a further loss, each way
  they end after a relaunch, a kill at each write from opening to the body refresh, the end of access with nothing left
  in the tables, the files or the session, a viewer's role, signing in again twice, signing out, a sender's repair with
  the editor closed, and the iPad's own typing in one); refusals before signing in again (an editor page, a page created
  on this iPad, strict refusals and their write units, a restore from a backup); the order of the rows after a round
  (each group, the requests as sent with the editor open and closed, only what integrates in the repair, nothing placed
  in a round that repaired, a strict request's IDs and bytes, a kill before and after the write, and an order the server
  refuses, which no sequence found leads to); what the server lost after signing in again (editor closed, open, opened
  while the request is out, a lost reply, exactly one request when the server holds it, none when its own copy shows
  that or access ended; a kill before and after the write); what the server loses right after it took it from the iPad
  (typing and a deletion, with and without a read in between); and naming rows next to typing nothing can place.
  `row-session.test.ts` has a database row the trash holds with a set-aside row.
- **`torn-moves.test.ts`**: a move whose deletion applies while its insertion waits in a set-aside row. Text moved into
  a paragraph the server loses, by the iPad or a browser, in one row or cut and pasted in two, and the page opened
  again, with and without the person trying to type; its old paragraph coming back alone, with a read and with a body;
  the move getting its place back with a body; the server deleting the text too; a restore from a backup; another device
  that has the text from before the move; and text moved out of a lost paragraph. Also the sender's repair for typing in
  the lost paragraph, with the editor open and closed.
- **`torn-again.test.ts`**: the same where a browser moved the person's own typing, which the server took without its
  reply arriving; where the server loses the deletion as well, after the iPad wrote its row of lost state; where typing
  from before is refused by a strict server; and where a read is older than the body downloaded meanwhile.
- **`known-losses.test.ts`**: what still goes wrong, as expected failures (`FAULT:`), each beside a passing test of the
  same steps: moved text sent as deleted, a word behind text the iPad moved, a deletion the sender's repair leaves out,
  typing that only a replaced body holds, typing a strict server refuses: where the page was downloaded again and where
  a journal write failed, a line another device moved, whose copy only a replaced body holds, a line with a mention or a
  hard break that the person and a browser both joined to the one above, and, on a server put back to an older backup,
  what it lost when the stored copy builds on a row not sent yet and a word typed into a line that a browser had
  deleted. Each has its entry under [Not yet supported](#not-yet-supported). Where the page is too large to read, the
  typing waits and the person is told.
- **`opened-again.pages.test.ts`** and **`merged-rows.pages.test.ts`**: whole pages with unsent edits that a browser
  changed too, left open, closed, or killed, also as the read is stored, and opened again or sent while closed, with
  strict updates and without. The first: a line the person joined that a browser joined too, moved elsewhere, typed into
  or deleted, also offline and with the page downloaded again; a join or an Enter whose reply was lost, also on a page
  built again while it is open; a word typed into a joined line, and a line split, on a server put back to a backup;
  lines that a browser joined with lines the person had deleted; and lines that it moved into such a line. What still
  goes wrong in the last two is pinned beside it (`FAULT:`), with its entries under [Not yet
  supported](#not-yet-supported). The second: rows that a failed send, or a new sign-in, merged into one.
- **`loss-reads.test.ts`**: a read or a downloaded body that shows that the server lost something, while the person's
  join waits: a browser joined the line into one the person had deleted, the server loses that join as well and has it
  back, and typing in a line a browser emptied. What still goes wrong after such a loss is pinned there too (`FAULT:`),
  with its entries under [Not yet supported](#not-yet-supported).
- **`large-page.test.ts`**: that message (Edits that wait for a smaller page under [The screen](#the-screen)): while a
  row waits, on an editable page, before old edits are matched with the server and after the trash gave the page back;
  through a relaunch and offline; once, however often the sender tries; not when the server takes the edits, when the
  read fails for another reason, when only the read for a move is refused or when only text the server lost waits; and
  what signing out, the recovery list, Copy and Discard do with these edits. One expected failure (`FAULT:`): the
  typing lost once a page that has lost its text has become smaller while it was closed ([Not yet
  supported](#not-yet-supported)). With the page open it becomes recovery text.
- **`first-read.test.ts`**: typing a strict server refuses on a page where a stored row waits, before or after the
  page's first read: typed before the loss or after it; that read failing, slow or working; the waiting row half of a
  move or typing; the moved text back or not; and with a further change that has no place. It is recovery text once, and
  the page takes no edits meanwhile. Then what the sender's read costs, one test or more for each point above; and that
  its repair does what an ordinary page's does: typing a browser moved stays on the page alone, also when the request
  after the refusal fails, and a browser's words in a line the person joined are kept, whenever the page's first read
  arrives; and that such a page does not repair when it only opens.
- **`waiting-page.test.ts`**: the same on a page that waits after its first read, or that opened with something waiting
  in its body. Refused typing is recovery text, or stays on the page alone when a browser moved it, and a browser's
  words in a line the person joined are kept: while a change has no place on the page, on the server or on the page
  alone; while a move may be torn, with the rest coming back before the sends are over; once the page takes edits again,
  with plain sends too; when it waits a second time; and when it reads something else during the sender's read. Then
  what the repair must not do: take the person's copy of a text the server shows nowhere else, whether the server lost
  its deletion or waits itself, the browser's copy was collected, or the iPad has hidden it; take the copy of a line
  both joined, which the server can lose; go by a read that is older than the page; or write on a page that became
  view-only during the read. Last, what becomes of a line that shows twice for it, sent, whole again, opened again,
  without access or joined further up, with a known fault (`FAULT:`).
- **`aside-rules.test.ts`**: the conditions behind set-aside rows one by one: which deletions an update keeps for a
  server that holds a part of the text, which the sender's repair sends when nothing waits, when a stored row does (one
  that only deletes too) and when a change waits on the server, what a waiting row's deletion counts for, and that a
  page that waits reads no more than it needs.
- **`loss.random.test.ts`**, **`loss-closed.random.test.ts`** and **`loss-moves.random.test.ts`**: three walks of what
  the server loses against the iPad's unsent edits and the browser's moves. See [The loss walks](#the-loss-walks).
- **`shown.test.ts`**: the reader's body. For today's draft flow (before the first acknowledgement, retired, with an
  unsent row on a rich body, refused) and every other page a build without the editor can hold (no rows, a draft-shaped
  row, remote and acknowledged rows only, editor rows of an earlier session or generation only, a plugin block, a
  replica without the editor tables), `readDocument`, `loadDocument`, `previewAvailable` and `canPreview` return
  exactly what main's read gives. A page with editor rows layers every row of the page as the session does (draft rows
  of a page created on this iPad included), shows its body alone while a row of an earlier session or generation
  waits, leaves out a row that does not integrate, shows a newer body under the same rows, falls back to the body when
  layering fails, changes its display key with the set of rows but never its version, and reads 5,000 editor rows from
  the cache once it has layered them. The queue's cache keeps the last eight pages, each under its own page, drops a
  page when its rows change or its access ends, drops everything when the queue stops, and keeps nothing a read
  layered across a drop.
- **`session.random.test.ts`**: three iPads with their own replicas and a browser on one page, 160 steps a seed. What
  it generates is listed at the top of the file; a third of the seeds hold the page through the real download queue,
  and a quarter start from a page whose state vector is over 4 KiB. In the last eighth of the walk, from a random
  stream of their own so that the steps before stay as they were, the server loses its latest browser saves, and an
  iPad whose sends fail journals a lost paragraph (with a browser deletion in its delete set) before the server is
  restored from a backup taken just before. After a restore it checks that the server never holds more of a browser
  client from before the restore than the backup did, and that text the restore brought back is deleted again only by
  an iPad's deletion, a deletion after the restore or a rewrite. The fake server keys the receipts of all three iPads
  under one session, so the same bytes may be accepted once for each iPad that sent them: two iPads that showed the
  same browser typing each send it again when the server loses it before either has. Six seeds run in the suite;
  `NIBLOFT_SESSION_SEED_FROM` and `NIBLOFT_SESSION_SEEDS` run a range (the sender's test takes `NIBLOFT_SEND_SEED_FROM`
  and `NIBLOFT_SEND_SEEDS`), `NIBLOFT_SESSION_EVENTS=1` prints the counts, and a failing seed names the command that
  runs it alone. Whether a walk reached every case on its list ("generated every case") is asserted on its default
  seeds taken together (the session's 1 to 6, the sender's 1 to 16), and so is the strict agreement test's tally (seed
  1, 300 cases): another range can miss a rare case by chance, which is no fault, so it prints what it missed instead.
  The share of typing that reached the server is asserted on every range of six seeds or more. Like the server, the fake server checks each update of a batch for missing dependencies in order, so
  a row that needs one later in the batch is refused. An injected `document_update_id_reused` or `document_clock_skew`
  waits while every row of the request is one the server took under its ID, as on the server, which refuses a reused
  ID only for other bytes and checks the clock only for IDs it holds no receipt for; a request with one fresh row can
  get either. It cannot generate a live room on the server (the fake server applies browser saves directly),
  Scribble, dictation or
  marked text (Swift), or a damaged replica. Seeds 1–160 (`--silent=false`): 4,878 tokens typed, 2,741 on the server at
  the end (56.2 %), 3,456 delivered (70.8 %: on the server, or until a restore took them off), 470 deleted by a writer,
  2 hidden by a rewrite, 4 web marks carried away. Seeds 7001–7040: 1,349 typed, 707 on the server (52.4 %), 978
  delivered (72.5 %), 119 deleted, 1 hidden by a rewrite. On the current code, with the server's losses and restores,
  seeds 1–40: 1,223 typed, 710 on the server (58.1 %), 847 delivered (69.3 %), 114 deleted, 1 mark carried away;
  seeds 9001–9040: 1,196 typed, 676 (56.5 %), 871 (72.8 %), 129 deleted, 2 hidden by a rewrite; seeds 12001–12040:
  1,261 typed, 727 (57.7 %), 873 (69.2 %), 133 deleted, 1 hidden by a rewrite. The rest became recovery text, because the run ends access to the page
  often (537 times over the 160 seeds), or was never journaled (a kill between display and commit). The counts move by
  a few tokens between runs of the same seeds, because the order in which asynchronous work finishes can differ. Text
  that undo or redo brings back can be lost like any other; before that rule the walk took it for deleted by a
  writer, as the counts above still do, so it could not see text lost through undo.
- **`session.real-server.test.mjs`** (`--project mobile-integration`): the real server, with the session and sender
  under Node. Browser edits are made through `POST /api/pages/:id/content` (and the page set up with `PUT`), not in a
  live collaboration room, so a snapshot that includes unsaved room typing, and its loss, are covered only by the fake
  server's tests.

### The loss walks

Three walks of one iPad and one browser on a page whose words are all different. In the first two (`loss-walk.ts`) the
iPad types, deletes, undoes, redoes, presses Enter and Backspace, cuts and pastes, closes and opens the page and is
killed, offline or while its sends fail; the browser writes and deletes. Then the server loses what it stored after some
point: the page goes through the trash, the server is restored from a backup, the iPad signs in again, or the server
alone loses it. The iPad sends until nothing is left to send. Every word the person saw last must end on the server or
in the recovery text, typing never in both, and none on the page more often than they saw it; nothing stays unsent or
blocked, and the iPad shows the server's page (`judge` in `loss-judge.ts`). Words the browser deleted and what the
server itself lost are left out. A word that other typing went into, "s0 i01305" for "s005" and "i013", counts as there.

- **`loss.random.test.ts`**: one loss, and the page is open while the iPad sends. The page must take edits at the end.
- **`loss-closed.random.test.ts`**: up to three losses more while the page is open and its requests fail or lose their
  reply, and the last one with the page closed. It stays closed until nothing is left to send, then opens offline, then
  reads. The page may end read-only (Set-aside rows under [The session as built](#the-session-as-built)).
- **`loss-moves.random.test.ts`**: the browser moves words. It cuts a word and pastes it into another paragraph, some in
  bold, saved as one update or as two in either order, and the server then loses the paragraph, one to three times; the
  iPad types and deletes a little. After a loss the browser goes on in a new tab, and the tabs from before it come back
  only at the end. Each time the iPad has been alone for seven rounds, no word the server showed when they began is gone
  unless the person deleted it, none is on the page twice, and a page that takes edits shows the server's words. Once
  every tab is back, the typing is on the server or in the recovery text and the page takes edits. Two things are
  counted and not asserted: a page read-only before the other tabs are back, and a word the person deleted that is on
  the server again. The second happens in about one seed in eight, before this change too, for example when an older
  body replaces the iPad's and the page is then closed (Keeping what only replaced bodies hold, under
  [Not yet supported](#not-yet-supported)).

The third walk comes from the third review of the change that set rows aside, with two mistakes corrected, so its
results differ from that review's: it counted the `<bold>` tags when it looked up where a word stands, so that a cut
could take other letters, and it passed a length where the edit takes an end position, so that a deletion took more or
less than the word. Its seeds also have fixed client IDs now, as those of the other two have, and repeat exactly.

What each has shown, for the faults it was used on. All but the first were put back one at a time, on about 1,280 seeds
of the closed walk (others for the last four faults than for the ones before) and 900 of the third (1-300 and
1001-1600). The numbers are the seeds that end worse with the fault:

| Fault | Open walk | Closed walk | Third walk |
| --- | --- | --- | --- |
| Unsent rows kept apart instead of merged ([Not yet supported](#not-yet-supported)) | yes | not tried | not tried |
| The server loses only what the iPad's own request brought, and the open page does not notice | yes, 3 of 10,360 strict seeds (41366, 61886, 62278) | no | hardly: 1 seed, a page left read-only |
| A stored row nothing can place keeps the page read-only | no | yes, 69 seeds | yes, 93 seeds |
| Server state goes after the rows that build on it | no | yes, 22 seeds | no |
| What the server lost is not sent after signing in again with the editor closed | no | yes, 35 seeds | no |
| Refusals before signing in again count toward the limit after it | no | no: "refusals before signing in again" in `rounds.test.ts` covers it | no |
| A page takes edits while a move may be torn (`torn`) | no | yes, 41 seeds | yes, 225 seeds |
| The sender's repair sends half of a move | no | yes, 11 seeds | yes, 86 seeds |
| The same half of a move in the person's own unsent typing | not tried | no | hardly: 1 seed |
| The same in a row of lost state written while rows are set aside | not tried | no | no: `torn-again.test.ts` covers it |

The suite runs seeds 1-40 of the open walk and 1-20 of the closed one, with plain and with strict sends, and 1-40 of the
third, where each seed decides which; all pass. `NIBLOFT_LOSS_SEED`, `NIBLOFT_LOSS_SEED_FROM` and `NIBLOFT_LOSS_SEEDS`
choose others, `NIBLOFT_LOSS_STRICT=0` or `1` one kind of sends, and `NIBLOFT_LOSS_SHOW=1` prints each. Other ranges
have seeds that fail. Open walk, from seed 650001 on with plain sends and from 660001 on with strict ones: 17 and 13 of
1,002 each (1.7 % and 1.3 %). Closed walk, from 630001 and 640001 on, a page that ends read-only not counted: 30 and 53
of 1,002 each (3.0 % and 5.3 %). Third walk, seeds 1-300, 1001-1600 and 20001-21200: 36 of 2,100 (1.7 %). It counts
typing that is on the page and in the recovery text and does not assert it: 141 of 2,100 seeds from 30001 on. Those
looked into had one of these causes, each an entry of [Not yet supported](#not-yet-supported): a deletion and the text
it goes with parted, typing that is recovery text shows on the page too, a row of lost state that deletes moved text
without its copy, a deletion the sender's repair leaves out, text that only a replaced body held, and in the closed walk
a page that opened incomplete and is not compared. Not every seed was looked into.

**Beside another version.** The walks are made to compare two versions of the sources, which catches what a change makes
worse where neither is free of faults. With `NIBLOFT_LOSS_OUT=<file>` a walk asserts nothing and adds a line for each
seed to the file. Run the same range in a checkout of each version, one kind of sends to a file for the first two walks,
with `VITEST_FS_MODULE_CACHE=0`, then `node test/document/edit/loss-compare.mjs <change> <main>` lists the seeds where
the first is worse and where it is better, and `--show 5` prints five of the worse ones with their steps. Seeds that
took the same steps are compared word by word. What a version does decides which steps follow, so in some seeds they
differ (often in the third walk, where a read-only page takes no typing): such a seed is judged by its own end and
marked with a `*`. It counts deleted text that comes back, whoever deleted it. A seed it lists is one to look into, not
yet a fault of the change: run it again first, since one or two in 1,002 seeds of the closed walk end differently from
one run to the next, with either version (630035 and 630620, for two).

**What set-aside rows and the corrections around them buy and cost.** The third walk on seeds 1-300, 1001-1600 and
20001-21200, 2,100 in all, each with plain or strict sends as it draws. "Before" is `main` without any of them; "without
the last" has them all but the last correction, by which nothing leaves the iPad that can be half of a move:

| Seeds in which | Before | Without the last | Now |
| --- | --- | --- | --- |
| words the server showed are lost | 201 | 206 | 9 |
| the same, and not lost before | | 11 | 1 (20798) |
| the person's typing is lost | 119 | 9 | 9 |
| the same, and not lost before | | 2 | 2 (1042 and 21127) |
| a page that takes edits hides a word of the server's | 45 | 2 | 5 |
| the page is read-only before the other tabs are back | 564 | 293 | 448 |
| a word is on the page twice | 8 | 8 | 17 |
| a word the person deleted is on the server again | 258 | 244 | 277 |

The last three rows are the price of leaving deletions out: a word can show at its old place again, or at both, until
the rest of the move is back or the page is opened again, and the page is read-only meanwhile more often than without
the last correction, though less than before. The five hidden words are deletions the sender's repair left out. The word
in 20798 goes with a row of lost state, as it does in the other eight, where it is lost before too; the typing in 1042
and 21127 was only in a replaced body. Each has its entry under [Not yet supported](#not-yet-supported).

The closed walk, 2,004 seeds from 630001 and 640001 on: no word is lost that was not before, 81 seeds end read-only
where 170 did, 27 have a deleted word on the server again that was not there before, and 5 the other way round. In two
(630211 and 640862) typing is on the page and in the recovery text and was not before. The open walk ends the same as
before in each of 2,004 seeds. What the walks do not reach, or not in these ranges, is in the tests of
`known-losses.test.ts` and has its entry too: moved text sent as deleted and seed 530997's hidden word.

**Sends before the page's first read.** With `NIBLOFT_LOSS_READS=1` the third walk also has the browser delete
paragraphs, mostly one the person has typed into, and the page open again with sends that work while its reads fail or
arrive late. That is for the comparison, not for the suite: many of its seeds fail with every version. On seeds
60001-62100 with strict sends, no word the server showed is lost only with the sender's read on a page not read yet, and
typing is lost in 402 seeds where it was in 436: 34 lose none any more, 12 lose less. Two seeds end better in one way
and worse in another. In 61353 typing is on the page and in the recovery text ([Not yet supported](#not-yet-supported),
typing that is recovery text shows on the page too), and other typing is no longer lost. In 61892 the repair puts a
typed word inside another one, "i01 i0214", as the tracker maps it by the letters the two share ([Edits that move
text](#edits-that-move-text)); it was lost before. The sender's read repaired in 26 rounds. Without this mode none of
the three walks came to a read that this decides, in 6,108 seeds.

**A page that waits.** (Counted, like the tracker's walk below, before the rule for a lost reply and the one that builds
a page again once it is whole.) With `NIBLOFT_LOSS_WAITS=1`, alone or with the other, a change now and then reaches the
server before the paragraph it was made in: a word typed there, or moved there, whose deletion applies at once. The
server refuses every send until the paragraph comes, a few steps later, after the loss or at the end. This too is for
comparing; in 2,100 seeds without it no change waited on the page when the sender read. On seeds 100001-102100 with both
variables and strict sends, typing is lost in 290 seeds where it was in 343 without the sender's read on every page that
waits: 53 lose none any more, 10 lose less. Four seeds are worse in one way. In 100406, 101930 and 102031 typing that
was lost is there, but inside another word ("w01 i0118"), as in 61892 above. In 101231 a browser deleted a line, and the
server lost that deletion. With the read the page takes edits again, and like any other sends the deletion back, with
what was typed in the line since. Without it the page stays read-only and sends nothing: until the tab that deleted the
line returns, the server then still shows a browser's w009 and the person's i010, i014 and i016, which it had taken, and
which are gone here; if that tab never returns, they stay. Once it returns both end alike, but for i017 and i018, typed
there and not sent, which are recovery text with the read and lost without it. With plain sends one seed of 1,050 (from
110001 on) loses typing no longer. The rest ends the same with and without the read, but for seeds that differ from run
to run: the closed walk on 810001-811002 and 820001-821002, the open one on 830001-831002 and 840001-841002, and the
third on 100001-101050, with either variable alone too.

**What these seeds cannot show.** The person on the third walk's iPad only types and deletes, and never joins or moves
a line. So none of these numbers says anything about two rules of the repair on a page that waits: that it deletes none
of the iPad's own copies, and that it does not go by an older read (Set-aside rows under [The session as
built](#the-session-as-built)). The tests of `waiting-page.test.ts` do: "a line the person and a browser both joined",
"a line the person joined, when the browser's copy of it shows nowhere" and "the sender's read arrives late on a page
that waits". With `NIBLOFT_LOSS_JOINS=1` the person now and then joins a line to the one before, and a browser joins
lines too, often the same ones; this again is for comparing. It is no proof of the two rules either: on seeds
200001-200600 with all three variables and strict sends, with some 500 joins on the iPad and 1,060 in the browser, the
code from before the two rules loses no more lines, but for two seeds that differ from run to run (200391 and 200561).
Beside `main`, typing is lost in 95 of these seeds where it was in 106. In 200101 and 200199 a browser's word is there,
but split by another put inside it, as above. The two versions take the same steps in 590 of the seeds, and there
nothing is on the page twice that is there once on `main`. One of the other ten, 200403, varies from run to run on
`main` as well. In 200270 they part over typing that `main` has lost by then, and in 200325 over whether the page takes
a word; after that, two confirmed words are lost here in the one, and one is lost and one is there twice in the other,
and `main` loses another.

**The tracker on a page that waits.** `moves.waits.random.test.ts` in the model walks the tracker alone: the iPad moves,
splits and deletes lines, then only reads, up to three times, while three browsers do the same, and then is whole. It is
the walk that shows what a repair with `settle: false` leaves and what it must note: 60 of its seeds lost text while
such a repair took no note of text the iPad itself had hidden, and they are its test. `WAITS_SEEDS` and
`WAITS_FIRST_SEED` compare three repairs while the page waits: none (`main`), one that settles, as on a page that does
not wait and reads as often, and this one. Seeds 1-20000, run with no row sent while the page waits and with some:

| Seeds in which, at the end | None | One that settles | This one | Only this one, not none | Only none, not this one |
| --- | --- | --- | --- | --- | --- |
| text is lost, nothing sent | 5,493 | 5,407 | 5,399 | 202 | 282 |
| text is there twice, nothing sent | 1,509 | 1,540 | 1,769 | 369 | 80 |
| text is lost, rows sent | 7,526 | 5,363 | 5,350 | 98 | 2,827 |
| text is there twice, rows sent | 2,177 | 1,431 | 2,610 | 584 | 34 |

Only the differences between the columns count: four sides move and delete the same five lines, so text is lost often
with any repair, also with nobody deleting a line (261 of seeds 1-2000 with this repair, against 515). With nothing
sent, no seed loses text with this repair that one that settles keeps. Of the 369 seeds with text twice, 312 have text
twice with one that settles as well, mostly where the iPad had copied what a browser wrote into text it had moved, and
a browser then moved that too. 58 have text twice only with this repair: in all but one (7667) a copy it left was noted
as perhaps the last one before the page was whole, and stays. One seed has both. With rows sent, 584 seeds have text
twice only with this repair and 34 only without one. Of the 584, `main` ends right in 317. In 245 it loses text that is
kept here; in 19 it is right, and here a word that somebody deleted is there as well; in 2 each version loses some; and
in 1 it is right, and text is lost here. On real pages two causes were seen: the server has taken a copy, which is then
never deleted, and a browser moves text again that the iPad had copied out of a line it removed (What shows twice for
it, in Set-aside rows).

## Drafts made on the iPad

Pages created on the iPad keep their `document_drafts` lifecycle: creation and grant preconditions, retirement once the
body covers every acknowledged row, refusal, recovery text and Copy and Discard. Their existing journal rows are plain
Yjs updates of the same body, so they carry over unchanged. The editor's sender replaces the draft sender, so one loop
sends every page in sequence order and a draft's rows and later editor rows stay in order. Where its rules differ
from the old draft sender's is listed under [As built](#as-built).

`LocalDocument` still edits a draft as plain text until it retires ([The screen](#the-screen)). From then on the page
shows in the native editor like any Document. An empty Document shows one placeholder block
that exists only in the display; the first text typed into it inserts a paragraph. Drafts with recovery text keep
showing it with Copy and Discard. Opening unretired drafts in the native editor as well (the editing document would
start from the downloaded body, if any, and the draft's rows) is not built; `LocalDocument` and the plain-text editing
in `draftText.ts` can go once it is, and `draftParagraphs` and `draftText` remain for reading recovery.

- **One row while nothing left.** The field saves its whole text after every keystroke. What a save adds goes into the
  page's last row while no request was made with that row, by the same writer, up to 8 KiB, so that a line of typing is
  one row and one request, not one a key. The row keeps its ID, and its record of typed text grows with it. The sender
  tells the drafts which rows it is about to send (`DraftPolicy.leaving`); from then on, and after a relaunch, a row is
  never written to again. A save checks that once more as it commits and starts a new row if its row left meanwhile. A
  save that deletes stored text, or that inserts more than was typed (Enter in someone else's line moves the end of it),
  gets a row of its own, since the rules below look at such rows one at a time. So does every save while a grant check
  is under way: the rows from before it stay as they are until access is known.
- **Going over to the editor.** A draft retires in the read that finds every row acknowledged and covered by the
  downloaded body. It does so while the page is open only where the editor takes the field's place, and only while
  nobody is in the field and it has nothing left to save (`retain(id, idle)`), in every pane that shows it: the native
  view has no way to take over a caret, so a person who is typing stays in the field. The body is checked at most once
  in 10 seconds ([The page that is typed into](../../downloads/README.md#the-page-that-is-typed-into)), so the change
  comes within about 10 seconds of leaving the field. The field keeps its text and takes no more until the editor shows.
  A key that was already on its way takes the draft back in its save (`takeBack`), and the page stays in the field.

- **Text that arrives while someone is in the field.** As long as the field never showed a body, it goes on with what was typed
  in it alone (`typedAlone`): other people's text, and that of a template, stand in the page beside it and aren't shown. So
  nothing moves under the caret, formatted text doesn't end the field, and a key that was typed before the field could show
  the new text doesn't delete it. An empty field that somebody is in stays empty for the same reason. A change is saved as
  long as its lines are in the page (`linesStand`); when somebody else takes one of these lines out, the field shows the page
  again. Once the field is left, the draft retires as above and the editor shows all of it. When nobody is in the field, the
  text shows at once; the field goes if that is formatted, and the editor comes. In a pane that can't show the editor, and on a
  page opened again with unsent text, the field shows the whole body, or says that formatted text can't be edited there.
- **A new row and its template.** The server makes a new row from its database's default template. The sync names what was
  written on the row (`sync/newRows.ts`), and a page with text gets none of the template's (`textWritten` in `written.ts`;
  empty lines and text that was deleted again count as none). Text typed in the moment between that request and its answer
  stands beside the template's.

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
  the page opens in the editor, where new typing goes against the server's body. Where the gate keeps the page in the
  read view, the reader says "This page can’t be edited on this iPad right now." (`documentReader.notEditable`).
- **Signing in again.** A draft of the previous catalog session in the same restore generation that holds unsent rows
  is reconciled by the sender like editor rows ([Restore reconciliation](#as-built)), against the downloaded body and
  the draft's acknowledged rows, or a snapshot: rows the server holds are acknowledged, the others get new IDs, and the
  draft joins the new session in the same write. Until then the draft is not offered and refuses saves. If one of its
  rows cannot be placed, none is sent: the rows not on the server become recovery text and the draft retires. A draft
  of an earlier restore generation, or one without unsent rows, joins the new session in the catalog's write; the
  former shows its text with Copy and Discard and is never sent. A draft of the previous session that the trash holds
  is in the recovery list while it is there, and is reconciled once the page is restored.
- **Body gone, rows kept.** A draft shows and edits what the replica holds of its page: the downloaded body and its
  rows. When the body goes while the draft lasts, the rows alone show the page as it was before: lines Bob added on the
  web are missing, a line he deleted is back, words he typed into the person's line are gone. A save diffed from that
  lost what it did not show: typing into a line Bob had deleted, Bob's words in a line the person deleted, and, where a
  row changed a line of the body, part of the person's own typing that Yjs holds back without it (seeds 7101 and 7117
  of `send.random`). The rule: never show an older state than was shown. A draft is partial (`partial` in
  `drafts.ts`) when its rows leave Yjs structs or deletions pending, or when the read has no body it may use
  (`readableDocument`) though the iPad held one: one is stored and the read may not use it, whatever says no (the
  comparison is of "stored" against "readable", not of reasons, so a reason added later is covered too), or one was
  deleted while the draft lasted, which migration 607's trigger marks (`document_drafts.body_removed`). A partial draft
  offers no text and no base, a save without a base or with an incomplete base is refused and writes nothing, and the
  rows stay and are sent meanwhile. What the person sees:
  - **Waiting**, while the body is still to come: `LocalDocument` shows the reader's loading state, or why it cannot
    load (offline), never the body read-only. The open reader asks the queue for the body, so online it comes back
    without the person doing anything, and the draft is offered again, whole and editable. A pane open and editable
    when its body becomes unusable saves what is in the field on the base it read, which is whole, then turns to the
    loading state.
  - **Refused**, when the body is there and the rows still cannot apply on it (the server lost what they build on), or
    the sender has blocked the draft: the refusal as for any draft, `documentReader.draft.dependencies` or the
    sender's reason, with what the person typed (their recorded typing, never the partial text), Copy and Discard. A
    save that only moved lines records no typing: then the field is empty and there is no Copy, only Retry and Discard.
    A plain-text buffer shows as before. Offline, the reader shows `dependencies` before the sender has refused the
    rows, while the sidebar's recovery list, which reads the replica's tables and cannot see what Yjs holds back,
    lists the draft only once the sender has blocked it.
  - **Editable**, for a draft that never had a body (a page made offline, or one not downloaded yet): everything it
    shows is the person's own, and other people's edits since merge as two clients' concurrent edits would.

  Every way a body the iPad held stops being usable, and what catches it:

  | Route | Caught by | Draft |
  | --- | --- | --- |
  | The catalog's purge of a page in the trash, then a restore | deleted: the trigger | waits once restored |
  | Remove downloads or eviction | deleted: the trigger | waits. Only with no reader open on the page (an open reader protects its body, `protectedPages` in downloads/model.ts) and no unsent row (retention keeps those), so for a draft whose pane closed before its body held every acknowledged row |
  | A held database row's body (migration 606's holds purge it) | deleted: the trigger | waits once released |
  | The queue's refresh or a failed download writes `body_unavailable` onto the stored body (the page trashed or unavailable on the server before the next catalog) | stored, not readable | waits; the body comes back with the page |
  | A stored body of another generation or kind | stored, not readable | waits |
  | The catalog lists the page as another type | stored, not readable | waits (no screen opens the draft then) |
  | The queue replacing a body (another generation or kind) | deleted: the trigger; the new body is stored in the same write | editable |
  | A restore generation, a catalog reset, the account recovery | the draft is out of reach first | its text with Copy and Discard, or not offered, as before |
  | Signing in again | the rows are reconciled on the server's copy first; then as above | as above |
  | A body older than the rows need | rows pending | refused as above |
  | Rows of build 11 and earlier | the same rule; migration 607 marks drafts left with no body and an acknowledged row | waits until online and the body is downloaded. An earlier build cannot tell a draft that never had a body from one that lost it, so a sent draft never downloaded is marked too: editable before the upgrade, it waits after it; its unsent rows are still sent once |
  | The queue's placeholder row, never a body | nothing to catch | editable |

  A writer must remove a stored body with a DELETE: `INSERT OR REPLACE` would replace it without firing the trigger,
  and a body set to NULL in place is no longer stored (a test fails on either in `src`). A save whose base was read
  while the body was readable is still saved: that base is whole.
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
  build would have sent. When every row has its record, the rule for older rows is not run at all for that text. The
  same reading of the rows, whose cost grows with the square of their number, also tells whether a draft out of view is
  the person's own (`onlyOwnText` in `ownDraftText`), so it runs on each read of such a draft, whatever build wrote it:
  41 ms for 1,000 unsent saves and 403 ms for 2,000, measured on a Mac. For a draft that is not, `deletesOthersText`
  reads them once more, in proportion to their number: 67 ms for 1,000 and 134 ms for 2,000, on a page with 300
  deletions.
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
| A database row's draft | Rows set aside become text; nothing else | Its database's catalog entry and projection decide its access (`endRowBodies`); with unsent work, whatever makes it unreadable holds it until a fact ends the hold (the state table under As built), so it is sent after a restore as before |

A kill inside the write leaves everything as it was, and the next catalog write ends the draft once.

What the reader shows of such drafts:

- **A buffer out of reach.** For a draft with a buffer whose page is neither listed nor held by the trash, the reader
  shows the buffer only as the text an end of access would keep (`shownBuffer`, `endedDraftText`), whatever its create
  command's state, so none of another person's text in a buffer build 11 kept. Nothing stored changes: while a create
  command waits, the buffer's text and bytes stay in the replica (`document_drafts.recovery_text` and its row in
  `sync_detached_updates`) until the command is sent or discarded and a catalog write ends the draft. Discard, offered
  with that text, ends the draft at once and deletes them. A page never listed has no buffer and reads as before.
- **A buffer out of view.** For a draft whose page the iPad would not show (`draftOutOfView`: in the trash, a held row,
  or a row not readable for now), the reader shows the buffer only as the text an end of access would keep, as for a
  buffer out of reach, and nothing stored changes; once the page can be read, the buffer shows whole again (As built).
  Discard ends the draft and deletes them.
- **Before the first catalog write after the upgrade**, a draft whose access ended on build 11 reads as that write will
  keep it (`endedDraftText`), with `documentReader.draft.gone`, and as nothing when nothing would be kept. The sidebar's
  recovery list still offers such a draft until that write even when nothing would be kept, and opening it then shows
  nothing.
- **Right after leaving a space**, before the next catalog confirms a remaining grant, the draft reads as without
  access, with `documentReader.draft.forbidden` and Retry, as on build 11. It is out of view, so it shows as it was left
  when it holds nobody else's text, and otherwise only as the typing recorded, its buffer as above.
- The reader never decodes the bytes of rows an earlier build set aside, only their typed text by the rule above, and
  it shows a buffer out of reach only as the text its saves recorded, which for a buffer build 11 kept is nothing.

## The gate

`gate.ts` decides whether a pane opens the editor:

```text
editable(page) = discovery advertises documents.snapshot, .changes and .updates
             and the catalog lists the page as a Document and grants edit rights without a lock
             and (DOCUMENT_EDITOR_RELEASED
                  or (an editor check build and the account's issuer is a loopback address))
```

`DOCUMENT_EDITOR_RELEASED` is a constant, and `true`: every build edits Documents on every server that advertises the
three routes. Releases do since 0.2.0; one that also advertises `documents.strictUpdates` (newer than 0.2.0) refuses
edits it could not show, and against the others some known faults are more likely ([Strict updates](#strict-updates)).
A server without the routes, a page the person can only read or comment on and a locked page keep the read view: when
`editable` is false, `DocumentReader` draws the page as before; the body it reads differs only for a page with editor
rows of the current catalog (see [Body refresh](#the-session-as-built)).

Were the constant `false`, only editor check builds signed in to a loopback server would edit: Debug builds and builds
made with `NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK=true`, which `app.config.ts` refuses for the App Store bundle identifier.
With it `true`, that half of the rule decides nothing. The variable still makes the build of the simulator check
([The screen](#the-screen)), which records the input's timing samples with it, and `release:check` still refuses an app
that carries it.

Unit tests of the reader's choice use the app's gate or inject one. The Node harness opens sessions through `DocumentEditing` with the account slot's gates
(below) but never consults `gate.ts`; `editor-screen.real.test.tsx` mounts `DocumentReader` with the app's gate
over a real session. `DocumentReader` makes the choice, so the shell mounts it unchanged. Full rows pass their properties as the editor's header; the row
inspector's preview keeps the read view.

The gate needs a frame with the page's role: the catalog's own, or for a row the catalog does not list (one reached
only through its database) the one `rowFrame` makes from its database's, with the row's own role where the copy names one, which the row's screen passes as `row`. Without
either the read view stays. The server sends no lock for such a row: a locked one opens, the server refuses the first
row with `423 locked`, and the editor says so and keeps what was typed. Once a pane has opened the editor, it
keeps it while discovery advertises the routes and the gate's switch holds: a role or lock that changes afterwards is
the session's to show (`not-writable`, `locked`, `forbidden`), so the same text is never drawn twice in one pane.

## The screen

`DocumentReader` picks one of three for a pane: the gate says no, and the page reads exactly as before; a page made on
the iPad whose draft has not retired keeps `LocalDocument`; any other editable page opens `EditablePage`, which mounts
`DocumentEditor` with the read view (`ReadBody` without `LocalDocument`) as the text to show while the session has
none. `editing.ts` holds one `DocumentSessions` per account slot (`openDocumentEditing` in `sync/native.ts`), with the
describer's labels and the cards' readings; the slot closes it when the account ends or recovers.

- **Who is there.** Round badges above the page name everyone else who has it open, as the web app's do, each labelled
  "… is on the page" for VoiceOver; the eighth and further ones are counted in one badge. Their row keeps its
  height while nobody else is there, so that the text stays where it is when somebody comes or goes; it is left out where
  the server has no live rooms. The names come from the page's [live room](../live/README.md), which the screen joins
  with its pane and tells of each selection. Carets of others are not drawn in the text.
- **Session.** `DocumentEditor` opens the page's pane on mount and closes it on unmount, so a session lives only while
  a pane shows the page (the shell unmounts panes that leave the screen). The pane's snapshot goes to the native input
  once it is mounted, deliveries after it in order. When the state leaves `open`, the input is cleared and the read view
  shows instead; when it comes back, the input takes the new snapshot. JavaScript handles no keys.
  A session that leaves `open` keeps nothing of the page within reach: its document is destroyed, but a destroyed
  `Y.Doc` still holds its text, so `DocumentEditing` forgets it in the same state change, pane open or not, and `card`
  reads nothing from a destroyed document. A session that opens again builds a new document, which registers itself
  before the state becomes `open`. When the account's slot is closed or replaced, the screen asks for the slot's editing
  once per close and mounts the page in the new one (`EditablePage`); the slot never hands out a destroyed one, so this
  cannot loop.
- **Opening at a place.** The toggles around the place open first (`DocumentPane.reveal`, [Toggles](#toggles)).
  `place` is the block a search result, a task or a link leads to
  ([Opening at a place](../read/README.md#opening-at-a-place)). Once the input is mounted, `DocumentEditing.place` finds
  it in the editing document and gives the refs it can be shown by, the best first: its own, those of the blocks around
  it (a line of a table is part of a card), then its first line (a list is no block of the display). `show` hands them to
  the native view ([Showing a block](../input/README.md#showing-a-block)). A block the page does not hold is looked for
  again as changes arrive, for ten seconds and until the person scrolls or types, since search can know a newer version
  than the session opened with. After that the page stays at its top. Contents entries in a card's sheet and links to a
  block of the same page close the sheet, if there is one, and go the same way. Nothing here writes to the document.
- **Unsent edits.** The same row says on its left when the page's edits are not on the server though they should be:
  [Unsent edits](#unsent-edits).
- **Banner.** One plain banner above the text for each read-only reason, announced to VoiceOver. Its message is one
  element labelled "Page status: …", read once; its actions follow as buttons of their own. The page stays readable
  and selectable behind it.

  | State | Banner (`mobileDocumentEditor.*`) | Actions |
  | --- | --- | --- |
  | `failed` | `failed` | Retry (the session reloads from the replica, without the edit that was not saved) |
  | `rejected`, `dependencies`, `too-large` from the sender (`413 document_too_large`) | `rejected`, `dependencies`, `tooLargeEdits` | Retry (the sender sends the rows again), Discard edits (confirmed, with `confirmDiscardServer` added when what the iPad stored of the page goes too; the journal drops them and the session reloads), Copy typed text (one line per row, the person's typing only) |
  | `too-large` body (over the snapshot limit) | `tooLargePage` | None: edit it on the web |
  | Edits that wait for a smaller page (below), while `incomplete`, `too-large`, `reconciling`, `waiting` or editable | `tooLargeUnsent` | Discard edits, Copy typed text; none on an editable page, which shows them |
  | `gone` | `gone`; `goneAgain` when the catalog that listed it is already the current one | None; Retry for `goneAgain` |
  | `locked`, `forbidden`, `not-writable` | `locked`, `forbidden`, `notWritable`; `locked` also for `not-writable` when the catalog frame locks a page the person may otherwise edit | None: the catalog change that ends them reopens the editor |
  | `incomplete` | `incomplete` | None: it ends when the body arrives, or the first read of the server's state |
  | `restored` | `restored` | None: it ends when the restore is reconciled (the screen reloads such sessions then) |
  | Head blocked for the clock | `documentReader.draft.clock` | Retry |
  | `unsupported`, `ended`, `reconciling` | `unsupported`, `ended`, `reconciling` | None |

  A lock usually reaches the iPad with the catalog before any send meets the server's `423`, and the session then
  reports `not-writable`; the screen reads the catalog frame's lock so that the banner says the page is locked rather
  than that the person cannot edit it.

  **Edits that wait for a smaller page.** Some edits leave only after the sender has read the page whole: those a strict
  server refuses, those that build on text the server lost, and those from before the person signed in again. The server
  answers `413 document_too_large` for a page over 4 MiB, the sender tries again as after any failed read, and all the
  page's edits wait. `AccountSender` (`largePages.ts`) notes that answer, and `editorBlock` reports `unsentTooLarge`
  while the page also holds an edit of the person's; rows that only give back text the server lost do not count. Nor
  does the read before a send for moves, without which the edits leave too. They do not while a repair is not stored
  ([Storing a read](#storing-a-read), step 5): on an open page too large to read they then wait, and this banner does
  not say so (from the code, not tested). The banner stays the same through the sender's attempts, so VoiceOver says it
  once. It ends when the page is read whole, and then the edits leave by themselves. The note is in memory: after a
  launch the banner comes with the sender's first attempt, so not before the iPad has been online. An open editor that
  takes no read for the round after a refusal (it has no text, or was found too large itself) does not send the refused
  typing plain while the banner is up: `AccountSender` asks the server for it, and the rows wait. Once the server
  answers, they wait for the editor to take the answer or to close. Everywhere else these edits count as any unsent
  ones: signing out asks first, Remove downloads and moving the page to the trash refuse, the body stays, and the
  recovery list names the page once it is in the trash.

  A refused keystroke (a refused acknowledgment or the input's `refused` event) shows `mobileDocumentEditor.refused.*`
  for five seconds and is announced. Discard runs `DocumentDrafts.discardEdits` and then `session.retry()`: the editing
  build still holds the discarded items until it rebuilds, so later typing would otherwise build on items the server
  never receives. When the page's stored copy goes in the same write (Discard is final, above), the editor shows the
  page loading until it is downloaded again. A page created on this iPad whose draft has not retired (a recovered draft
  whose access ended on an earlier build) is offered no Discard here: its rows follow the drafts' rules, and the
  recovered text above the editor has the drafts' Discard. `discardEdits` throws for such a page rather than report a
  discard it did not make, and for a locked page (`forbidden`) before it changes anything, its block included. Copy
  reads the typed text again when it is pressed, so text on screen from before a lock is never copied.
- **Recovered typing.** Text that typing could not place (missing dependencies, or access that ended) is offered above
  the editor with Copy and Discard (confirmed), and `mobileDocumentEditor.recoveredNote` says that only the typed
  characters are kept. A reason the screen does not know reads `mobileDocumentEditor.recovered.other`. Where
  `LocalDocument` offers recovery text (the drafts of installed builds), `documentReader.draft.dependencies` is followed
  by the same note, in the same text element, so VoiceOver reads both as one: "These edits couldn’t be placed because
  the part of the page they were made in is no longer there. Only the characters you typed are offered here. Other
  changes made in those edits, such as deleted text and formatting, weren’t kept." A draft the server refused
  for that reason, whose changes are all still there to retry, shows the message without the note.
- **Cards.** A card's View opens its block in a sheet, drawn by the read view's `DocumentBlock` from the editing
  document (`readCard` in `describe.ts`), titled with the card's name (`cardName`).
- **Header.** The page's cover and title stay above the editor, and a full row's properties sit above it in a scroll
  view of their own (at most 40 % of the pane). The text view is the only thing that scrolls the text, so TextKit 2
  keeps laying out only its viewport; putting React Native views inside the text view's scroll content would need a
  native host for Fabric children, which is not a contained change. The text view insets its content for the keyboard
  (`DocumentInputView.keyboardWillChange`).

**Simulator check.** `pnpm --filter @nibloft/mobile ios:document-editor-check` builds an editor check build in Release
(prebuild first with `NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE=true NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK=true
NIBLOFT_IOS_BUNDLE_ID=dev.nibloft.ipad.editor-check`), signs in to a throwaway server on loopback
(`test/document/edit/ios-server.mjs`) and, through the Device panel's `agent-device` (`NIBLOFT_IOS_AGENT_DEVICE`):
types, presses Enter, makes a bulleted item and a to-do with Enter in a list, and reads every line back from the
server's API, each where it was typed and in order; after a relaunch, hides the software keyboard, taps the first line,
opens Block type from the shortcut bar, chooses Heading 1, types, and reads back that the first line became the heading
with the typing at its end; opens a card's sheet; sees a server-side change in the editor; shows the locked banner while
the page is locked and types once it opens again; shows the rejected banner and sends the typing held behind it once
after Retry; trashes and deletes the page and scans every file of the app for its text; types in a full row; kills the
app with unsent typing while the server is unreachable and sees it arrive once after the relaunch; and times paced keys
in the 6,015-block Document from the input's samples (key received to the frame that shows it), failing above 100 ms
at p95. The result goes to `.ios-build/document-editor-result.json`, and agent-device runs in the screenshots' folder.
Every typing step first waits for the software keyboard: with nothing focused, agent-device's `type` taps the element
it takes for focused, and that tap can land on a to-do's checkbox.

The block type menu's items are `UIAction`s (`InputCommands.swift`): the shortcut bar sits outside the text view's
responder chain, so `UICommand` items found no responder, were all hidden, and the menu never opened. The native input
check lists the block types it finds as actions in the bar (`prototypeCommandCheck.ts`), which fails with commands. On
the iPadOS 26.5 simulator, after the software keyboard's Hide key has been pressed a second time in one launch, the
floating shortcut bar can pass every tap through to the window below it, its own Keyboard button included: a tap on
Block type then lands on the text view under the bar and moves the caret there (to the end of a short Document). It
happens on the input prototype screen too, with no editor screen or session, and with the keyboard inset turned off;
the check relaunches the app before that step. Whether a finger on an iPad passes through the same way is for the
hardware check.

### Unsent edits

A page says quietly, above its text, that typing is not sent (`PageStatus` in `UnsentStatus.tsx`, `watchUnsent` in
`unsent.ts`). It is the same in the editor, in the plain field of a draft and in the read view.

| The page's unsent rows | It says |
| --- | --- |
| None, or all of them younger than below | Nothing |
| With a connection: the last edit is 5 seconds old, or the oldest 15 | "Not sent yet" |
| Offline, as the sidebar tells it: the oldest is 5 seconds old | "Offline · Changes will send when you reconnect." |
| Locked, blocked or recovered: a banner or a message explains them | Nothing: that message is the only one |

- **When.** The sender lets an edit go 2 seconds after the last one and 10 seconds after the oldest at the latest, so
  with a working connection neither time is reached, however long someone types. Once shown it stays, through more typing,
  until no row is left without the server's acknowledgement. A request whose answer was lost leaves its
  rows unsent. Rows a page had when it opened count as old offline; with a connection they get the same 5 seconds, since they
  are about to be sent.
- **Source.** The journal's rows of the page that are not acknowledged, without those that only give back text the server
  lost, read when the table changes and at most four times a second. It asks the server for nothing and writes nothing.
  While the page's edits are locked the rows are not read, and what was shown goes at once.
- **VoiceOver** hears it once as it appears and "No unsent changes left" once as the last row is acknowledged, and nothing
  as the wording changes between the two states, as rows are locked, or beside a banner. The text follows Dynamic Type;
  the row keeps its height while it is empty, so that the page's text does not move.

## Acceptance harness

The harness checks that a real web client and the iPad's code can edit the same Document at the same time without
losing a confirmed edit, duplicating anything, keeping data after access ends or dropping content the iPad does not
know. Where today's code cannot, the scenario stays, pinned to the fault (see Known faults below).

**It is a gate only if someone runs it.** It is not part of the default `pnpm test`, and no CI job runs it (GitHub
Actions is off for this repository). A change to the editor session, the journal, the sender, the purge or
`packages/document-model` is checked by it only if its author runs `test:mixed`.

- **Running it.** `pnpm --filter @nibloft/mobile test:mixed`, a Vitest project of its own
  (`apps/mobile/vitest.mixed.config.mts`, files `test/document/mixed/*.mixed.mjs`), outside the default `pnpm test`.
  Chromium comes from Playwright's cache, not the repository: install it once with
  `pnpm --filter @nibloft/mobile exec playwright-core install --only-shell chromium`. Each file and each scenario runs
  alone (`test:mixed <file> -t <name>`). A whole run is 240 scenarios, three files at a time. On an Apple M3 Pro kept busy
  by other work (load average 10 to 25), it took 10 to 20 minutes warm (Chromium installed; every run builds the web app
  again). It was not timed on an idle Mac since it had 96 scenarios, which took 114–116 seconds. A
  cold run was not timed separately: it also reads everything from disk, and the first one on a machine needs the
  Chromium install (about 200 MB).
- **Server.** A throwaway local server per scenario from `startConnectionServers({ webDir, collab: true })`
  (`test/connection/real-server.mjs`), which forwards WebSocket upgrades to the collaboration route. `global-setup.mts`
  builds the web app once per run into a temporary directory. It first removes what interrupted runs of the harness
  left in the temp directory: a run's temporary root or web build that holds the harness's marker file
  (`.nibloft-mixed-harness`) and whose run's process is gone. Folders without the marker, such as other suites' run
  roots, and folders of a run still going are kept (`leftovers.mixed.mjs`).
- **Not about the editor.** `sign-in.mixed.mjs` checks the web app's sign-in with its real service worker, which every
  other scenario blocks. It is here because this harness has the repository's only real browser. Run it after changing
  `apps/web/public/sw.js` or how the web app reads its session. `closing.mixed.mjs` checks that the web editor keeps the
  last keys typed before its page is closed. Run it after changing `apps/web/src/editor/document-journal.ts`.
  `unknown-names.mixed.mjs` and `unknown-ways.mixed.mjs` are about the web editor alone: blocks it doesn't know, also
  under names that mean something to it, on every way a page gets on screen, and as somebody types. `MIXED_ROUNDS=5`
  repeats the ways of the second, whose faults were of timing. Run both after changing
  `apps/web/src/editor/unknownBlocks.ts` or `pluginSchema.ts`. `synced-offline.mixed.mjs` checks that a synced block
  stays on screen in the web app without a connection. Run it after changing `apps/web/src/editor/SyncedBlockView.tsx`.
- **Record.** A run ends with one line (`record.mts`): the commit, whether the tree had changes, the counts, and the
  expected failures by name, so that a pass can be tied to a commit.
- **Strict updates are the default.** Every device of the harness sends strict updates, as the app does against a server
  that offers them. `MIXED_STRICT=0` makes a run with plain updates, as against a server without them; a scenario about
  one of the two asks for it itself. With plain updates the scenarios whose iPad moves text hold because of that move:
  it makes the iPad read before it sends. Typing alone is sent unread, which two pins of `together.moves` state.
- **Live rooms are left out by default,** as many scenarios decide themselves when the iPad reads. `live.mixed.mjs` asks for
  them, and `MIXED_LIVE=1` gives them to every device: the iPad's sockets then run over Node's `ws`
  (`test/connection/ws-transport.mjs`) and its rooms' timers on the iPad's clock.
- **What it holds.** `test/document/mixed/COVERAGE.md` says, edit by edit and family by family, which scenario holds
  which line of the acceptance bar, what no scenario holds, and which faults no open pull request claims.
- **Web client.** `playwright-core`, pinned, drives headless Chromium: a browser per scenario and a fresh profile per
  person, signed in with a session cookie, typing into the real TipTap editor with key events. Helpers added to the
  page before it loads (`window.__mixed`) read the editor's document, selection and Yjs state; they write only to set
  up a fixture (`setContent`) or to run a web command for a parity check. Each browser's process ID is appended to the
  file `NIBLOFT_MIXED_PID_LOG` names, and the browser is stopped by that ID.
- **The iPad's code.** The app's own TypeScript under Node: replica storage with the Node SQLite driver, the
  connection client over HTTPS to the local server, catalog sync, the download wire, signing in again through the real
  authorization flow, and the editor screen's `DocumentEditing` opened as `sync/native.ts` opens an account's slot:
  drafts that read only while the slot can read and the replica is not a device backup's copy, a sender that sends
  only while the server's discovery document advertises Document updates and sends in the background while the app
  moves there, and the account's recovery as the slot runs it (`beginRecovery`, then `updateAccount`'s finish). The
  controller is driven by scripted `edits` batches as Swift sends them. Faults are injected in the transport: offline,
  update requests held, an update request lost before it reaches the server, a reply lost after the server applied the
  request, a read (`snapshot`, `changes`) lost or answered with its reply lost, discovery without Document updates, a
  hook that runs while a request is in flight, and a kill that abandons the replica without closing it. No React,
  simulator or native build is involved; `editor-screen.real.test.tsx`, in the default suite, mounts the screen over a
  real session.
- **Time.** The iPad runs on a manual clock in whole milliseconds; nothing sleeps to synchronise. The harness waits for
  observable states (a token stored on the server, drawn in the browser, a room closed) with a bounded poll, and steps
  over the catalog's two-second evaluation window explicitly.
- **Assertions** compare the Yjs state of the stored body, the collaboration room, the browser and the iPad (state
  vector and delete set, so a deletion counts), the text each side shows, and the replica's tables, read directly.
  Every typed run carries a unique token, so "exactly once" is a count. Tokens are counted in text decoded from the Yjs
  data (bodies, rows, snapshots, recovery updates); where data must be gone, the raw bytes of the replica's database
  file and its write-ahead log are searched as well, and each token is first shown to be findable. Blocks the iPad
  must not touch are compared by fingerprint: every Yjs item below the block, with its ID, origins, deletion and
  content, not the encoded bytes. The online scenario interleaves the two clients at random from a seed; a failure
  prints the seed, and `NIBLOFT_MIXED_SEED=<seed>` replays it.
- **Not typechecked.** The harness files (`*.mjs`, `*.mts`) are plain JavaScript that `pnpm typecheck` does not cover.
  A JSDoc `checkJs` configuration for the folder was tried; besides the harness's own untyped code it reports errors
  in the server sources the harness imports, which compile under the server's settings, not the iPad app's.

**What the harness replaces, and what that can hide.**

| In the product | In the harness | What it can hide |
| --- | --- | --- |
| The Swift editor and its controller | Scripted `edits` batches, the intents Swift sends | The controller's batching and timing, marked text, selection mapping, keys and menus. The simulator check below covers part of it. |
| iOS networking (URLSession) and reachability | Node's HTTPS client; faults on update requests and on Document reads (`snapshot`, `changes`), and offline for every `/api/mobile` request | Slow or partial responses, a body download failing on its own, the app's reachability callbacks. |
| SQLite through the app's native driver | Node's built-in SQLite on the same schema and migrations | Driver differences: locking, busy handling, checkpoints, iOS file protection. |
| The app's lifecycle | `kill()` between writes; a relaunch opens the same files; `background()` and `foreground()` as the slot handles them | A process killed inside a write, suspension, background time running out. |
| The account's slot (`sync/native.ts`): drafts, sender, `DocumentEditing`, recovery | The same classes, with the slot's gates and recovery steps written out in `harness.mjs` | Drift: a change to the slot's wiring is not followed until the harness is changed with it. The slot's queue of account work, `closeDocumentEditing`, imports and notifications are not run; the recovery journal is in memory. |
| The editor screen (`EditablePage`, `DocumentEditor`) | A display fed with the pane's deliveries and cleared on every state away from `open`, as the screen unmounts its view; the banner's inputs read directly (`editorBlock`, `editorTyped`); Retry and Discard called as the screen calls them; a batch the view computed earlier sent by the test, and its rebased batch typed by the test, as Swift would queue it | Rendering and the banner itself: `editor-screen.test.tsx` checks the banner for every state with a stand-in session, and `editor-screen.real.test.tsx` the input, card sheet and read view over a real session when access ends. Swift's own queueing of a refused batch. |
| The app's scheduler, timers and pushes | A manual clock; probes and sends run when the scenario asks. The app's own sync at launch, on reconnecting, in the foreground and with a new access token runs when the harness next settles, and the policy's deadline when the clock passes it | Work the app would start on its own at another moment, interleavings the scenario does not build, wall-clock jumps. |
| The Keychain | An in-memory vault | Keychain failures, a locked device. |
| Other people's browsers | Headless Chromium, a fresh profile per person | WebKit and Firefox differences in the web editor. |
| The production server behind its proxy | The server's code started per scenario on a temporary database | Proxy and WebSocket timeouts, several server processes. |
| Several iPads on one page | One iPad per scenario | The two-iPad sequences in [Not yet supported](#not-yet-supported) are checked against the model only. |

**Scenarios.** Pass: the scenario passes today. Pinned: an expected failure, see Known faults.

| Scenario | Assertion | File | Today |
| --- | --- | --- | --- |
| Both clients type in the same and in neighbouring paragraphs, online, in a seeded random order | All states converge; each token appears exactly once and in its typed order. | `online` | Pass |
| The browser types in another paragraph, then the iPad undoes its own typing | Only the iPad's typing goes, on every side; the browser's stays. | `online` | Pass |
| The browser types inside the iPad's typing and beside it in the same paragraph; the iPad undoes, redoes and undoes it | Only the iPad's typing goes and comes back, on every side; the browser's stays. | `online` | Pass |
| The iPad deletes a word, the browser types on both sides, then the iPad undoes the deletion | The word is back, on every side; the browser's typing stays. | `online` | Pass |
| The iPad presses Enter, joins two paragraphs, deletes over two or makes one a heading, the browser types there, the iPad types more and undoes twice | Its later typing goes; the older step is refused as `undo-unavailable` and nothing changes. | `online` | Pass |
| The web adds a table, a callout, tabs, an image and a plugin block; the iPad types, splits and joins around them, makes a paragraph after one, and tries to delete one, across one and join into one | The blocks keep their fingerprint, the browser still draws them, the iPad shows cards; the deletes and the join are refused as `protected`. | `protected` | Pass |
| The browser and the iPad type and press Enter beside the cards at the same moment | The cards keep their fingerprint; every token once. | `protected` | Pass |
| The web comments on a passage; the iPad types before, inside and after it and splits the paragraph after it | The anchor resolves to the expected passage on the server and in the browser; an untouched passage still matches its quote. | `protected` | Pass |
| The browser and the iPad type inside and beside a commented passage at the same moment | The anchor resolves to the passage with both insertions. | `protected` | Pass |
| The iPad edits offline while the web edits; the iPad reconnects | Convergence; each token once; each acknowledged row of the replica has exactly one receipt on the server, with its bytes. | `delivery` | Pass |
| Kill and relaunch: offline edits, the replica abandoned without closing and reopened with a connection; also killed after dispatch and before the reply | Every committed edit shows after relaunch and reaches the server once; the replay returns the saved outcome and leaves body, receipts, history and edit stamp unchanged. Relaunched without a connection: pinned. | `delivery` | Pass |
| A reply lost after the server applied the request | The retry has the same IDs and bytes; the replay changes nothing on the server. | `delivery` | Pass |
| The iPad types while a send is in flight | The reply acknowledges only what was sent; the new typing stays unsent until it goes out, once. | `delivery` | Pass |
| The iPad types during the back-off after a lost reply | The dispatched row is retried first, unchanged; the new typing goes under its own ID. | `delivery` | Pass |
| Killed after dispatch; after the relaunch the iPad types before the replay | The dispatched row is replayed unchanged with its saved outcome; the new typing goes under its own ID. | `delivery` | Pass |
| An update request lost before it reaches the server | Every retry has the same ID and bytes; the server applies it once. | `delivery` | Pass |
| The owner revokes access during an open session with unsent edits, also with an unsent Enter in the middle of another person's line; then gives it back | The session ends with the read-only refusal. The unsent rows stay as they were stored, locked: not shown, no recovery text, not sent, no request afterwards. No body, other row, snapshot, head or search entry is left, and no other person's token in any table, decoded or raw, but for the half line the Enter's own row holds. Access back, the edits are sent and every word is there once. | `access` | Pass |
| After a revoke, the replica's files | Neither the database file nor its write-ahead log holds another person's token, decoded or raw; with an unsent Enter, only the half line it moved, in its locked row. | `access` | Pass |
| Access ends with an unsent repair that rescued the browser's typing, by a revoke or by the page deleted for good from the trash | The unsent rows stay locked; the rescued typing is only in the repair's row, and in no other table, file or write-ahead log, decoded or raw. Nothing is sent; access back after the revoke, every word is there once. | `access` | Pass |
| Access ends with an unsent Backspace join, the page closed; the browser types in the line it took; access returns | The join's row alone stays, locked, and nothing is sent. Access back, the browser's typing is once in the joined line, on the server and on the iPad. | `access` | Pass |
| Access to three pages ends at once, one of them with a snapshot row | Nothing of any of them is left, decoded or raw. | `access` | Pass |
| Access ends while a request is in flight, before the server takes it and after it applied it | Only what never reached the server stays, locked. | `access` | Pass |
| History restore in the browser while the iPad edits offline; and while the iPad is online with the page open | Convergence; the iPad's edit at a surviving parent once. Offline, its edit inside the replaced paragraph once, in the restored paragraph (see [Edits that move text](#edits-that-move-text)); online, its edit the server held before the restore and the browser's later text nowhere. | `access` | Pass |
| Restore generation rotated while the iPad holds unsent edits | Integrating rows are sent once under the new generation with new IDs; the others are recovery text; no old ID is sent; a browser opening the page afresh writes nothing. | `access` | Pass |
| Locked page, page moved to the trash and restored | The editor turns read-only and refuses typing; in the trash the session ends and the trash hold keeps the rows; after unlocking and restoring the same IDs and bytes are sent. | `access` | Pass |
| Access ends with the page open and unsent typing: the device session revoked in the browser (`401`), sign-out on the iPad, the account deleted in the browser, the account deleted on the iPad | The pane shows nothing, has no view to type into, and nothing delivered after the end holds the page's text; no server text (the owner's, a card's, the browser's, the iPad's sent edit) in any table, file or write-ahead log, decoded or raw, each first shown findable; the iPad's typing only in its locked row; no request afterwards; the editing reads no card from memory. After signing in again the typing is sent once, and until then the app refuses to erase it. After a deletion the person can erase it, and nothing is left. | `endings` | Pass |
| The same with the space deleted (the account's slot stays) | As above, no card is read from the ended session's document, and the typing stays locked. | `endings` | Pass |
| The iPad's member made a viewer, then an editor again | Nothing is sent while a viewer, and the typing stays unsent, not recovery text; as an editor it is sent once and shows once on every side. As a viewer the person goes on reading the page with what the server has, without the unsent typing, also offline and after a relaunch. | `endings` | Pass |
| A replica restored from a device backup and launched without a connection, the browser typing meanwhile; sync acknowledges the restore | Nothing sent however long it waits, nor when the connection returns before the sync; once acknowledged the row is sent once, and both pieces of typing show once on every side. The page shows read-only (`restored`) meanwhile. | `editing` | Pass |
| The app moves to the background with unsent typing; the browser types; back to the foreground | Sent once on the way to the background; no request while there; the foreground probe pulls the browser's typing; every token once. | `editing` | Pass |
| Discovery stops advertising Document updates, then advertises them again | Nothing sent while it does not; the typing once afterwards. | `editing` | Pass |
| A batch computed against an older revision while the browser types before its target | Refused as `stale`, nothing of it applied or journaled; the batch typed again against the new revision lands right after the word it was typed after. | `editing` | Pass |
| The server refuses the send as too large (`413 document_too_large`, a page someone else grew to the limit) | The sender's block and the session read-only (`too-large`); Copy offers the typing; a Retry the server refuses again applies nothing and keeps it; after the page shrinks a Retry sends it once. | `editing` | Pass |
| The same, then Discard as the screen runs it | The typing is gone from the rows, the document and the recovery list; nothing more is sent; the server never has it. | `editing` | Pass |
| An unsent Backspace join on the iPad, the browser's typing in the paragraph it removes, and one of the next probe's reads lost or answered with its reply lost (the read for moves, the `changes` check, the snapshot it pulls) | The fault is injected where named; the browser's typing in the joined paragraph once, on every side; no recovery text. | `editing` | Pass |
| Six update requests in a row lost, then one gets through | The row stays, sent with the same ID and bytes each time, applied once. | `delivery` | Pass |
| A fresh browser opens the iPad's result | It shows it and writes nothing, also for three seconds of its own time after it synced. | `families.ipad` | Pass |
| The browser's Backspace join, Enter, deletion of the paragraph and deletion of a list, each against typing the iPad committed and has not sent, with the iPad's send before its next read and with a read first | The typing once, where it was typed, or as recovery text when that place is gone. The iPad sends strict updates here: both joins and both deletions pass in either order (the join's typing follows into the joined paragraph, the deleted paragraph's or list's typing is recovery text); both Enter cases are pinned below. | `faults` | Pass, Pinned |
| Interrupted runs' folders in the temp directory | Only the harness's marked folders of runs that ended are removed. | `leftovers` | Pass |
| The server loses text the iPad showed; the iPad signs in again with the editor closed | The text reaches the server once, without waiting for the editor, and shows once when the page opens. | `faults` | Pass |
| The server loses text that the iPad then typed into while its sends failed; sends resume | No bytes accepted twice; each token once. | `faults` | Pass |
| Two text nodes, Enter on the iPad at the end of the paragraph while the browser types at the end | Every piece of text once, on every side; one block more. | `faults` | Pass |
| Two text nodes: the iPad types at the end of a paragraph whose second text node the browser has just merged away | The typing shows once on every side, after the browser's text. | `faults` | Pass |
| Two text nodes ("wqy", then the iPad's "iqxk"): Enter on the iPad between the nodes, and inside the iPad's node, while the browser types at the end | Every piece of text once, on every side, and one block more. | `faults` | Pass |
| Backspace-join on the iPad while the browser types at the end of the second paragraph, online within one probe; and after three hours offline | The browser's typing in the joined paragraph, once, where it was typed, on every side. | `faults` | Pass |
| Enter on the iPad before a commented passage | The anchor still resolves to the passage, in the second paragraph. | `faults` | Pass |
| A paragraph after a bulleted list made a bullet | It joins the list above, on the iPad as on the web. | `parity` | Pass |
| Two iPads join the same paragraphs offline while the browser types into the joined paragraph | Every text once, on every side. | `moves` | Pass |
| Killed between the join and its repair | The relaunched iPad's sender reads and repairs before it sends; every text once. | `moves` | Pass |
| The repair runs after two reads and meets undo | Every text once, on every side. | `moves` | Pass |
| An Enter every three seconds for two minutes, the page open | A read before each send of a move; no request refused; at most 25 requests in any minute; every word once on the server. | `moves` | Pass |
| Strict updates: own typing in a paragraph the browser joins away | Refused once; the round's read and the tracker's follow; taken strict, no fallback; the typing once, in the joined paragraph. | `strict` | Pass |
| Strict updates: an item typed into a list the browser deletes | The item becomes recovery text once and is named; the page is the browser's. | `strict` | Pass |
| Strict updates: the iPad deletes a paragraph the browser typed into, no move | Delete wins, through the counted fallback (decided). | `strict` | Pass |
| Strict updates: a hard break typed into a paragraph the browser joins away | Named and lost; the text once (decided). | `strict` | Pass |
| Strict updates: an Enter every three seconds for two minutes, inside the typing just made, in the middle of a paragraph the server holds, and both without strict | Every update strict and none refused; reads before a send only for Enter in text the server holds; at most 30 requests in any minute. | `strict` | Pass |
| The faults in the table below | The correct behaviour, as stated there. | `faults`, `families.web`, `parity` | Pinned |

**Fixtures per block family.** Web-authored fixtures are the model's own (`test/document/fixtures/editor-families.json`,
written by the web's real extensions): the browser writes each through its editor, and the iPad's display must equal
the family's golden (`test/document/edit/golden/`). Each scenario then runs an iPad edit script with the expected
result of every edit, checks the iPad's display and the web document line by line, and opens the result in a fresh
browser profile, which must write and delete nothing. iPad-authored fixtures start from a page the iPad writes itself
and are checked the same way. Atoms, cards and protected content have no iPad-authored fixture: the model cannot
create them. All pass.

| Family | Web-authored, edited on the iPad | Written on the iPad |
| --- | --- | --- |
| Paragraphs | Typing, replace, split, join, alignment and colour kept | Paste, replace, split, join |
| Headings 1–3 | Type changes both ways, Enter at start and end | The same |
| Bulleted, numbered, to-do lists | Check, indent, outdent, Enter on an empty item, Backspace at the start | Items made with Enter, indent, check, Enter on an empty item |
| Quotes | Enter, Backspace lift, a new quote, typing in a quoted list | A line put in a quote, Enter inside it, a list in it |
| Callouts, in all their forms (colour, no emoji, holding a list, nested, in a list item) | Typing, Enter, Backspace, a type change and a list inside; a line put in one and taken out; every emoji and colour kept | A line put in one, two more taken in with Backspace, a to-do in it, a line taken out of its middle |
| Code, in all its forms (no language, wrapped, empty, tabs, an empty last line, over 200 lines) | Typing, Enter, Tab, a paste of two lines, leaving it with Enter, a line made code; every language and wrapping kept | A line made code, lines added with Enter and paste, a tab, leaving it both ways, code in a callout |
| Dividers | Insertion, deletion, Enter on a divider | Insertion, Enter on one |
| Hard breaks and marks | Toggles, overlapping marks, links, colour, a hard break, typing in a mark | Overlapping marks and a hard break |
| Inline atoms | Mentions, dates, page links, link chips and inline maths: deleted as a unit, text typed beside them, the others kept; Enter between atoms and before a page link splits each paragraph once | — |
| Mentions of a group | Typed beside, split, joined, made a heading and plain text: every attribute kept | — |
| Cards | Every block the iPad shows as a card: kept item for item (fingerprint), Enter after one, deletes refused | — |
| Toggles, in all their forms (heading levels, a colour, an empty title, empty, nested, in a list item) | Typing in titles and in what they hold, Enter in an open and in a closed one, a list and a mark inside, one made and three taken away; every level and colour kept | A line made one, lines, a to-do and a toggle in it, leaving both with Enter, one taken away |
| Link cards, contents, in all their forms (nested, in a list item, over 200 lines) | Shown as cards: an edit above and below each one, Enter on it; deleting it, writing in it and joining into it refused; kept item for item and with every attribute | Text that looks like one stays text |
| Content of a newer web version | Unknown marks, attributes, inline nodes and blocks, stored through the server: kept item for item, edits on them refused. The web opens the page without writing | — |

**Parity with the web.** `parity` makes the same edit on two copies of a fixture, on the iPad as an `edits` intent and
in the browser with keys or the web's command, and compares the two documents: Enter at the start and end of a
heading, Enter at the end of a list item and in a quote, Backspace at the start of a paragraph, of a later list item
and of a quote inside an item, Tab and Shift-Tab, and the block type menu's quote, divider and list kinds. In and beside
callouts: Enter, Backspace at the start of the first line, of the line after one and right below a nested one, and the
menu's Callout on a paragraph, on a heading and in one.
In and beside code, each followed by typing: Enter in the middle, at the start and at the end, the third Enter that leaves
it on the page and in a callout, a quote and a list item, Shift-Enter, Tab and Shift-Tab at the caret and over lines,
Backspace at its start and below it, a paste of two lines, and the menu's Code block and Text. In toggles, each followed
by typing: Enter in the title of an open, an open and empty and a closed one, Backspace at the start of the title, and on
the empty line Enter made, in one and below one.
All pass but the list join below.

**Known faults.** Each is reduced to its smallest sequence in the scenario's comment and kept asserting the correct
behaviour as `it.fails`, through `pinnedFault` (`test/document/mixed/expect.mjs`): the scenario ends by passing one
observation to `check`, and counts as the expected failure only when that observation equals what the fault produces
today. Any other error, an observation that is neither the fault's nor the correct one, a scenario that ends without
its observation or has not reached it before the test's timeout, and the correct observation itself all fail the
test; the reason is printed. Each runs alone by its name, for the fix that will use it.

| Scenario | Fault today | Correct, after a fix | Where |
| --- | --- | --- | --- |
| Backspace-join in one browser while another types at the end of the second paragraph (control; the iPad's form passes) | The other browser's saved typing shows nowhere. | The typing in the joined paragraph, once, where it was typed. | The web editor (y-tiptap's diff of the two paragraphs). Yjs has no move. |
| Enter in the browser before a commented passage (control; the iPad's form passes) | The comment's anchor resolves to nothing, and the browser highlights nothing. | The anchor still resolves to the passage, in the second paragraph. | y-tiptap deletes the text after the caret and writes a copy; the anchor's relative positions point into the deleted items. |
| A paragraph between two bulleted lists made a bullet | The iPad joins the list above only; the web joins both. | The iPad joins both too. | `convertToList` in `edits.ts`: joining the list below as well recreates its items, a move this change leaves out. |
| The browser presses Enter in the paragraph before the iPad's committed, unsent typing; both orders, with strict updates | The typing stays in the first paragraph, after the text before the Enter, away from the word it was typed after. | The typing after that word, in the second paragraph. Decided: shared behaviour with the web, kept pinned (see [Known differences from the web](#known-differences-from-the-web)). Strict updates change nothing here: nothing is hidden. | y-tiptap moves the text after the caret by deleting it and writing a copy; the iPad's typing is anchored to the deleted items' left neighbour. |
| The iPad takes a link off that an earlier server wrote while the browser types in its line; both orders. Two browsers end the same | The link is back on its words. After a single key, inside the link or elsewhere in the line, the rest of the line is linked too, and stays so until a person takes it off; a second key typed before the removal reaches that browser ends the link after its words. No text is lost. | Nothing in the line is linked. | The web editor (y-tiptap). A link has six attributes. Earlier servers' converters left out `title` and `icon` (Markdown imports, pages written over the API or by an AI agent, capture, HTML and Notion imports), and the demo and pages given to the API as the editor's JSON often had the address alone. Links made in a browser before version 0.2.0 lack `icon`. The browser reads such a link with the missing ones filled in, and writes all six over it at the next key in that line, which puts the link back. The iPad cannot tell that from a person setting the link anew. The server now stores every link it writes with all six, so this is left for links stored before, until a browser has written their line again. A cure for those: y-tiptap keeps the stored attributes of a mark nobody changed, or the server completes stored links once. The iPad keeps them ([document model](../../../../../packages/document-model/README.md#design-and-invariants)), so the reverse, a browser that takes a link off while the iPad types in it, is right for every link. `together.links`, "FAULT: the iPad takes a link off that is stored without all its attributes ...". |
| One side changes a link's address while the other takes the link off or deletes its words; both orders. Two browsers end the same | The text after the link, up to the end of the line, is linked to the old address. No text is lost. | Only the link's own words are linked, or nothing. | Yjs: a changed format ends with the value that was there before. The change puts the old address after the link's words and relies on what follows to end it; the other side has removed that end. It happens with any link, however it is stored. `together.links`, "FAULT: the iPad takes a link off or deletes its words while the browser changes its address ...". |
| The iPad and a browser give the same block the same type, move the same line down, or indent, outdent or lift the same list item, and the browser's edit arrives first | An empty line stays beside the text on every side: a heading, a paragraph or an item of the kind both made. Nothing is lost and nothing shows twice. | One block. | Each side makes a block and copies the text into it. The iPad then takes back its copy (a settle, [Edits that move text](#edits-that-move-text)), which deletes characters and not the block they were in. A join of two lines makes no block and leaves none. `together.moves`, "FAULT: both sides make the same edit that moves text, in every family, and no empty line is left ..." and "FAULT: both sides move the same line past the same neighbour, and no empty line is left ...". |

**Shown to fail.** Each change below was made to product code for one run of the whole suite (from `endings` on: of
the files named) and reverted afterwards; every one turned at least one scenario red. A pinned fault whose observation
changes counts as red too. Where the count is 1, that clause rests on one test alone, marked "one test": a change that
breaks or deletes it leaves the clause unguarded. The rows about ending access were measured before unsent edits were
locked, when they became recovery text.

| Change to product code | File | Red scenarios |
| --- | --- | --- |
| Merging unsent rows drops the third row's update | `journal.ts` | 20: offline, history restore, every family, protected blocks |
| Merging unsent rows keeps only the first row's update | `journal.ts` | 24: as above, and the online scenario |
| A journal write that several batches joined commits only the first | `journal.ts` | 21: families, protected blocks, revoke, history restore |
| Dispatched rows merge with later rows under a new ID | `journal.ts` | 2: typing during the back-off, typing before the replay after a kill |
| A reply also acknowledges rows written while the request was in flight | `send.ts` | 1: typing while a send is in flight |
| A reply lost in transit counts as applied | `send.ts` | 4: lost reply, typing during the back-off, request lost before the server, and the pinned second-ID fault |
| An acknowledged row is queued again under a new ID | `send.ts` | 13: delivery, revoke, lock and trash, history restore online |
| Enter in a paragraph with inline atoms keeps the whole text in the right half | `packages/document-model/src/edits.ts` | 1: Enter between inline atoms |
| A split leaves the moved text in the first half | `edits.ts` | 5: families, protected blocks, comment anchor, and the pinned comment fault |
| An edit may cross unknown content | `edits.ts` | 1: newer web version, edited on the iPad |
| Typing rewrites the character before the caret as a new item | `edits.ts` | 3: comment anchor, families |
| Inserting a block after a card writes the card's attributes again | `edits.ts` | 1: protected blocks |
| Enter rewrites the first half's text as new items | `edits.ts` | 1: comment anchor |
| Ending access keeps the page's acknowledged local rows | `storage/base/purge.ts` | 5: every revoke form |
| Ending access keeps the page's remote rows | `purge.ts` | 3: revoke forms |
| Ending access keeps the page's snapshot row | `purge.ts` | 1: several pages at once with a snapshot row |
| Retired search entries of pages revoked together are never deleted | `search/indexing.ts` | 1: several pages at once |
| The search index is never optimised after a page is removed | `indexing.ts` | 6: every revoke form |
| The recovery update also keeps the unsent rows' Yjs bytes | `document/edit/access.ts` | 2: revoke with an unsent Enter, the write-ahead log after a revoke |
| The account recovery's scrub keeps downloaded bodies, search entries and acknowledged rows | `account/recovery/flow.ts` | 3 of `endings`: revoke (`401`), sign-out, account deleted in the browser |
| The editing keeps destroyed documents and reads cards from them | `document/edit/editing.ts` | 4 of `endings`: revoke, sign-out, both account deletions |
| The editing keeps the document of a session that ended while its pane is open, and reads cards from it | `document/edit/editing.ts` | 1 of `endings`, one test: the space deleted; 8 tests of `editing.test.ts` |
| A viewer's session opens editable | `document/edit/session.ts` | 1 of `endings`, one test: made a viewer |
| The sender sends nothing when the app moves to the background | `send.ts` | 1 of `editing`, one test: background |
| The sender ignores discovery's Document updates | `send.ts` | 1 of `editing`, one test: discovery without updates |
| A batch naming an older revision is applied | `document/edit/controller.ts` | 1 of `editing`, one test: the stale batch |
| Retry leaves the sender's block in place | `send.ts` | 1 of `editing`, one test: Retry after the page shrinks |
| A move is sent unrepaired when the page's stored body is gone | `send.ts` | 1 of `access`, one test: the join sent after access returned; 2 tests of `locked-reads.test.ts` |
| The sender tries its reads while the policy has not been read | `send.ts` | 1 of `locked-reads.test.ts` |
| Discard keeps the rows | `document/drafts.ts` | 1 of `editing`, one test: Discard |
| The session does not repair this iPad's typing a browser moved away, after a read | `session.ts` | 1 of `faults`, one test: the browser's join with a read first |
| The sender counts the rows as applied at the fourth lost reply in a row (the re-check's X7) | `send.ts` | 1 of `delivery`, one test: six lost requests; 7 tests of `journal.test.ts` |
| The browser writes an attribute 1.5 seconds after a page's text shows (the re-check's W1) | `apps/web/src/editor/blockAttrs.ts` | 6 of `families.ipad`: every family opened by a fresh browser |
| The screen keeps the native input after the session leaves `open` | `DocumentEditor.tsx` | 1 of `editor-screen.real.test.tsx`, one test: the catalog ends access |
| The read view serves its cached blocks once the replica has no readable copy | `document/read/load.ts` | 2 of `editor-screen.real.test.tsx` |

Not shown to fail: three changes passed every test they were run against. DocumentEditing no longer reopens a restored
session when sync acknowledges the restore: the catalog write that comes with the acknowledgement reloads the session
anyway, so the backstop is not isolated. A failed read stops the probes, and a lost pull marks the page too large for
good: in the read-fault scenarios the read that fails is the sender's read before a send, made while update requests
are held, and the session's pull right after it still brings the browser's typing; those scenarios guard the outcome,
but no change was found that they catch.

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

No cost of the [move tracker](#edits-that-move-text) on a keystroke could be told apart from the spread between runs.
In `session.measure.test.ts` (Node, 300 keystrokes, a shared machine with a load of 7 to 10), eight alternating runs
of `main`'s session and model against this one gave medians of 0.52 and 0.56 ms for one block, 7.47 and 9.00 ms for
the 5,000-item list and 7.29 and 8.17 ms for the long Document. The same code varied by up to 2.5 ms from run to run:
six more runs of this change gave 7.7 to 9.4 ms for the list, against 7.6 ms for `main` in between, and this change
measured within that spread with the tracker not listening (7.7 and 8.9 ms), with `main`'s model edits (7.9 and
8.8 ms) and with an editing document that collects garbage (7.6 and 7.9 ms). A quieter machine is needed to measure
below a millisecond. This holds for keystrokes; reads and repairs cost what "Edits that move text" gives.

## Edits that move text

Yjs has no move. An edit that changes a paragraph's shape (Enter, Backspace at a block's start, a heading or list
conversion, indenting) deletes Yjs items and inserts copies of their content elsewhere. Another device that has not
seen the edit yet keeps writing into the originals. An insert whose parent node is deleted is deleted on arrival on
every replica, and the server collects it at once (`gc`), so once the server has applied the deletion the text is gone
for good: no snapshot carries it again. This section is the design that removes or narrows the faults this caused,
written before the code.

### Why each fault happened

| Fault | In Yjs items |
| --- | --- |
| Typing into a text node the browser merged away | A paragraph holds two text nodes, A then B, B created by the browser. When the browser draws A, y-tiptap's `mergeNextYText` appends B's text to A as new items and deletes B. The iPad, before its next probe, types `z` at the end of the paragraph: the model's `replace` picks the last text node, B. The server integrates `z` into the deleted B, deletes it on arrival and collects it. |
| Enter in a paragraph with two text nodes duplicates text | The iPad presses Enter in B (or between A and B): `truncate` deletes the characters (or the whole node B) after the caret and `split` inserts a copy in a new paragraph. The browser, typing at the end meanwhile, rewrites the paragraph through `updateYText`: it copies B's text into A and deletes B. Both copies are new items; both survive. |
| Backspace-join loses the other person's saved typing | `join` deletes the second paragraph (its element, text node and characters) and appends a copy of its text to the first. The browser's typing is a new item whose parent is the deleted text node: deleted on arrival. Offline the window is the whole time offline; online it is one probe. |
| Enter before a commented passage orphans the comment | A comment anchor is a pair of relative positions on characters. `split` keeps the left half in place and copies the right half, so the anchor's characters are deleted copies' originals. |
| A paragraph next to a bulleted list made a bullet | `convertToList` always wraps the paragraph in a new list; TipTap's `toggleList` joins it to an adjacent list of the same kind. |

### Options considered

- **Model only: treat adjacent text nodes as one run and delete characters, never a text node.** Removes the text node
  deletions the iPad's own edits make, but a join must still delete a paragraph, and the browser's merge and rewrite
  delete nodes whatever the iPad does. It narrows the first two faults and leaves the join.
- **A single repairer for two-node paragraphs**, as this README planned under Not yet supported. The browser merges its
  own second node at its next render, so an iPad that merges too races with it and both copies survive.
- **Recording each move with its journal row** (a column or table). Exact, but it changes the replica's schema, the
  record must follow rows through merging, renumbering and reconciling, and it must outlive the acknowledgment. It
  also cannot describe the other side's moves, which the first fault needs.
- **A change on the web or the server** (the binding, or the server transforming updates). Outside this change's
  reach; not needed for the iPad's own edits.
- **Chosen: infer moves from the Yjs transactions, and repair when server state arrives.** No new table or column: the
  same inference runs on a local edit, on an unsent row replayed when the session builds, and on server state as it is
  applied, and what it writes is stored like any edit (What is stored, under As built). What the server is known to
  hold (its state vector and delete set at a read, and the rows it acknowledged) decides every repair, so two iPads
  decide alike.

### The design

1. **Moves.** For one transaction, the content units (UTF-16 code units of text, inline embeds, child nodes) it
   deleted that existed before it, and the units it inserted, are grouped into runs (consecutive in their parent).
   A deleted run is matched to an inserted run when one equals a stretch of the other, or they share a stretch of at
   least four units. Another device's deletion of a node together with an equal copy written in the same read is a
   move whatever its length: that is what a cut and paste or a drag looks like, and the iPad cannot tell it from
   deleting the text and typing it again within one read (decided in review). Each matched unit is a move from its
   source to its copy. Own moves come from the iPad's edits, undo and redo steps and its replayed unsent rows (the
   row's own delete set says what it deleted); other moves from server state.
2. **Deleted items keep their content.** The editing document and the sender's scratch documents do not collect
   garbage (`gc: false`), so an insert into a node the iPad deleted arrives with its text and its neighbours.
3. **Repairs**, each a transaction in `DOCUMENT_REPAIR_ORIGIN` that the session journals as a row with no typed text:
   - *Rescue*: content another device added inside a node the iPad moved, that the server holds and has not deleted,
     is copied after the copy of the nearest moved unit before it (or before the copy of the nearest after it).
   - *Settle*: when the server has deleted a unit the iPad moved and that move has not reached the server, the iPad
     deletes its copy. The server applies moves one at a time: of two devices that moved the same text, the first to
     reach the server keeps its copy, the other sees the source deleted and drops its own. Unless the other device's
     copy may be in a node the iPad removed (any character the copy shares with such text, the copy decided whole) and
     no rescue shows it (below): then the iPad's copy stays. And unless something of another device arrived collected
     and the copy's text is not seen in what the server shows: then its characters stay too (below, "A copy whose text
     the server may show nowhere").
   - *Follow*: the iPad's own typing, not yet acknowledged, that ended inside a node another device moved, where a copy
     of that node's content is found, is copied after that device's copy of the unit before it.
   - *Put back*: a paragraph the iPad joined into another one, unsent, is written again where another device deletes that
     other one. The server still shows it, and only the join takes it away ("A line put back", under As built).
   A rescued or followed item is also listed in the repair's delete set (it is deleted already, so this changes
   nothing anywhere), which makes the repair a move of that item: after a relaunch, the replayed row shows it was done.
4. **When.** After every snapshot or newer body the open session applies, and after each build. And before sending:
   when the page has a move that has not reached the server, or unsent typing in a text node that follows another text
   node or in a paragraph holding nothing the server holds, the sender first asks the open session to pull. With no
   session open, when an unsent row makes a node or both inserts and deletes (typing alone goes without a read, as on
   `main`), it builds the page from the replica, fetches a snapshot, and stores the part it lacks as a remote row
   together with the repair in one write.
5. **Model edits.** Enter keeps the longer half in place (a comment on that half keeps its anchor). `truncate` deletes
   characters and keeps text nodes. `convertToList` joins the list above, or else the list below, when it is of the
   same kind.

### As built

The rule behind every choice below: when the tracker is not sure, it does nothing, and the loss is the one `main` has.
A repair rests on what the iPad knows (its own edits, the rows the server acknowledged, what a read returned), never on
a guess about what another device saw.

- **Inferring moves** (`MoveTracker` in `packages/document-model/src/moves.ts`). A deleted run and an inserted run
  are compared only when the deleted run lies in a node the transaction deleted, or the inserted run in a node it
  created: text replaced inside one live text node is never a move. Every transaction first takes runs found whole in
  another.
  - *Own transactions* (the iPad's edits, undo and redo steps, replayed rows and repairs) keep the looser passes. For
    the text of a replayed row they are the fallback only: its record says what moved ([Records of
    edits](#records-of-edits)). The passes: a common stretch of at least four units (`MIN_PARTIAL`), then the units two
    runs share in order with few others between them (at most a quarter of the shared units, two at least, while the two
    stretches hold at most 250,000 unit pairs, `MAX_NEAR`), as when an undo of a join restores text with typing inside
    it. They decide only which of the iPad's own copies holds which of its own text.
  - *Another device's transactions* are a move only on evidence covering a node: stretches of at least two units
    (`MIN_STRICT`), compared pair by pair while the transaction holds at most 64 pairs of runs (`ALL_PAIRS`; a larger
    one finds only whole runs), and a match is kept only while the matches together cover more than half of its deleted
    run and more than half of each inserted item its copy lies in. A browser that deletes a paragraph and writes an
    unrelated one sharing a few characters moved nothing. A node another device deletes together with an equal copy
    written in the same read counts as a move whatever its length, down to one character (decided in review): a cut and
    paste or a drag looks like that, and the iPad cannot tell it from deleting the text and typing it again elsewhere
    within one read. The iPad's unsent typing in that node then goes into the copy, beside the text it was typed after,
    and shows once; on `main` it is lost. Typing the server acknowledged stays out of it: delete wins. Pinned in
    `moves.rules.test.ts`, "decided: another device deletes a paragraph and writes an equal one". So does different text
    sharing more than half of each in stretches of two units or more, written in the same read (decided in review): a
    browser rewriting a paragraph looks like that, the common case, which must keep working, and the typing was never
    sent. It lands where its nearest shared character maps to, inside the other person's new text, so it can end
    mid-word, and shows once; `main` drops it. Pinned in `moves.rules.test.ts`, "decided: another device deletes a
    paragraph and writes a similar one". What is left is matched against what each insertion wrote in clock order, since
    y-prosemirror writes a copy and then typing inside it. A match extends over text the iPad deleted before that the
    other device still had and copied too (`deletedAlready`), and over text an own move took that the other device
    copied from the original (`movedAlready`). Such units count toward coverage and pair nothing. Own units the server
    does not hold are left out of another device's deleted runs: it cannot have had them. Text another device typed and
    moved before the iPad read either reaches the iPad without its text, as the server collects deleted content: the
    copy matches only what was there before.
  - *Bounds.* A transaction of more than 200,000 units, deleted and inserted (`MAX_UNITS`), infers no move: delete
    wins, as on `main`. Matching one transaction compares at most 4,000,000 units (`MAX_WORK`) and keeps what it found
    by then. Chains of copies are followed for 32 steps (`MAX_CHAIN`); 20,000 deleted nodes (`MAX_DELETED_NODES`) are
    kept; one repair writes at most four rounds (`REPAIR_ROUNDS`), as a rescue can anchor at a copy the round before
    wrote.
  - *What a long session keeps.* The records below are bounded, and the oldest goes first, since the newest are the
    ones a read is still to settle. What it forgot works as without the tracker:
    - Own moves: at most 2,000 (`MAX_MOVES`), holding at most 100,000 pairs of a unit and its copy between them
      (`MAX_PAIRS`, about 160 bytes a pair). The oldest moves are forgotten whole, never the newest however many pairs
      it holds. A forgotten move settles nothing, calls for no read, and its copies count as the iPad's typing: under
      [strict updates](#strict-updates) a refused batch that hides one of them falls back, as its text is in no row's
      typed text. Pinned in `moves.budget.test.ts`: two joins of 50,000-character paragraphs are both kept, and three
      of 40,000 keep the last two, the first, forgotten, settling nothing when the browser moves its text too, which
      then shows twice, as on `main`.
    - Another device's copies: at most 100,000 ranges of consecutive units (`MAX_OTHER_COPY_RANGES`, a `RangeBudget`).
      A piece whose copy is forgotten counts as that device's typing: a paragraph an own move removed is not made
      again for it ("another device's text moved into a paragraph an own move removed", in `moves.rules.test.ts`), and
      the piece goes with the paragraph, as on `main`.

    Not bounded: the indexes from a copied unit to its copy, the iPad's own (`ownIndex`) and another device's
    (`otherIndex`), and from what an own undo or redo wrote again to what it replaced (`rewrittenFrom`). Each keeps an
    entry per range of consecutive units copied to consecutive units, so at most one per unit copied, and drops entries
    only when a rebuilt document is attached (`forgetMissing`). They grow with the session, as the editing document
    does, which keeps deleted content. What the replayed rows' records told of copies (`recorded`, `broughtBack`, their
    ranges), what those rows deleted (`rowsDeleted`) and the copies no record explains (`untold`, both an entry per unit)
    do not grow: they cover the rows the page was opened with. The copies a settle left (`keptCopies`, `unseenCopies`) are
    not bounded either, and keep an entry per unit, not per range: about 30 bytes a character left. The 16 MB that the
    budget on pairs allows would take some 550,000 characters shown twice on one page in one session.

    What the replayed rows tell of a line put back is not pruned by `forgetMissing` either: the moves whose copies are
    gone (`goneMoves`, at most `MAX_PAIRS`), text whose move is not sure (`doubtful`) and copies without a known source
    (`unsure`), both with the bound of another device's copies, and one entry for each line put back and deleted again
    (`deletedAgain`). Only a replayed row adds to them, so the rows stored when the page was opened bound them.

    Measured as the heap after a collection (Node, `--expose-gc`, one run each, an editing document that keeps deleted
    content, Vitest's module cache off), against the same document with no tracker:

    | A session of | No tracker | Tracker before the budgets | Now | Kept now |
    | --- | --- | --- | --- | --- |
    | 2,000 Enters and Backspaces on 400-character paragraphs | 23 → 29 MB | 23 → 85 MB (400,000 pairs) | 23 → 48 MB | 100,000 pairs in 500 moves, 4,000 `ownIndex` entries |
    | A join that keeps copying a growing paragraph, 500 times | 15 → 29 MB | 15 → 2,154 MB (12.5 million pairs) | 15 → 45 MB | 99,905 pairs in 5 moves, 1,500 entries |
    | The 2,000 cycles on paragraphs typed backwards one character at a time, whose units make no range | 100 → 108 MB | | 100 → 133 MB | 100,000 pairs, 202,000 entries |
    | The browser's 2,000 Enters and Backspaces, each read and repaired on its own | 31 → 41 MB | | 31 → 42 MB | 2,000 `otherIndex` entries and ranges of its copies |
    | 2,000 rounds of typing, undo and redo | 15 → 20 MB | | 14 → 19 MB | 2,000 `rewrittenFrom` entries |
    | 500 joins of 400 characters, each left whole because the browser hid the text | 14 → 18 MB | | 14 → 42 MB | 200,000 `unseenCopies` entries, 100,000 pairs |
    | 1,000 of them | 14 → 20 MB | | 14 → 49 MB | 400,000 `unseenCopies` entries, 100,000 pairs |
- **Held text.** Own text is held from the moment the server acknowledges its row (`acknowledged`: in the live session,
  and when a build replays acknowledged rows) or a read shows it (`serverHolds`, called before a read's or a newer
  body's state is applied). A build holds what every row of server state deletes as well, since the server had it: own
  text the server took though its reply was lost, which the live read held by its state vector, stays held when the page
  opens again before the row is resent. Held text never follows a copy, and a paragraph removed holding it is never made
  again: another device that removed it could see it, so delete wins. Only own text not yet acknowledged follows. Typing
  made offline in a paragraph another device replaced, a history restore for one, is kept in the restored copy of that
  paragraph's text, since no other device saw it. Typing sent into a node the server had already deleted is deleted
  there on arrival and stays lost ([What remains](#what-remains)).

  The same is decided for a settle: acknowledged own text is held, a delete wins, as between two browsers. When the iPad
  moved a paragraph with typing of its own that the server had and the browser had not read, and the browser joins or
  deletes that paragraph, the iPad's copy settles, and that typing goes with it: the browser's copy holds only what the
  browser had read. In the stale walk this is the larger half of what settles lose. The design measured it with its
  prototype of the rule below, not with the rule as built: 1,947 copied characters in 624 of 4,880 seeds, against 433 in
  116 for the copies collected on the server. The prototype kept 1,444 of the 1,947 as well, where something else
  arrived collected; the other 503 settled. A variant that also keeps the iPad's own typing when the text around it
  shows without it (`once8Own` in the design) was measured and not built.
- **Text another device had.** A text node or paragraph another device deleted holding text it could have had takes
  what is in it along, the iPad's unsent typing included, unless a copy covering most of it carries that text. Text it
  could have had: another device's, own text the server held, and text the iPad deleted whose deletion the server did
  not have at the last read (`heldDeletedText`, from the read's delete set).
- **Rescue and follow.** A piece goes after the copy of the nearest moved unit in its text node, else in the text nodes
  before and after it in its paragraph. Pieces with one anchor are written as one rescue, in their order. With no copy
  around it:
  - own text in a text node another device merged away goes to the end of the text node before it, or the start of
    the one after it;
  - another device's text in a text node an own undo removed (undoing the typing that made it) goes there too, or into
    a text node made again in its place;
  - own text in a paragraph another device removed while it was empty there, and another device's text moved into a
    paragraph an own move removed, get the paragraph made again in its place, with its name and attributes. An own
    deletion with no copy (Backspace over a whole paragraph) counts as such a move.
- **Node copies.** A node a repair copies (`cloneVisible`) holds what the node showed and nothing else: its live items,
  or for another device's node what the server shows; never the source of a move, whose text is in its copy already.
  A repair row decodes to no deleted content (`moves.rules.test.ts`, "a node copy holds what the node showed, once").
- **Undo and redo.** An undo or redo writes what it brings back as new items, and Yjs notes the link only on the item
  it replaced (`redone`). When it undoes an own move by deleting the move's copy, what it writes is a move of that copy
  back (`noteRewritten`): another device's join of the copy meanwhile carries the text, and its deletion of the copy
  holds. When nothing copied it, what it writes of held text is held (`rewritesHeld`).
- **Settle.** A settled copy takes with it the copies later own moves made of it (Enter in a joined paragraph, undoing
  a join, a redo), up to 32 steps. A rescue's own copy settles too while the own move that caused the rescue has not
  reached the server and the server deleted its source.
  A send can merge two rows after the server took the first of them and the reply was lost. A line that is gone there
  can then be gone because the first one deleted it. So the copies of a row settle only while the server holds nothing
  of the row, not only while it lacks its end (`start` of a `Move`). What the person typed in a row (`typed` in the
  journal) never settles: edits merged into one row can read like a move. It is known as the line's copy all the same,
  as what somebody types into the line goes there. Pinned in `moves.settle.test.ts` and, on whole pages,
  `merged-rows.pages.test.ts`.
- **A copy the other device may have hidden.** When the browser moves text the iPad moved too into a paragraph the
  iPad removed, that move deletes nothing the iPad still shows, so it is not inferred; its copy arrives inside the
  removed paragraph and goes with it once the iPad's change reaches the server. A settle there would leave the text
  nowhere. So a copy about to settle first looks for its text among what the server shows and the iPad has hidden:
  units another device added inside a node the iPad removed (rescue candidates). Its possible copies are the units
  with its character inside the longest stretch its text shares with that text, one unit or more, all of them where
  several tie (`hiddenCopies`), and a stretch of copies is decided whole: when any unit of it has a possible copy,
  every unit of it waits on the possible copies of all. With none, it settles as before. Otherwise it waits for the
  repair's rescues: it settles if they showed a possible copy, as before, and stays, as without the tracker, if they
  showed none. No later read settles a copy that stayed, or a copy made of it (`keptCopies`). Comparing costs the
  copies' units times the hidden units; past `MAX_WORK`, every hidden unit with a copy's character is a possible copy.
  The first version needed a shared stretch of two units and decided unit by unit, so a unit outside the stretch the
  two copies still shared settled: the browser typing Q inside its copy of "XYZ" left "AlphaYZ", where `main` keeps
  "AlphaXYZ". The review's correction (one shared unit, a stretch decided whole) keeps `main`'s outcome there; the
  browser's own edits to its hidden copy go with the paragraph the iPad removed, as on `main`. Pinned in
  `moves.rules.test.ts`, "the iPad joined text away that the browser joined into a paragraph the iPad removed", and
  timed in `moves.budget.test.ts`. In the walk, the correction changes three seeds, all in 6001-6400 with `extended`
  ([What remains](#what-remains)).
- **A copy whose text the server may show nowhere** (`keepUnseen`). That the server deleted the source says another
  device moved the text or deleted it, not that its copy shows. A copy written into a node already gone on the server
  is collected there at once, and a read then says only that so many units of that device are gone: the same bytes as
  when it joined the text and deleted it after. A settle there would leave the text nowhere, on every device. So:
  - With nothing of another device collected since the state the server was last known to hold, nothing can be hidden:
    a copy settles as above, and nothing is compared.
  - With anything collected, a character settles only where the tracker sees it in text that arrived in the same window
    and that the server shows, each shown character standing for one deleted character. It looks for stretches of at
    least 8 characters the two share (`MIN_SEEN`), the longest first; then, for short text, for matches by the standard
    for another device's moves (`matchRuns`). Such a match counts only when it takes the deleted text of a text node
    whole, and is, with what else moved there, more than half of the text it lies in, or when the same two share a
    stretch of 8 as well (then each such match counts, any piece of 2 characters or more, wherever in the two it lies):
    "Buy eggs and butter", newly written, is not "Buy milk and bread" moved.
  - Characters are counted as Yjs counts them, by the UTF-16 code unit, of which an emoji is two. What is matched already
    is marked by the unit too, so text with emoji goes by the same rules as any other, and is lost where any other is
    ([What remains](#what-remains)). Half of an emoji makes no match: two emoji often share one half (😀 and 😃), and by it
    typing was written into the middle of an emoji, and hidden text was taken for shown. What is drawn as one sign but
    written as several characters (a flag, a family, a skin tone) is several characters here, and typing that follows a
    move can land between them, as it can within a word. Pinned in the model's `moves.emoji.test.ts` and
    `moves.emoji.review.test.ts`.
  - What stands between the texts compared, and for each character that is matched already, are two characters that none
    of them holds, since a page can hold any. That goes for every comparison the tracker makes, also where it infers a
    move (`masksFor`): with U+FFFF and U+FFFE there, whatever the texts hold, one character counts for two
    beside them, and hidden text goes that should stay, or unsent typing goes with a paragraph that was moved. U+FFFE
    comes with text taken from a PDF: PDFium, the PDF engine of Chrome and other programs, writes it for a hyphen that
    splits a word at a line's end and for a glyph it has no character for
    ([`cpdf_textpage.cpp`](https://pdfium.googlesource.com/pdfium/+/refs/heads/main/core/fpdftext/cpdf_textpage.cpp)),
    and while Chrome's viewer drops it when it copies, another program need not; for U+FFFF no such source was found. A
    page that holds every character there is, or all but one, leaves none to put there. Nothing is matched then, and it
    goes as without the tracker: a copy about to settle stays, so its text can show twice and none is lost; what another
    device typed into text the iPad moved is lost, and text both moved shows twice; and the iPad's unsent typing in text
    another device moved goes with it. With U+FFFF and U+FFFE there whatever the texts hold, the tracker still found
    such moves, whether one character was free or none, beside the false matches above. It takes the texts of one save
    that hold, between them, all but one of the 63,488 characters that are not half of an emoji (a half is not used for
    this, as halves are compared in a way of their own). Pinned in the model's `moves.characters.test.ts` as well.
  - What stands for an embed, a text node or a node of some name in the texts compared is likewise a character that none
    of them holds, one for each kind there is among them (`standInsFor`), and never half of an emoji. Each kind has a
    usual one (U+FFFC for an embed, U+E000 for a text node, U+E100 and up for nodes by name) and gets another only where
    a text, or a kind before it, has that one. When these were fixed, the same character typed as text was taken for
    that node, moved, and vanished with it: the iPad deleted a line and typed U+E000 in one unsent step, the browser
    deleted that line too, and the character was gone. Icon fonts use that range. There were 5,888 for names, so of more
    names than that two counted as one; now none do. No match depends on which character it is, but the search for
    hidden text also spends a little work on stretches whose hashes are equal by accident, so other characters would end
    it a few units of its 4,000,000 earlier or later; the usual ones keep that where it was
    (`moves.standins.work.test.ts`). A page that leaves too few characters for its kinds is not compared, as above. The
    iPad's own join or split also compares a paragraph and its text node, so it takes four free characters where it took
    two, and with fewer what another device typed into the joined line is lost. What another device wrote takes two, or
    three with an embed; text the iPad had deleted in the line before counts among the texts too
    (`moves.standins.every.test.ts`). Pinned in the model's `moves.standins.test.ts`, each scene with such a character
    beside the same one with a letter.
  - Text moved from elsewhere stands for its own source, not for a similar line the iPad joined. So what the server
    deleted anywhere on the page in that window is looked for too, and the longest stretches come first: moved text
    shares no longer one with a similar line than with its source, also when the browser typed into it. Shorter text is
    matched to what was deleted elsewhere first: "Milk" is found whole in an "Oat Milk" the browser moved and typed in,
    while the "Oat Milk" it came from no longer is. Without this, a "Call the dentist about Ben" the browser joined
    elsewhere in the same read stood for the hidden "Call the dentist about Anna", and "AlphaAnna" was left. It reads
    the page's whole delete set, only when a read brings something collected: about 20 ms for a million deleted
    characters in one stretch, and for 100,000 of which every second one is deleted; the review measured 190 ms for a
    million.
  - Collected units count whoever's client they carry. After a relaunch, a row that gave the browser's lost typing back
    to the server (Server loss, under [As built](#the-session-as-built)) replays as the iPad's own, and what the browser
    writes later under that client can hide text like any other.
  - A character that is not seen stays, for good, and so does a copy made of it later (`unseenCopies`): text twice is
    better than text lost. `leftUnseen(copy)` tells which units these are while their text is still there, in the copy
    or where a later own move took it.
  - What is no character (a hard break, a mention) is never looked for: with anything collected the tracker is not sure
    of it, and its copy stays. It stays with nothing collected too, as on `main`, since a settle deletes only
    characters. An embed never comes to it: the model refuses to join a paragraph that holds one.
  - The window is what arrived past the state vector of the last `serverHolds`. For a source the server had deleted by
    then already it reaches back to the body the tracker opened on (`openedVector`).

  The threshold comes from prose, not from the walk, whose tokens are unique: in 200 new characters of this repository's
  texts a stretch of 8 occurs by accident in 0.6 % of cases, one of 4 in 7 %; in 5,000 characters, in 6 % and 44 %. A
  stretch of 12 kept more copies that showed elsewhere and saved no hidden one. The arrived text is indexed by its
  stretches, of 64 characters first (`LONG_SEEN`) for text that repeats short ones, so the time grows with the texts and
  not with their product: a paragraph of 20,000 characters settles like a short one. Text that repeats everywhere (one
  letter, 80,000 times) stops at `MAX_WORK`, and what is not found by then stays; so does everything past `MAX_UNITS`.
  Pinned in the model's `moves.settle.test.ts` and `moves.budget.test.ts`, with the web's binding in
  `documentModelMoves.test.ts`, and through the session, the sender and a relaunch in `settle.test.ts`. What it leaves
  wrong is under [What remains](#what-remains).

  **For whoever changes how a build replays its rows.** The rule needs to know what was collected before the read that
  deleted the source. Today a build applies every row of server state first, so a replayed join finds its source
  deleted and records no move: the copy stays, and no later read settles it. A build that replays the join before the
  read, in stored order, does record it. That is safe as long as `serverHolds` gets the body, with its delete set,
  before the read is applied ("a build that replays the iPad's join and then the stored read",
  `moves.settle.test.ts`). When a tracker opened on an empty document, as today's are, is first told what the server
  holds with that read already in, the collected units look old and nothing seems hidden: the next live read settles
  the copy and the text is nowhere, even if the rebuild itself settles nothing (tried with a probe). "After a relaunch
  between the read that kept it and the send", in `settle.test.ts`, holds whatever the order of the rows, and fails if
  a relaunch loses the text.
- **A line put back** (`putBack`). The iPad joins "Beta" into "Alpha", unsent, and the browser deletes "Alpha", which on
  the iPad holds both. The browser never saw the joined text, and the server still shows "Beta", which only the join
  takes away: on `main`, once the join arrives, "Beta" is nowhere, though nobody deleted it. Any join can lose a line
  this way, not only one around a hard break. Now the repair writes the line again, right after the node it stands for.
  - *What makes it sure.* An own transaction deleted the paragraph, the server does not hold that transaction and still
    shows the paragraph. The copy the transaction made of it went with a node another device deleted, while the server
    did not hold the copy (`goneWith`), so nobody else has seen it. What others wrote into the line is no reason alone:
    where the person deleted the joined line, it goes with that line, as without the rule. Nothing of the paragraph
    shows through a copy: where the browser moved or rewrote "Alpha", the joined text follows that, as before. And at
    least four characters of the line are left, or all of a shorter one. Otherwise nothing is written. A join the
    server acknowledged, or that the read shows it has, is never such a transaction; one sent without an answer is,
    until a read shows it.
  - *What it shows*: what the server shows of the line, with its kind, its attributes and its formatting, and with what
    other devices wrote into it; not what the person deleted of it, before the join or after. What the person typed into
    it before the join comes with it, unless the page was downloaded again first. Several joined lines come back in their
    order. A list item or quote that held only the line comes back with it.
  - *Afterwards* its copies are a move like any other. Where another device deletes or moves the paragraph after all,
    before the join arrives, they settle at the next read or newer body, never at a build ([Storing a
    read](#storing-a-read)), and the line they leave empty goes (`dropLines`). Once the server holds the join, the line
    stays.
  - *After a relaunch* the journal's rows say it all: a line put back was written right after a node that its row lists
    as deleted. An Enter in a line and a join of its first part look the same in one row; so what that line says must
    also have been written before into a node that is gone (`noteLinesAgain`). Where the page was downloaded again in
    between, the server has collected the line and the join's copy, so there is nothing on the page to compare with.
    What the rows wrote is compared instead: the join's row holds the text of the copy that went. One stored row can
    hold several edits, and a line deleted in one has letters in common with a line joined in another, so a line counts
    there only when all of its text was copied and all the row wrote beside it is known (`movedWhole`). Where a row
    holds the repair that took a line put back away and the person's move of what the browser made of it, the move is of
    the text the server shows, not of the equal one that settled. Where a row holds the line put back and the person's
    deletion of that line, the line is not put back again (`noteDeletedAgain`).
  - *With [strict updates](#strict-updates)* the batch goes in the plain way after one refusal, as on `main` for the same
    join: the naming plan finds the join's copy deleted while its source, which the batch deletes too, still shows on the
    server (`copy-of-live`). It does not look for a later copy of that source, the line put back. The page ends right.
  - *Cost.* Nothing until another device's deletion takes unsent text of the iPad's with it. Then each own move is
    looked at once (at most `MAX_PAIRS`, twice), and each line up to `MAX_REPAIR_BYTES` and `MAX_REPAIR_TRANSACTIONS`.
    Replaying a row costs a pass over what it wrote. Measured on a busy Mac beside `main`: one join on a page of 5,000
    lines 0.6 ms instead of 0.1; 400 lines joined into one and put back 50 to 100 ms instead of 7 to 10, 1,000 lines 106
    to 147 instead of 13, 2,000 lines 133 to 138 instead of 15; a build that replays the row of the 400, 85 KB, 80 to
    120 ms instead of 1 to 9.
  - *What is kept.* The lines put back, until the server holds their join, and what the rows replayed at opening told of
    them ("What a long session keeps", above).
  - Pinned in the model's `moves.putback.test.ts`, through the session, the sender and a relaunch in `settle.test.ts`,
    and with the web's binding in `documentModelMoves.test.ts`. What it leaves wrong is under
    [What remains](#what-remains).
- **A refused edit.** When the editing context rebuilds its document after refusing an edit (an attempt holding
  unknown content, a diverged undo step), the tracker forgets what it recorded beyond the rebuilt document. A move
  kept from it would never reach the server, so the sender would read before every send for the rest of the build, and
  its source would count as copied, so a rescue would skip text that exists nowhere else.
- **The read before sending.** A send reads first while the page holds an own move not known to be on the server, or
  unsent typing in a text node that follows another or in a paragraph that holds nothing the server holds (empty or
  new). The read sends the editing document's state vector, so the reply holds only what the iPad lacks. With no session
  open, the sender decides from the rows first (`mayMove`): the document is built, and the read made, only when an
  unsent row makes a node or both inserts and deletes. Typing alone into an existing paragraph, its second text node
  included, goes without a read then, as on `main`. Each read counts against the request budget like any other request:
  the sender's 20 of the 30 a minute that the server allows each device session across the snapshot, updates and changes
  routes. When the budget is full the page waits and its send waits with it; the read is never skipped. The session
  skips a read when it read within 10 seconds and recorded nothing of the kind since (`MOVE_READ_FRESH_MS`). A read that
  fails lets the rows go as before; the update route's answer decides. Before a strict request only an own move that
  takes text the server holds calls for the read ([Strict updates](#strict-updates)): the server refuses what the other
  reads were for.
- **Model edits.** Enter keeps the longer half in place, the left one when both are as long, and the web's choice for a
  paragraph with inline atoms. Keeping the right half, the text nodes before the caret lose their characters and stay
  (`trimStart`); keeping the left, the text nodes after it do (`truncate`). `convertToList` joins the list right before
  the paragraph, or else the one right after it, when it is of the same kind; a paragraph between two such lists joins
  only the one before (the web joins both; pinned in `parity`).

**What is stored.** No new table or column. A repair is a row of the editing session's, with no typed text, journaled
and sent like any edit; a read before a send is stored as a remote row, and with no session open the read and its
repair are stored in one write. A repair adds content only where text would otherwise be lost: one copy of the text
it rescues or follows.

**Repair rows in the journal.** A repair row is an editor row with no typed text, not a row of server state. A rescue or
a follow inserts copies under the editing build's Yjs client, so the journal merges it with that build's rows beside it
and never with another build's (`mergeUndispatched`); a settle only deletes, so it merges only between two rows of one
build, and at the end of the rows with nothing. After a read, the read's remote row stands between a move and its rescue
or follow, so they stay two rows; after a newer body, which stores no row, they can merge. A move and its settle are two
rows when the settle comes last. They reach the server in one request unless the request is split (a 413, a refusal that
sends rows one at a time, a slow link) or the move left before the read; in between, the server holds the move alone, as
`main` keeps it for good: the rescued typing is missing there, or the settled text shows again, until the next request
carries the repair, which the journal keeps across a kill. A relaunch replays the rows, merged or not, and repairs
nothing again. In the rounds for missing dependencies, `serverStateFirst` leaves repair rows where they are, after the
move they build on, and `recoverUnplaceableRows` tries them like typed rows: one that nothing can place goes and adds no
recovery text, as it holds nothing the person typed (a follow moves typing whose own row keeps its typed text); the
person's typing merged into it comes back as recovery text. Pinned in `session.moves.test.ts`, "repair rows through the
journal's merging, renumbering, a split request and the rounds for missing dependencies".

**Cost.** Applying one change with a tracker against without (`moves.budget.test.ts`, Node, one run; the test allows
5 seconds of overhead):

| Change | Without | With |
| --- | --- | --- |
| The browser replaces 200 paragraphs (select all, paste) | 1 ms | 14 ms |
| The browser replaces 1,000 paragraphs | 4 ms | 51 ms |
| The browser replaces 5,000 paragraphs: past `MAX_UNITS`, no move inferred | 13 ms | 14 ms |
| The browser makes a 200-item bullet list an ordered list | 1 ms | 17 ms |
| The browser makes a 1,000-item list an ordered list | 4 ms | 45 ms |
| The browser makes a 5,000-item list an ordered list | 22 ms | 26 ms |
| The browser pastes 5,000 paragraphs | 8 ms | 9 ms |
| The browser deletes 5,000 paragraphs (select all) | 1 ms | 5 ms |
| The iPad replaces 200 paragraphs | 0 ms | 3 ms |
| The iPad replaces 1,000 paragraphs | 1 ms | 19 ms |
| The iPad replaces 5,000 paragraphs | 9 ms | 19 ms |
| Enter in a paragraph of 100,000 characters on the iPad | 2 ms | 16 ms |
| A read settles the iPad's copy of 1,500 characters the browser moved into a paragraph the iPad removed | 0 ms | 67 ms |
| The same with 20,000 characters: past `MAX_WORK`, compared by character | 0 ms | 40 ms |
| A read that also brings collected text settles the iPad's copy of 20,000 characters of prose the browser moved | 0 ms | 63 ms |
| The same, the browser having typed into its copy | 1 ms | 40 ms |
| The same, lines of a table that differ in a number | 0 ms | 32 ms |
| The same, one letter 80,000 times: the search stops at `MAX_WORK`, and most of the copy stays | 2 ms | 208 ms |

A settle deletes a copy by the run, neighbouring characters in one call. By the character, as before, Yjs walks what is
already deleted beside each one: 20,000 characters took 2.4 to 2.9 seconds with nothing collected, and up to 5.8 with
something. The test allows the rows with collected text 2 seconds.

A keystroke costs what [Performance](#performance) gives. The times above are for whole changes read or made at once.

**Requests.** An Enter every three seconds for two minutes with the page open and online, the session's probe every
ten seconds:

| | Updates | Snapshots | Of them before a send | Changes | Busiest minute |
| --- | --- | --- | --- | --- | --- |
| Session test, 300 paragraphs (`session.moves.test.ts`) | 20 | 29 | 22 | 6 | 26 |
| The real server, 40 paragraphs (`moves.mixed.mjs`) | 20 | 29 | | 1 | 25 |

Every snapshot sent the state vector; the real server refused none (its limit is 30 a minute). After an acknowledged
send the session reads its page without a probe, which is why the real server saw one probe.

With [strict updates](#strict-updates), measured on `main` and on the change that added them, the editor pressing Enter
every three seconds:

| Run | `main` | Strict |
| --- | --- | --- |
| Session test, after typing at the end, three minutes: sends, reads before a send, longest gap | 29, 33, 36 s | 60, 0, 3 s |
| The real server, Enter inside the typing just made, two minutes (`moves.mixed.mjs`): updates, snapshots, busiest minute | 20, 30, 25 | 21, 21, 22 |
| The real server, Enter in the middle of a paragraph the server holds, two minutes (`strict.mixed.mjs`): updates, snapshots, busiest minute | 20, 30, 25 | 20, 30, 25 |

The session test now sends every three seconds. On the real server half the sends still read first: when this was
measured the harness's timing sent the typing in one request and its Enter in the next, so that Enter moved text the
server held, which the rule reads for. Enter in the middle of a paragraph the server holds reads before every send,
strict or not. `moves.mixed.mjs` now does that on purpose, with Enter inside what was typed six seconds before: 20
updates, 29 snapshots, 25 in the busiest minute.

**Tests.** The model's `test/moves.test.ts` (plain Yjs replicas, each delivery order named), `test/moves.rules.test.ts`
(each rule and each threshold on both sides), `test/moves.settle.test.ts` (which copies settle once something arrived
collected, the limits named as such), `test/moves.budget.test.ts` and `test/edits.test.ts`;
`apps/web/test/documentModelMoves.test.ts` with the web's real binding; `settle.test.ts` (a copy whose text the server
shows nowhere, with the page open, closed, downloaded again and after a relaunch); `session.moves.test.ts` (offline and
online, a kill between the move and the read, and between a read and the rescue or settle it leads to, undo, two iPads,
the ten-second read, the request count); the harness's `moves.mixed.mjs`, `access.mixed.mjs` and the formerly pinned
scenarios of `faults` and `parity`; the structural walk in `random.test.ts`; and the walk of the browser's Enter, join
and removal against the iPad's unsent typing in `unsent.random.test.ts`.

The walk runs an iPad's editing context, pane and tracker, a browser written as y-prosemirror writes, and a server that
collects garbage. The browser types (rewriting a paragraph's text into its first text node), presses Backspace and
Enter, and with `extended` also deletes ranges, restores history and writes paragraphs sharing stretches with others.
With a fresh browser, which reads before each edit and saves at once, every token must end on every side exactly once,
and no other text (the fillers typed after tokens) may show more often than its tokens allow; a send of the iPad's rows
that leaves the page with no token is named in the failure as the whole page gone. With a stale one, which edits an old
copy so that two editors move text at once, only convergence is asserted, and that no repair deletes the last copy of a
token the browser wrote into a paragraph gone on the server, which collected it there and shows it nowhere. Two more
runs of the stale kinds have the iPad empty and remove paragraphs too, which is where that happens: on the rule before,
both fail. The walk's header says what each count means, `removedKept` among them, and why it fails no seed.

A token may show twice, or a deleted one come back, only where the tracker itself reports the copy it left
(`leftUnseen`), and only as many times more as it reports copies of that token; everything else fails as before. With a
fresh browser two more checks limit what the tracker may leave. When a token first shows twice, live copies it left, or
copies made of those, must account for each time but one. And a read that brought nothing collected leaves no copy,
unless the server had deleted its source before that read. Seeds 1-40 without `extended` also cap the tokens left twice
at 30: they show 13, and 59 with a tracker that leaves every copy once anything arrives collected. Two tests run the
walk against a tracker that settles nothing, one silent and one that reports every copy as left, and expect it to fail.
Every run prints how many copies were left, how many tokens show twice and how many deleted ones are back by them.
`EDITOR_MOVES_SEEDS`, `EDITOR_MOVES_FIRST_SEED`, `EDITOR_MOVES_STEPS` and `EDITOR_MOVES_REPORT=1` widen it;
`EDITOR_MOVES_TRACKER=0` runs it with no repair and no read before a send, as `main` does, and
`EDITOR_MOVES_TRACKER=reads` with the reads but no repair. Seeds that broke a rule are kept as named tests, each failing
when its rule is taken out. The session walk (`session.random.test.ts`) takes the browser's Backspace with
`NIBLOFT_SESSION_JOINS=1`.

`unsent.random.test.ts` walks the browser's Enter in a paragraph the iPad is typing in, through the session, the sender
and the fake server with strict updates: typing before and after the Enter, sent before the iPad reads it or not, then
the browser removing the new paragraph, the first or both, or joining the new one back, before the iPad's send or as it
lands, with lost replies and relaunches; the browser never reads the iPad's typing. It asserts the bar only: each token
the iPad typed ends once, on the page or in the recovery text, unless the browser's own removal or join took it from the
server, which held it then (delete wins, as for [held text](#as-built)); where it ends is not checked. In seeds 1-200,
the browser deletes held typing that way in 12, each time typing sent before the iPad read the Enter, and no seed fails;
nor does one in 1001-1400, 5001-5180, 6001-6200, 12001-12300 or 13001-13200. Before the plan looked typing up in the
order it was typed ([Finding typing in typed text](#strict-updates)), 3 of the first range (31, 111 and 137) and 7 of
the second (1004, 1006, 1009, 1068, 1119, 1278 and 1395) lost typing, and 9 of the last two. `NIBLOFT_UNSENT_SEED`,
`NIBLOFT_UNSENT_SEED_FROM` and `NIBLOFT_UNSENT_SEEDS` choose the seeds (40 from 1 by default, with those three of the
first range), and `NIBLOFT_UNSENT_SHOW=1` prints each.

**The walk.** Seeds that fail with a fresh browser, 80 steps each. A failure is a token lost at the end (the iPad's
typing, the browser's, or the page's original text) or a token on the server twice after a step that no copy the tracker
reports explains. *Left* counts the seeds, of all in the range, where a copy the tracker left shows a token twice at the
end, and with `extended` also those where it brings a deleted token back. *Before* is the walk with no tracker, in
review.

| Seeds | Before | Now | Lost: iPad's, browser's, original; twice | Left: twice | With `extended` | Lost: iPad's, browser's, original; twice | Left: twice; back |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1-40 | 40 | 0 | | 4 | 0 | | 3; 9 |
| 1001-1400 | 391 (384 in the second review) | 8 | 6, 0, 2 | 72 | 14 | 12, 2, 0 | 29; 81 |
| 2001-2400 | 390 | 6 | 4, 1, 1 | 82 | 19 | 14, 3, 2 | 31; 94 |
| 5001-5400 | 391 | 12 | 6, 2, 4 | 84 | 12 | 11, 0, 1 | 32; 82 |
| 6001-6400 | | 12 | 9, 0, 3 | 79 | 20 | 9, 7, 2; 2 | 29; 85 |
| 7001-7400 | | 3 | 1, 1, 1 | 76 | 13 | 9, 1, 3 | 34; 95 |
| 9001-9400 | | 9 | 6, 0, 2; 1 | 88 | 16 | 10, 4, 1; 1 | 28; 86 |

The rule for copies the server may show nowhere changed six of these seeds, all with `extended`: 2192 and 7268 no longer
fail; 2085, 2350 and 6352 fail by the iPad's unsent typing in a paragraph the browser removed or joined away with no
copy of most of it (*Thresholds*, below), and 2299 by the iPad's join into a paragraph the browser had removed. The
other failing seeds are the same under the rule before. Earlier tables counted 18 more (six without `extended`: 1301,
1359, 2078, 7336, 7347 and 9086): the walk now compares browser typing that went with a paragraph with the tokens the
iPad showed there last, not with every token it ever held, so those count as gone with their paragraph under either
rule.

No repair removed text and none showed a token twice beyond the copies the tracker reports: the walk checks both after
every read. Text twice for another reason shows in four seeds of these ranges, each at a send and each as with the
tracker off: 6038 and 6320 (`extended`), where the tracker keeps a copy it is unsure of and `main`'s double follows, and
9062 and 9206, a Yjs merge double after a read, before any repair; outside them, see [What remains](#what-remains). No
seed doubles other text. A send that left the page with no token, the whole page gone, happened only with `extended`: in
11 of the failing seeds, and 38 times in 37 seeds that pass, where every token that went is one of `main`'s losses the
walk names (the iPad's join into a paragraph the browser had removed, for one). With a stale browser every seed
converges. Most failures without the tracker are text twice after an Enter (315 of the 391 in 1001-1400), the fault the
longer half kept in place removes.

**What the rule for copies the server may show nowhere changed.** The same walk with its server refusing a send that
would hide text, as one with strict updates does (modelled in a copy of the walk made for the measurement, not in the
test), the seeds of the table in each of the six kinds: the rule before → now, in seeds. "Nowhere" is every token gone
at the end, those the walk names included; "hidden" is a token whose only other copy the server had collected at a
repair.

| 2,440 seeds each | Nowhere | Of them, by a repair | Twice at the end | Deleted text back | Hidden tokens met, and deleted |
| --- | --- | --- | --- | --- | --- |
| Fresh | 170 → 169 | 0 → 0 | 1 → 455 | 0 → 0 | none |
| Fresh, `extended` | 1,030 → 1,032 | 0 → 0 | 3 → 282 | 3 → 503 | none |
| Stale | 2,161 → 2,126 | 364 → 94 | 1,948 → 2,084 | 0 → 0 | 174, 174 → 310, 0 |
| Stale, `extended` | 2,293 → 2,261 | 277 → 83 | 1,259 → 1,411 | 271 → 661 | 119, 119 → 235, 0 |
| Stale, the iPad removing paragraphs | 2,185 → 2,165 | 292 → 66 | 1,672 → 1,823 | 0 → 0 | 346, 221 → 497, 0 |
| Stale, `extended`, the iPad removing paragraphs | 2,268 → 2,247 | 227 → 59 | 1,064 → 1,183 | 289 → 573 | 235, 111 → 318, 0 |

On seeds the table does not use, 30001-32000 (the review's) and 40001-42000, 4,000 in each kind: nowhere 238 → 238,
1,684 → 1,682, 3,580 → 3,522, 3,752 → 3,725, 3,626 → 3,585 and 3,735 → 3,712; by a repair, stale kinds, 1,862 → 499 in
all; twice 3 → 811 and 3 → 415 with a fresh browser; deleted text back 3 → 769; hidden tokens deleted 931 of 1,293 → 0
of 1,858. With the tokens read as English letters, so that chance likeness counts, the stale kinds without removals
delete 293 of 293 → 0 of 547 hidden characters on the seeds of the table and 221 of 225 → 0 of 328 on the review's. What
repairs still lose is text the iPad typed or moved that the server had and the browser had not read (*Held text*,
above).

In 104 of these 38,640 walks text is nowhere now and was not under the rule before, since a copy left changes what both
editors do next. None went at a repair. Each fits a loss recorded here, by where and whose the token was when it last
showed: 72 are only ones the walk names; 17 are typing of a browser that edits without reading and never reached the
server; in 9, all with a browser on an old copy, the server held the text, in a paragraph that browser removed, joined
away or moved too before it read it (held text); in 5 it is the iPad's unsent typing in a paragraph the browser took
away, with no copy of most of it (2085, 7104, 31413, 31414 and 40695, *Thresholds*); and in one the iPad's join into a
paragraph the browser had removed (31286).

*What partial matches cost.* The rule first let every match by the standard for moves stand for the hidden text, so a
similar new paragraph took it ("Hidden text that looks shown", under [What remains](#what-remains)). Counting only whole
runs that are most of the text they lie in, and shared pieces of two texts that share a stretch of 8, leaves more short
text twice; so does matching short text to what was deleted elsewhere first. With a fresh browser, seeds that end with a
token twice (tokens in brackets), all matches → now:

| Seeds | Fresh | Fresh, `extended` | Both |
| --- | --- | --- | --- |
| The table's, 2,440 each | 337 (991) → 455 (2,133) | 257 (541) → 282 (665) | 594 → 737, +24 % |
| 30001-32000 | 308 (805) → 402 (1,807) | 168 (384) → 212 (462) | 476 → 614, +29 % |
| 40001-42000 | 315 (954) → 409 (1,863) | 181 (402) → 203 (476) | 496 → 612, +23 % |

Deleted text comes back as often as before (1,270 → 1,272 seeds), and both delete no hidden token.

The session walk (`session.random.test.ts`, seeds 1-96) ends the same under both rules: against a server with strict
updates and one without, no seed fails without the browser's joins, and with them (`NIBLOFT_SESSION_JOINS=1`) the same
eight and the same seven do.

**Mutations.** Each rule taken out on its own, on the finished code, and the tests that then fail: the model's tests
(`model`), the web's three model test files (`web`), the structural walk's tests (`walk`: seeds 1-40 in both modes and
the named seeds, listed), `session.moves.test.ts` (`session`), and the walk of 1001-1400 in report mode, given as
failing seeds without and with `extended` where they differ from this change's 10 and 16. Thresholds and switches come
first, then the rules for undo and redo, then the parts of As built. An earlier pass over the same mutations ran the
iPad's `session`, `rebuild` and `limits` tests too; they caught nothing these suites miss. The last rows, for a copy the
other device may have hidden, were added with that check; the rows for rescue, follow, settle, the delete set, a
paragraph made again, a rescue's cause, the settle chain and copies arriving deleted were run again with it, and the
others before it, which changed no failing seed of the measured ranges.

| Taken out | Failing |
| --- | --- |
| `MIN_PARTIAL` 4 to 6 | model 1 |
| `MIN_PARTIAL` 4 to 3 | model 1 |
| No common stretches between runs (`ALL_PAIRS` 0) | model 6, walk 2, 1001-1400: 25/27 |
| Own near matches off (`MAX_NEAR`) | model 2 |
| Own units the server does not hold left in another device's deleted runs | model 4, web 1, walk 5 (seeds 1008, 1081, 5338), 1001-1400: 100/64 |
| Coverage counted once, not again after a match is dropped | model 1, 1001-1400: 10/13 |
| `REPAIR_ROUNDS` 4 to 1 | model 1, walk 2, 1001-1400: 36/34 |
| A node copy of own text copies what was taken, not what the server shows | model 1 |
| Another device's node copies counted without coverage (`nodePairs`) | model 1 |
| Held own text a candidate to follow (at the change) | survives |
| An acknowledgment does not hold | model 1, walk 1, session 3, 1001-1400: 7/18 |
| Held own text deleted by another device not text it had (first pass) | removed from the code |
| Delete wins for a text node deleted with text | model 11, walk 8 (seeds 1008, 1039, 1081, 1171, 1376, 5338), session 5, 1001-1400: 100/100 |
| A paragraph made again for own text not yet acknowledged | model 2 |
| No read before a send | session 16 |
| `MOVE_READ_FRESH_MS` 0 | session 1 |
| `MOVE_READ_FRESH_MS` 1e9 | session 1 |
| The editing document collects garbage | session 13 |
| Enter keeps the left half, as on `main` | model 3, web 6, 1001-1400: 9/18 |
| What an undo or redo wrote again of held text is not held | model 1 |
| An undo that moves a copy back pairs nothing | model 1, walk 4 (seeds 1039, 1107, 1376, 7351), 1001-1400: 15/17 |
| What an undo or redo wrote again is not noted | model 1, walk 4 (seeds 1107, 1376, 7351), 1001-1400: 12/17 |
| The redo of text deleted already is not carried by its copy | model 1 |
| The settle chain does not follow a redo | walk 1 (seed 7390) |
| Text an own move took does not count toward another device's copy | walk 2 (seeds 1008, 1171), 1001-1400: 19/20 |
| No matching in clock order | walk 1 (seed 1081), 1001-1400: 12/16 |
| A match does not extend over text deleted here before | model 1, walk 1 (seed 1171), 1001-1400: 11/17 |
| A node deleted holding text the other device had is not deleted with it | model 20, session 5 |
| A deletion with no insertion settles nothing | walk 1 (seed 1263), 1001-1400: 11/16 |
| Each piece its own rescue, though they share an anchor | walk 1 (seed 5338), 1001-1400: 11/16 |
| A node a repair copies does not carry what it shows | walk 1 (seed 4230) |
| Rescue | model 16, web 1, walk 9 (seeds 1039, 1081, 1171, 1263, 1376, 4230, 7351), session 8, 1001-1400: 100/100 |
| Follow | model 19, web 1, walk 8 (seeds 1008, 1039, 1081, 1171, 1376, 5338), session 5, 1001-1400: 100/100 |
| Settle | model 10, web 1, walk 13 (seeds 1008, 1039, 1081, 1107, 1171, 1263, 1376, 4230, 5338, 7351, 7390), session 1, 1001-1400: 100/100 |
| Settle only when the server deleted the source (settles always) | model 22, web 4, walk 13 (seeds 1008, 1039, 1081, 1107, 1171, 1263, 1376, 4230, 5338, 7351, 7390), session 13, 1001-1400: 100/100 |
| Listing rescued and followed items in the repair's delete set | model 31, web 2, walk 13 (seeds 1008, 1039, 1081, 1107, 1171, 1263, 1376, 4230, 5338, 7351, 7390), session 13, 1001-1400: 100/100 |
| A bullet joins the list beside it | web 4 |
| Keeping the right half empties the text nodes before the caret (they are deleted) | model 2, web 1, 1001-1400: 9/16 |
| Keeping the left half empties the text nodes after it (they are deleted) | model 1 |
| Text nodes beside the piece's own | walk 1, 1001-1400: 16/18 |
| A paragraph made again for moved text | walk 1 (seed 1263), 1001-1400: 14/18 |
| A removed text node's neighbours, or one made again | model 1, 1001-1400: 11/16 |
| Forgetting a refused edit's moves | model 1, walk 1, 1001-1400: 13/17 |
| What the server holds, told before a read is applied | session 2 |
| What the server holds, told by the sender | session 1 |
| What the server holds, told by the build (the body) | survives |
| What the server holds, told by the build (the stored state) | survives |
| Acknowledged rows told by the build | session 2 |
| Acknowledged rows told by the live session | session 1 |
| Own text the server holds does not follow (at the repair) | web 1 |
| A rescue's cause settles | walk 3 (seed 7351), 1001-1400: 37/29 |
| The settle chain | walk 8 (seeds 1039, 1171, 1376, 4230, 5338, 7351), 1001-1400: 100/100 |
| Each repair transaction within a row | session 1 |
| What a row of server state deletes is held (a lost reply, after a rebuild) | session 1 |
| Copies that arrive deleted in a node the iPad deleted count as copies | model 1, walk 3 (seed 1263), 1001-1400: 34/29 |
| Units another device added and moved within one read counted as moved | removed from the code: the server collects that content, so it never arrives |
| A settle does not look for its text hidden on the iPad | model 5 |
| A copy with a possible copy hidden on the iPad never settles | model 4, walk 7 (seeds 1039, 1081, 1107, 1376, 7351), 1001-1400: 71/63 |
| A copy that stayed settles at a later read | model 2 |
| Every possible copy must be shown for a settle | model 2 |
| Every shared stretch counts, not only the longest | model 1 |
| Two shared units needed, a copy one unit long included (as before the correction) | model 4 |
| A stretch of copies not decided whole, each unit on its own | model 2 |
| Any text of another device deleted on the iPad counts, not only rescue candidates | model 1 |
| Hidden text the server deleted counts | survives |
| Always too much to compare (`MAX_WORK` 0) | model 2 |
| Never too much to compare | model 1 (the budget test: 16 s for 20,000 characters) |

Four mutations survive, and two of the rules are gone:

- *Held own text a candidate to follow*: the repair drops held units again before it places anything (*own text the
  server holds does not follow*, which the web's tests catch), so leaving them out early only saves work.
- *What the server holds, told by the build*, for the body and for the stored state: each covers the other. The
  stored state holds the body; without it, the body and the acknowledged rows, each held as it applies, hold the
  same own text, as a client is this iPad's own in a build only through a row it replays, which comes after that
  client's text in the body. What remains is the delete set each notes, which only decides where delete wins: without
  it the tracker is more cautious, never less.
- *The first pass that marked a node deleted with text*: `heldDeletedText` marks every node it did, unit by unit, and
  was kept alone.
- *Units another device added and moved within one read*: the server's documents collect garbage, so such text
  reaches the iPad without its content and could never count; `moves.rules.test.ts` pins what happens instead.
- *Hidden text the server deleted counts*: text the server deleted reaches the iPad without its characters, and a
  rescue candidate left without an anchor at one read is dropped there, so no later read finds it; the check keeps
  the rule as stated.

**The budgets on what a session keeps.** Each taken out on the final code, run on the model's tests (224) with
Vitest's module cache off:

| Mutation | Caught by |
| --- | --- |
| No budget on pairs (`MAX_PAIRS`) | model 2 |
| The budget on pairs reached at 100,000 pairs, not past it | model 1 |
| A range added right after the last one does not extend it (`RangeBudget`) | model 1 |
| The newest move forgotten too when it alone is past the budget on pairs | survives |
| Another device's copies never forgotten (`MAX_OTHER_COPY_RANGES`) | survives |

- *The newest move forgotten too*: one transaction holds at most 200,000 units (`MAX_UNITS`), so one move pairs at most
  100,000 and is never past the budget alone.
- *Another device's copies never forgotten*: no test makes 100,000 ranges of copies; `moves.budget.test.ts` tests the
  forgetting itself (`RangeBudget`) at a small limit.

**The second review's mutations.** Its 24 mutants, run again on the final code with its scripts, and two more for the
corrected settle check: thresholds and coverage, the bounds, the settle check, the read before sending, the
acknowledgment, and faults written into the repairs (a rescue that writes each piece twice, or twice only the text that
is no token; a settle that deletes one unit more). Every one fails the model's, the web's, the session's or the walk's
tests, but two: *another device's whole runs need `MIN_STRICT` units*, since an equal copy of any length is matched
through the other whole-run paths, as decided (one more failing seed in 1001-1400 with `extended`, no test); and *the
iPad's own text counts as possibly hidden*, which changes nothing, as the hidden units leave out the iPad's own clients
and no stretch is empty. The review's mutant of a three-unit stretch no longer applies, since the corrected check has no
such number; the two-unit row above takes its place. Since that review a named test catches each survivor of its run
that was not equivalent: `nodePairs` without its coverage check (model 1), a settle that deletes one unit more (model 2,
besides walk 8), and the two-unit stretch (model 4). Twice only the text that is no token now fails the walk's count of
other text (walk 1). Counts in the table's other rows were taken before this round's tests; the settle check without its
search, for one, now fails 10 of the model's tests.

**The mutations of the rule for copies the server may show nowhere.** Each on the finished code, with the module cache
off (`VITEST_FS_MODULE_CACHE=0`): the model's `test/moves*` files (`model`, 223 tests), the web's
`documentModelMoves.test.ts` (`web`) and `settle.test.ts` (`app`), with one test that fails for it. A suite not named
passes with the mutation. The structural walk's tests (`walk`, at their default size) ran with 13 of them: they fail
for the three that name it here and for the last one below. The ten rows from "U+FFFF and U+FFFE stand for what is no
text" on were run on the code that takes two free characters for every comparison (`model` 271 tests, no walk), the
eight about emoji on the code that marks by the code unit (`model` 314 tests, neither `web`, `app` nor walk), and the
fourteen about what stands for a node on the code that chooses it for each comparison (`model` 624 tests,
`test/written*` included, and neither `web`, `app` nor walk). One more of that kind changes no match, so no test fails
for it: where hidden text is looked for, what stands for a node may be a character of the text deleted with the sources,
or of that deleted elsewhere. Both lie on the side the nodes are on; only a character of the shown text could be taken
for one.

| Taken out or changed | Failing | For one |
| --- | --- | --- |
| The rule: every copy settles | model 56, web 2, app 11, walk 3 | "a third device, not the iPad, removed the paragraph the browser joined the text into" |
| A copy it left is deleted all the same | model 56, web 2, app 11, walk 3 | the same |
| With anything collected every copy stays: nothing is looked for | model 37, web 2, app 4, walk 1 | "... that half stays, the shown half settles" |
| With nothing collected the text is looked for as well | model 16, web 3, app 2 | "LIMIT: the browser cut the text in one save ..." |
| `MIN_SEEN` 8 to 4 or 7 | model 8, 1 | "7 characters shown inside a longer stretch of new typing ..." |
| `MIN_SEEN` 8 to 9 or 12 | model 2, 7 | "8 characters shown inside a longer stretch of new typing ..." |
| Stretches only: no match by the standard for another device's moves | model 13, web 1 | "a short text the browser moved into a paragraph of its own ..." |
| Any such match counts, also a partial one | model 4 | "the browser also wrote a new paragraph, "Buy eggs and butter" ..." |
| Only one that takes the deleted text whole counts | model 3 | "the browser typed between its first letters ..." |
| Only one between two texts that share a stretch of 8 counts | model 10, web 1 | "LIMIT: a new paragraph holds the whole of a short hidden one ..." |
| One that takes the shown text whole counts too | model 1 | "the browser also wrote a new paragraph, "Milk" ..." |
| A whole one counts wherever it lies, however little of that text it is | model 1 | "a new line holds the whole of a short hidden one as a word, in bold ..." |
| Half of that text is enough | model 1 | the same |
| What else moved there does not count toward it, or not the stretches of 8 | model 3, 2 | "a short text the browser joined into a paragraph along with ..." |
| More than half of the Yjs item it lies in, not of the text | model 4 | "a new line holds the whole of a short hidden one as a word, in bold ..." |
| Those matches first, the stretches after them | model 19 | "the browser also joined a similar paragraph into one that shows, and typed a letter ..." |
| What the server deleted elsewhere is not looked for | model 14 | the same |
| It has its turn after the iPad's sources | model 3 | the same, the letter after 14 characters |
| Short text is not matched to it first | model 1 | "the browser also joined a paragraph that starts with the whole of a short hidden one, most of it ..." |
| What is matched to it first and does not count stays taken | model 2 | "a short text the browser joined into a paragraph along with ..." |
| What counts is free again as well | model 6 | "the same with the shown half inside longer new typing ..." |
| What it had deleted elsewhere before the window counts too | model 2 | "text deleted beside it, or an equal paragraph deleted elsewhere, in an earlier read" |
| Collected units of a client counted as own are not noticed | model 1, app 1 | "the iPad gave back to the server what it had lost of the browser's ..." |
| A shown character stands for any number of deleted ones | model 17 | "a phrase of the hidden half occurs in the shown half ..." |
| A deleted character is found any number of times | model 4 | "an equal paragraph moved as well, so that the text shows twice ..." |
| The shortest stretch first | model 12 | "a phrase of the hidden half occurs in the shown half ..." |
| What a longer stretch left of a shorter one is dropped | model 2 | "text of which the end is shown once for two paragraphs ..." |
| The copies of a repair decided whole, not by the character | model 18, app 4 | "... that half stays, the shown half settles" |
| What is matched is marked by the character, not by the code unit | model 13 | "unsent typing stays with a line the browser wrote again as two", "a character of a hidden line stays that shows nowhere else" |
| The same in one place alone: two texts compared, what one insertion wrote, or text the iPad moved before | model 2, 9, 1 | "where runs are compared pair by pair", "where the rest is compared ...", "where text the iPad had moved already is compared ..." |
| Half of an emoji matches by itself where two texts are compared: at the start of what they share, or at its end | model 1, 6 | "a hidden line keeps no half of an emoji ...", "typing never lands inside an emoji ..." |
| The same in a stretch of 8 and more: it may start with half of an emoji, does not start after one of which only half is shared, or ends with half of one | model 3, 2, 2 | "of two equal stretches the same one stands for hidden text ...", "half of an emoji is never left behind ...", "a hidden line keeps no half of an emoji ..." |
| A stretch of 8 and more is looked at again from after each emoji in it | model 1 | "a long row of one emoji costs the search no more ..." |
| Half of an emoji beside a match, in text deleted before, counts with it | model 4 | "typing beside an emoji the iPad undid and redid ...", "half of an emoji the iPad took out ..." |
| Half of an emoji is enough for text only hidden here (`hiddenCopies`) | model 1 | "hidden text is not taken for shown because an emoji ... shares half of its own" |
| Half of an emoji matches in text of one own step matched unit by unit | model 1 | "an undone step whose text is matched unit by unit ..." |
| U+FFFF and U+FFFE stand for what is no text, whatever the texts hold | model 24, app 3 | "U+FFFE in the text ...", "one character of the text counts for one ...", and the paste of one in `settle.test.ts` |
| The same in one place alone: the stretches of 8 and more, two texts compared, what one insertion wrote, or text the iPad moved before | model 2, 4, 7, 1, app 2, 1, 1 for the first three | the same, and "in a text the iPad joined into another, which the browser still had ..." |
| The same between the texts searched for a whole one: a deleted one, a written one, or a deleted one in what one insertion wrote | model 2, 1, 1 | "in a short text of a save that writes 1,500 lines ..." |
| One character stands for both sides | model 30, web 1, app 4 | "... that half stays, the shown half settles" |
| Where text is looked for, one is taken that only the deleted text lacks, or only the shown one | model 4, 1, app 2 for the second | "U+FFFF in the text ...", "U+FFFE in the text ..." |
| Where a move is inferred, one is taken that the written text holds, the deleted one, or one the iPad moved before | model 10, 4, 1, app 1 for the first | "in the written text alone ...", "in a deleted text alone ...", "in a text the iPad joined into another ..." |
| The search for them does not end at the last character | model 9, by a time limit | "a text holds every UTF-16 code unit but none ..." |
| With fewer than two free the comparison goes on | model 9 | the same |
| With one free it stands for both | model 6 | the same, all but one |
| Two are free, and the search gives up before them, or looks at as many characters as the texts have, not two more | model 3, 2 | the same, all but two; "U+FFFF and nothing else in it ..." |
| What stands for a node is the same character whatever the texts hold: for all of them, or for an embed, a text node or a node by its name alone | model 31, 11, 10, 12 | "typed by the iPad in the step that deletes a line of text ...", with U+E000, U+FFFC or U+E101 for the one typed |
| One is taken that a text compared holds. In a step of the iPad's: the deleted text, or the written one | model 1, 14 | "deleted with its line in the step in which the iPad puts in an embed ...", "typed by the iPad in the step that deletes ..." |
| The same where another device's move is inferred: the deleted text, the written one, one the iPad moved before, or one it deleted before | model 1, 3, 1, 2 | "a line of them for which the browser writes embeds ...", "written by the browser for the embeds of a line ...", "beside a letter that the iPad moved away ...", "deleted by the iPad where the browser ... writes an embed ..." |
| The same where hidden text is looked for: the shown text | model 3 | "typed by the browser in a new line, as many as a moved line has embeds ..." |
| An embed or a node has no character, where only the deleted text holds one, only what the iPad moved or deleted before, or only what is hidden | model 2, 1, 2, 6 | "a word is not the line moved that also held five embeds", "a new line with the word of a hidden one that also held an embed ..." |
| One character for all kinds, for an embed and a text node, for a node and a text node, or for nodes of every name | model 23, 19, 7, 2 | "nodes of different names are never one ..." for the last |
| It is half of an emoji | model 3 | "the browser writes every character that is not half of an emoji ...", "an embed before a letter counts as one unit of the two ..." |
| The search for one does not look past the halves of emoji, or not at as many more characters as there are kinds | model 4, 2 | the same; "and nothing else in it ..." |
| With one too few the comparison goes on; in a step of the iPad's, or where hidden text is looked for, without the nodes | model 10, 1, 1 | "a page can hold so many characters that too few are left to stand for its nodes ..." |
| The same where another device's move is inferred | model 1 | "another device's move of a line with an embed is not compared where text the iPad had deleted in it holds every character" |
| A kind has no usual character: the last free ones are taken | model 4 | "the work runs out in the last sentence of a line with 15 embeds ..." |
| The usual one is taken though a text holds it, or though a kind before it has it | model 34, 1 | "typed by the iPad in the step that deletes a line of text ..."; "nodes of different names are never one ..." |
| A node pairs with one of another name | model 1 | "LIMIT: it is lost where the browser also turns the quote's paragraph into a heading" |
| What stands between the texts may be what stands for a node | model 7 | "a text holds every UTF-16 code unit but three ..." |
| The window from the start of the document | model 9, app 2 | "the page already held the same text when the iPad opened it ..." |
| The window from the start of the item it begins in | model 1 | "the browser typed on where it had written the same text before ..." |
| The window always from the body the tracker opened on | model 3 | the same |
| The window always from the last state known | model 2 | "a build that replays the iPad's join and then the stored read ...", the copy collected |
| No state kept from the document the tracker opened on, or none to fall back on | model 1 each | "the page already held the same text when the iPad opened it ..." |
| None kept from the first `serverHolds` for a tracker made on an empty document | model 2 | "a build that replays ...", nothing collected but in the body |
| Text that arrived and was deleted again counts as shown | model 1 | "the same in the paragraph the text was cut from, right after it ..." |
| The iPad's own text counts as arrived | model 1 | "the iPad typed the same text elsewhere and sent it since the last read ..." |
| No bound on what is compared (`MAX_UNITS`) | model 1 | "past the bound on what is compared nothing is ..." |
| A copy left is forgotten at the next repair | model 2 | "it stays for good, though the browser writes the same text elsewhere later" |
| A copy made of a copy left settles | model 2 | "it stays for good, and so does a copy an Enter made of it" |
| `leftUnseen` names copies a settle deleted | model 2 | "a copy a settle deleted is not one it left ..." |
| `leftUnseen` names only copies that are live themselves | model 1 | "a left copy that an Enter moved is still reported ..." |
| A copy an undo deleted is not left at the read | model 1 | "the iPad undid the join before the read, and redoes it after ..." |
| A settle deletes by the character | model 5 | "prose, as a short paragraph does ...": 2.6 to 4.8 seconds, over the test's 2 |
| No bound on the search (`MAX_WORK`) | model 2 | "one letter 80,000 times ..." |
| What was found goes when the search's work runs out | model 1 | the same |
| No stretches of 64 characters first | model 1 | "lines that differ in a number, typed into ..." |
| A stretch looked at again from each of its characters | model 2 | the same |

Two more survive those suites. Stretches shorter than asked for, listed and then dropped, change nothing but memory. The
settle chain without its step over a redo is `main`'s own, caught by the walk (seed 7390).

#### Storing a read

A read (a pull, the read before a send, a strict round's full read) reaches the editing document and the replica in
this order (`storeServerState` in `session.ts`). The repair it leads to (a settle, a follow, a rescue) is stored in the
same write as the read, so a rebuild never has to make one: a build replays the stored rows and never settles. A body
the queue stores while the page's session has not read the page yet is stored with its repair too ([A body stored
under unsent rows](#a-body-stored-under-unsent-rows)).

A build must not settle, as it cannot tell whose deletion it sees. A stored read keeps everything the server had
deleted, but not the server's state vector. So a join the server took without the iPad hearing back (a lost reply, an
answer whose write failed, the app killed) is among those deletions while its row still counts as not sent, and looks
as if a browser had deleted the line. Taking the iPad's copies away for that deletes the only text there is, for
everyone: what a browser typed into the joined line, or a line put back. A repair therefore takes copies away, and
lines put back, only for what the server had deleted at one moment whose state vector is known (`moment` in
`MoveTracker.repair`): a read's reply, or a downloaded body that holds all the iPad knows of the server (`covers`). A
body older than a stored read does not say what became of the text since: the server may have taken the join, and a
browser may have deleted its own copy for the iPad's. Nor does a body the queue asked for before a row of the page left,
when it lacks that row: the server can have taken the row since, and its lost reply is all that would have said so. So
the queue notes which rows had left before it asks for a body (`dispatchedRows`). An open session that applies such a
body itself does not know that, and neither does a read whose answer is older than a row the server took meanwhile: both
still settle, as on `main`. At a build there is no such state. The next read decides then.
Until then a repair without a moment changes nothing the next one decides with. It keeps what other replicas wrote and
no line shows here, and what the server lost, which can come back. Forgotten, the next read would take the iPad's copy
for one that shows elsewhere, and the line would be gone for everyone: the person deletes "gone" and joins "second" to
"alpha", a browser joins "second" to "gone", and the server loses something unrelated.
Pinned in `unheard-rows.test.ts` and `loss-reads.test.ts` and, for the tracker alone, `moves.putback.test.ts` and
`moves.unsure.test.ts`.

The rule for a line put back ("A line put back", under [Edits that move text](#edits-that-move-text)) needs this one:
without it a browser's words can be lost for everyone. The iPad joins a line, the server takes it and the iPad does not
hear back (a lost reply, or a write that fails). It reads once more, and the page is opened again. What a browser typed
into that line, or the line that rule put back, is then removed on every device. `main` keeps it. In the small case that
was 64 of 192 runs, and is none with this.

1. Nothing is applied or stored once the build is gone (closed, rebuilt, another session or generation). Nor while a
   read-only build holds an own move of text the server holds that the server has not settled (`holdsReads`): a
   read-only build repairs nothing, and a read stored without the settle it calls for could not be settled by any
   later build. The poller skips such a build too, so the page shows what it showed until it is editable again. A page
   that is only `incomplete` (not read yet, or a move may be torn) is not held: only a read can make it whole. On a
   torn page the read is stored without the settle it may call for, as the tracker repairs nothing on an incomplete
   page, and a kill before a later read makes that settle leaves it unmade ([What remains](#what-remains), "A kill after a read on a
   torn page").
2. The reply becomes what the editing document lacks (a full snapshot as `Y.diffUpdate` against its state vector) and is
   compared with what the iPad knew the server held (`lost`). When this build replaced bodies, what the server holds
   again of them is read from the replica (`regained`), as on `main`. A reply that shows a loss takes no copy away, here
   or with the page closed (`repairStored`): it is no `moment`. The iPad sends back what was lost with every deletion it
   knows of, its own join's too, so the server can hold those before it holds the join again.
3. In one turn, nothing awaited in between, the steps `main` takes after its write since rows are set aside, in its
   order: the tracker learns what the server holds (`serverHolds`); the reply is applied with `SESSION_REMOTE_ORIGIN`,
   and rows set aside are tried again (`placeAside`); the page is marked as one where a move may be torn when rows are
   still set aside and the stored copy deletes anything the reply's state does not (`torn`); the poller notes the read;
   the page's `incomplete` follows (`updateIncomplete`); the session's known server state grows by the reply (or
   becomes it when the server lost something and no move may be torn); and the tracker repairs against that
   (`repairMoves`), which it does not on an incomplete page, but for the sender's read of a page not read yet where no
   move may be torn and nothing waits (`first`): the sender's round plans on that repair, and it is stored with the read
   like any other. What the editing document releases meanwhile, the repair, is collected for step 4, not journaled on
   its own. Whether a move may be torn is kept as this read left it, for step
   6: a later read can change it while the group is written.
4. One journal group (`journal.queueRead`), always one write: the `regained` row, the reply's remote row if it adds
   anything, the head, then a row with no typed text for each update the repair released. The group is admitted as a
   row of typing is: while the page is a Document this account may read and the build's head exists. The read itself
   (`regained`, the remote row, the head) is written while the build's session and generation are the catalog's and no
   row of an earlier one waits (`current`), as on `main`, and after a sign-in only together with its repair (step 5).
   Typing released after step 3 queues behind the group, so rows are stored in the order the editing document applied
   them.
5. A group refused (the page left the catalog, or its head is gone) rebuilds the session, as a refused row does, and
   the typing queued behind it is refused with it, as behind any refused row. When the catalog moved on as the group
   was written (signed in again, or the server restored), or a row of an earlier session waits, the session rebuilds,
   and the typing queued behind the group is kept for the reconciliation, as on `main`. A repair is stored only
   together with the read it was made against: stored alone, a further change to the same text finds it without its
   source. After a sign-in, a browser that joined the paragraph once more, or a server that lost what the read brought,
   then lost typing that followed a join, or a whole joined paragraph with the browser's typing in it
   (`catalog.reads.test.ts`). So, within the same restore generation, a read that released a repair is stored with it,
   unless an editor row of another generation waits: the iPad's own clocks go on without a gap, and a settle stays
   with the move it settles. That last condition is a precaution, not a tested rule: none of the 34 cases tried ends
   otherwise without it. Dropped, the typing after a follow could not be placed and became recovery text, and a
   join the browser made too showed twice. A read that released no repair is left out, as on `main`, where such a read
   is dropped. Typing kept beside the text of a read left out waits for it, and so does a repair stored with a second
   read behind it: that build opens `incomplete`, not knowing what the server holds (`known`), and compares and repairs
   nothing. Once a read makes the page whole, the session builds it again from the replica (`waited`), so that it is
   compared and repaired from then on like any other (`waited.test.ts`). After a restore the read, and so its repair, is another server's: both are left out, and typing written
   after the read's text becomes recovery text at the reconciliation, as typing after any read stored before the
   restore does (`session.moves.test.ts`, "a read whose group is written after the catalog moved on"). A restore that
   comes after the group's write, before the repair's rows are sent, takes the read away and leaves the rows: a settle
   among them then deletes the text it settled, as on `main` without a sign-in ([Not yet
   supported](#not-yet-supported), the first item). So a read stored after a sign-in ends as it does when nobody signs
   in, faults of that case included, where `main`, dropping the read and making no repair, can end otherwise: in the
   second review's catalog walk (`catalog.random.test.ts`), seed 301 (strict) shows a browser's text twice after a
   rescue as `main` does without the sign-in, and `main` with it does not. Both are worse than `main` in that order,
   and known faults, not yet cured ([Not yet supported](#not-yet-supported), the first item).

   **A write that fails.** The journal writes the group once more, with every row queued behind it, under the same IDs
   and in the same order; the editing document shows the read, its repair and the typing meanwhile, and none of it is
   in the replica. Failed again, every one of these rows is refused: with typing among them the session is `failed`,
   as after any failed write of typing; with none it rebuilds editable, as `main`'s session stays editable after a read
   it failed to store. Either way the page shows the replica again, without the read, and the next read brings it back.
   A write refused because the account's slot closed or recovery holds the replica (`ConnectionError`) is not tried
   again. A repair outside a read's group, which a build called for, is written once more the same way
   (`Waiter.repair`); failed again, the page is `failed`. A newer body and its repair have a group of their own
   ([A body stored under an open page](#a-body-stored-under-an-open-page)).

   **While a repair is not stored, no row of the page leaves.** The server would apply the move the repair belongs to,
   an unsent join for example, and take the source of another person's words with it; the next read could not make the
   repair then, because a rescue copies only what the server still shows. So the session keeps a mark for each repair
   the editing document released (`unstored`): from that turn until its write commits, and after a failed write until a
   later read is stored, whatever build follows. A repair a newer body or the build called for has its mark too
   (`storeBody`, `record`). The sender asks for it at the last check before a request leaves (`dispatchCheck`), and
   before it plans one the session waits for the write and, when that failed, reads the page again whatever its moves
   say (`repairBeforeSend`). When the read or its write fails again, the sender backs the page off (`RepairUnstored`);
   the other pages go on. A `failed` page takes no read (`holdsReads`), so its rows wait for Retry or until the page
   closes; either, or a read that is stored, ends the backoff too (`resumePage`), or the rows would wait it out, up to a
   minute. A page the sender stopped (`locked`, `forbidden`, `gone`) takes no read either: the session says nothing
   about its mark there, or the sender could never end the block, and the sender holds the rows itself between the
   block's end and the session's next read (`prepare`). A page too large to read sends nothing while it is open and a
   mark stands; closing it sends its rows. A page with no body, as after a restore until the new one is downloaded
   (`waiting`), has nothing to make a repair from, and its rows go as before (`holdsRows`). With no session, the sender
   writes read and repair itself (`repairStored`), and a failed write holds that attempt back the same way: the next one
   builds the page from the replica and reads again. So does an answer to the sender's read that finds the page closed
   or built again: what it called for was not made, and the next attempt makes it. (Not after a strict refusal, where
   the round writes nothing and the rows go strict again, as before.)

   A kill at any point is safe because nothing left meanwhile and the mark is not needed after it: the replica is as it
   was before the read, with the page's rows unsent, and the relaunch, with the page open or closed, reads and repairs
   before it sends. A kill between two tries of a write is the same, and one after the second finds the group stored.
   `read-write-sweep.test.ts` fails every write from the browser's change to the end of the send in turn, once, twice
   and three times in a row, and kills the app just before and just after each, with the page open, open with the person
   typing, and closed, in both modes; `read-write-fails.test.ts` pins the single cases. `read-write-second.test.ts` lets
   something else happen while the rows wait: the refusal of a request that left before, a newer body, an edit, the page
   closed, Retry, a kill, another sign-in, another failed write, at the first point of the wait and in its middle, and
   with `NIBLOFT_SECOND_EVENT=1` at every point (the start and end of each write, read and request) of eight ways it
   starts. The sweep with one event missed a refusal during the wait, which left the page read-only until it was closed.
   What stays as it was: a read before a send that fails on its own, with no repair lost, still lets the rows go, as
   does a repair the tracker could not make or one over a row (128 KiB); a strict round whose read did not reach the
   editing document writes nothing.
6. Once stored, and only while the build that read is still there, what the server lost is journaled from the replica
   (`restoreLost`), as on `main`, unless a move may be torn as the read left the page: then nothing the server lost is
   sent. The check of the build is `main`'s after its write. Here the apply comes before the write, so the check guards
   `restoreLost` and what the read resolves: a build closed, rebuilt or ended as the group was written journals nothing
   of the loss, the build of the page opened again finds it from the stored read and sends it once
   (`catalog.reads.test.ts`, "the page closes while a read that found a loss is written"), and the read before a send
   resolves `false`, so the strict round writes nothing, as on `main`. `restoreLost` checks the build again before it
   journals, and a closed pane journals nothing at all, so for the journal the check is a second guard: no test tells
   it apart, removed alone or together with `restoreLost`'s own check.

A kill before the group's write leaves nothing of the read: the relaunch shows the state before it, reads again and
settles. A kill after it finds the read and the settle stored, and settles nothing again (`session.moves.test.ts`, "a
kill between a read and the settle it leads to"; `session.test.ts`, "keeps neither what the server got back nor the
pull's row across a kill"; `send.strict.test.ts`, "writes nothing when the write of its read fails"). The strict
round's own writes (the naming row, the recovery text) follow the stored read as before.

Three rules of this order. A torn page repairs nothing: allowed to settle, the iPad deletes its copy
of a paragraph for a browser's, and when the server then loses the browser's join, the paragraph is on no device
(`torn-repairs.test.ts`). Its cost, on `main` too: a join both made shows twice, and typing in a paragraph a browser
joined while the page is torn does not follow it. Whether a move may be torn is kept as the read left it (step 6): read
again after the write, a second read that tore the page meanwhile would keep what the first found missing from ever
being sent back (the same file). `torn` is worked out after the apply, and worked out before it ends the same: the
read's own deletions apply first, so a deletion a placed row still makes is none of the server's, and `placeAside`
marks the page itself.

A build applies the server's rows before this iPad's unsent ones (`openTracked`): an own move whose source another
device deleted or moved is replayed after that source is gone, so the tracker pairs nothing of it and has nothing to
settle. Settle decisions are made only where another device's change is applied after the own move: a session's read,
the sender's read before a send, and the body write (below), each stored with its read. Checked by logging every settle
the tracker made through the editor's session, sender, access, rebuild and body tests and the session walk with joins
(seeds 401-410, plain and strict): all came at reads, none at a build.

What the tracker is told the server held (`serverHolds`), which is where a repair compares from: at a build, the body
and then the stored rows the server acknowledged, each with its delete set, before this iPad's unsent rows are
replayed; at a read (the session's, the sender's) and at the body write, only the reply's state vector before it is
applied, never its delete set, so the repair compares against the state before the read. Told a read's state with its
delete set before applying it, a build or a read would see nothing that arrived since, collected units included.

The catalog walk (`catalog.random.test.ts`, written in the second review: seeds 320-325 in both modes by default,
`NIBLOFT_CATALOG_SEED_FROM`, `NIBLOFT_CATALOG_SEEDS` and `NIBLOFT_CATALOG_STRICT` for ranges) types, splits, joins and
undoes in an open editor while a browser types, joins and deletes, and at some reads changes the catalog as the read's
group is written: a sign-in, or with `NIBLOFT_CATALOG_RESTORE=1` a restore, `NIBLOFT_CATALOG_LOSS=1` a server that loses
what the browser did, `NIBLOFT_CATALOG_NOCHANGE=1` nothing. Every token typed must end on the page or in the recovery
text once, no browser's token in the recovery text. The hook around the read's write is the same on `main`, so a seed
takes the same steps there until the versions part: at a sign-in `main` drops the read, so the person types elsewhere
from then on. On seeds 331-360 with the sign-in, beside `main` at `17b59d0c`: plain sends fail 12 seeds here and 16
there, strict sends 3 and 2. With plain sends seven seeds lose the same tokens on both, two lose fewer here, and six
fail on `main` only; with strict sends one fails on `main` only. Three end worse here, in both modes. 351 loses one
of the browser's words more, as seed 301 shows text twice: both versions lose it without the sign-in, so it is the
case of [Not yet supported](#not-yet-supported), the first item. 347 showed a list item's text twice because the page,
opened waiting for the read left out, was never repaired again; it passes since the session builds such a page again
once it is whole (step 5). 354 shows one twice too: a rescue stored with its read, then the page built again before the
browser joins the text once more (the same item). On seeds 361-408 in the third review, plain sends fail 21 seeds here
and 33 on `main`, strict sends 7 and 7. Three end worse here, in both modes, each replayed with the same steps on both
versions. 371 shows two of the browser's words twice, where `main` in those steps puts the person's typing inside a
browser's word, or loses it when the words are unlike: the same item's kind (a sign-in, a repair and a further change
to the same text). 375 shows one word twice, and `main` another; the same steps without the sign-in end alike. 408
loses nothing, but the person's typing lands inside a browser's word: the move tracker pairs short pieces of the walk's
look-alike tokens, `main` does the same after a sign-in in other steps, and that code is not in this change. On seeds
411-450 in the fifth round, plain sends fail 16 seeds here and 26 on `main`, strict sends 2 and 1. Two end worse here,
in both modes, and are the first item's kind too, each replayed with the same steps on both versions: 413 shows a
browser's word twice, a rescue stored with its read and the browser's join on top, as `main` does when the page is
closed and opened, or the app killed, instead of the sign-in; 419 shows eight words twice, as `main` does without the
sign-in. Two more lose other words than `main`, and with the same steps `main` loses those and one more (423, 427).

Neither that walk nor the others fail a write. Two do, by default for a few seeds that go wrong when a page's rows do
not wait for a repair or a newer body is stored apart from its repair (83060), and as a whole only when asked.
`failing-disk.random.test.ts` (thirteen seeds; `NIBLOFT_DISK_SEED_FROM` and `NIBLOFT_DISK_SEEDS` or `NIBLOFT_DISK_LIST`
for others, `NIBLOFT_DISK_STRICT` for one mode) has a page open, closed, opened again and killed as it reads, applies
bodies and sends, and fails one write a step, two in a row or every other one (`NIBLOFT_DISK_FAULT=once`, `twice` or
`other`; `none` for a working disk). By default a write fails at its start, before the first statement, so the page has
applied nothing of a body. With `NIBLOFT_DISK_AT=commit` a write of a body or a row fails as it commits: the page shows
the body by then, and only this reaches its second try. Neither has a second page open or the real download queue; the
`body-disk` tests below do. The catalog walk with
`NIBLOFT_CATALOG_DISK=one` or `two` leaves the catalog alone and fails one write a step, or one or two in a row. A whole
range is not clean: the faults of [Not yet supported](#not-yet-supported) show up in it, so it is compared with the same
range on the sources before a change (`NIBLOFT_DISK_OUT=<file>` adds a line for each seed). A person's word whose own
write failed was never stored and may be gone. The first walk, seeds 81001-81120 with one failed write, 82001-82120 with
two and 83001-83120 with every other one, both modes, beside the sources before the rows waited: 85 seed runs end
better, 621 the same, 6 trade one fault for another and 8 end worse. With a newer body and its repair in one write as
well: 100 better, 602 the same, 8 trade and 10 worse; beside the rows' wait alone, 19, 693, 2 and 6. Beside that, two
more of the browser's words are lost in all (109, against 107), and 19 fewer of the person's own (123, against 142).

Failing at the commit, seeds 84001-84120, 85001-85120 and 86001-86120 in the same three ways, both modes, a newer body
and its repair in one write end 44 seed runs better than the rows' wait alone, 661 the same, 3 trade and 12 end worse
(84051, 84114, 85022, 85066, 85080, 85099, 86017); beside `main`, 257, 446, 11 and 6. 176 of the 720 runs go wrong,
against 204 and 374; 141 of the browser's words are lost, against 153 and 329, and 120 of the person's own stored
words, against 149 and 279. 132 words show twice, against 112 with the rows' wait alone and 604 on `main`: 24 of them
are 84114, both modes. In each of the 15 the two versions take different steps from a failed write on: another write is
the one that fails, or the page fails on one side only. What is wrong in the end is of a kind this file lists: a line
joined on both sides after the page was built again, typing in a line another device removed, rows of a `failed` page.

#### A body stored under unsent rows

The server collects what is deleted, so a paragraph another device joined away reaches the iPad in a newer body as a
placeholder holding nothing, and unsent typing replayed onto it lands nowhere: on no device, and lost once a plain send
puts it there. A session that has read the page applies a newer body itself, in the same write ([A body stored under an
open page](#a-body-stored-under-an-open-page)). For a page no session holds, or whose session has not read it yet or
takes no edits:

1. **Follow at the body write.** In the download queue's write that stores the newer body, before the body is replaced
   (`followBody` in `bodies.ts`), a page with unsent editor rows of the catalog's session and generation and no
   draft that has not retired is built from the body before and every stored row (`openTracked`), the newer body is
   applied to it as another device's change, and the tracker's repair is journaled as a row with no typed text. Typing
   the browser joined away follows its copy, and a settle the newer body calls for is made, as in an open session, unless
   the iPad has something the body may be older than: a stored read, or a row that left while the body was on its way
   ([Storing a read](#storing-a-read)). The
   repair counts as the server's what the stored reads and acknowledged rows show as well as the body, so a read newer
   than the body, stored without its repair (a kill between the two before this change), is followed too. A broken or
   incomplete build, one that set rows aside (half of a move can wait in one, so nothing is repaired, as in the session
   and the sender), a repair over a row (128 KiB) or nothing to repair writes no row. On a page with
   rows set aside, typing the browser joined away therefore does not follow the join: it becomes recovery text in the
   same write (step 2). The follow and a settle come from one repair, and on a page where half of a move may wait a
   settle can take a paragraph from every device ([Storing a read](#storing-a-read), `torn-repairs.test.ts`); the
   recovery deletes nothing but the person's own unsent typing, which the newer body has no place for.
2. **Typing whose place is gone becomes recovery text.** Then, in the same write (`recoverPlaceless`): units of text
   the page's unsent editor rows inserted that a build from the newer body and the rows holds only as collected
   placeholders, that no stored row deletes and that the server never held. A unit the server holds (sent, its reply
   lost) was there for the device that deleted or moved it: delete wins, and that device's copy may show it. Only the
   person's own typing is taken: a unit a row inserted as a copy (Enter, a join, an undo or redo writing text again)
   is followed back to the typing it copied (`copiedFrom`, as the strict plan does) on the page built from the body
   before, and its text is read from the row that typed it; a copy of text this iPad did not type, another person's
   word that Enter moved, is left out. A row that inserted more text than it typed holds a copy that could not be
   followed (its source collected): none of that row's text is taken, and it is sent as it is, as on `main`, where a
   plain send loses it and a strict round recovers it. The text is read from the rows' own bytes in the order it was
   typed, so typing out of order at one place is found too, a row's piece on a line of its own, and typing that goes
   on in a later row from where the row before stopped is one piece. Each piece is taken out of the typed text of the
   row that typed it (`moveTypedToRecovery`), so access ending later does not offer it twice, and a naming row deletes
   its units, so a strict send of the rows is taken. The same holds for a paragraph the browser deleted and a list it
   removed whole, typing Enter moved there included (`session.moves.test.ts`, plain and strict). The naming row
   passes the strict round's guard (`namingGuard` in `strict.ts`, the same implementation) or nothing of the recovery
   is written (`bodies.guard.test.ts`): it names only units the page's own unsent rows inserted, each deleted or
   collected in the server's state with the rows applied; acknowledged typing is never named. A piece whose text is
   not in its row's typed text stays as it is. Run again, it finds nothing more, so a kill anywhere leaves it whole or
   not begun. A server restored afterwards to before the deletion leaves the recovered typing in the recovery text,
   where `main` would put it back on the page; it shows once either way.
3. **Elsewhere.** The same recovery runs where the sender reconciles rows against a base (`reconcile` in `send.ts`,
   after `reconcileDocumentRows`), and in a write of its own at an editing session's build that holds such typing
   (`holdsPlaceless`): a body stored before this change. There no body before is at hand, so a copy is followed only to
   typing in the rows themselves, and a row with a copy of anything else is left as it is. It does not tell a join from
   a deletion: typing into a paragraph another device deleted, which the server never had, becomes recovery text there
   too, as a strict round makes it, where a plain send on `main` loses it (`access.test.ts`, "reconciliation after a
   restore").

   **With rows set aside** both the body write and the build recover as on any other page. The rows' waiting parts are
   left out, as the build leaves them out, when nothing but rows the server took waits (`setAside`); when the body or an
   unsent row waits too, nothing is recovered. What the server holds is then the body alone (`storedServerState`): such
   a row can delete a paragraph whose move the server lost, and the paragraph is alive there, so only what the newer
   body itself has collected counts as gone. Of 54 cases built in the third review (three changes of the browser's; the
   page closed, opened before the send or open throughout; the row staying aside or finding its place; both modes) the
   typing is kept once in all 54, in 24 before this rule and in 6 on `main`; of the 18 where the row stays aside, in 18,
   2 and 2. With the page open throughout it is the session's own write that keeps it (12 of the 54, the next section).
   In `session.moves.test.ts`, "with a row set aside, ..." and "without a row set aside, ...".
4. **Every other page.** The write reads one row of `document_edits` and stores the body as before, byte for byte
   (`bodies.test.ts`). Every statement the queue runs as it stores and refreshes bodies of every page type, Documents,
   Files, notebooks, whiteboards and databases, is the queue's on `main`, in order, but for that one look per Document
   body, and one before the body is asked for (`dispatchedRows`; `test/downloads/body-writes.test.ts`, against statements
   recorded from `main`).
5. **The page opened as the body is stored.** The queue asks each hold on the page (`holdForEditing`), before its write
   and inside it, whether its session applies a newer body itself; a session does from the write that reads the page for
   its build until the build goes (a rebuild, the page closed, or that write failing). A body stored after the pane
   opened but before the session read the page is followed here, and the build reads it with its repair; one that comes
   later goes through the session. Before this, the hold alone skipped the rebuild, and the build then opened from the
   newer body without the settle: moved text showed twice, or typing in a deleted paragraph was lost
   (`session.moves.test.ts`, "the page opened as the newer body is stored", each order forced: the body before the read,
   between the read and the build, before a rebuild reads again, and after a read whose write failed).

Measured on the 6,015-block Document (`session.measure.test.ts`, "stores a newer body under unsent editor rows", on a
Mac busy with other test runs): with no rows the body write takes 112 ms, then 85 ms (median of six later writes), as on
`main`; with unsent typing at the end of a list item the browser joins into the one before, 209 ms for the write that
follows the join and 193 ms (median of six) for later bodies that only add a paragraph, at a load average of about 17.
So the rebuild adds about 110 ms to such a write. An earlier run at a load average of about 28 measured 125 and 402 ms.
Timed alone then, `followBody` took 123 ms (median of seven, 71 to 198): the build from the body before and the rows 25
ms, the newer body applied to it 12 ms, the build that looks for typing whose place is gone 30 ms, the rest reading the
rows and the newer body's state. The write holds the replica that long only for a page with unsent editor rows, while no
session has read it. The queue stores the bodies of up to 48 pages in one write (`metadataBatchSize`): with several such
pages among them, each adds its own rebuild, so a write could hold the replica's only writer for seconds, typing on any
page waiting behind it. Not measured, and not timed on an iPad. A page a session holds has its body stored in a write of
its own. That write is longer too, since the page applies the body inside it ([A body stored under an open
page](#a-body-stored-under-an-open-page)): with 6,015 blocks open in the editor it holds the account's replica for about
90 to 190 ms, against 45 to 75 ms when the body was stored alone (measured in review on a Mac, not on an iPad).

The closed-page walk (`closed.random.test.ts`, written in review: six seeds in both modes by default,
`NIBLOFT_CLOSED_SEED_FROM`, `NIBLOFT_CLOSED_SEEDS` and `NIBLOFT_CLOSED_STRICT` for ranges) types, splits and joins
offline, closes the page, lets a browser type, join, delete and clear, and stores newer bodies alone or beside a send,
with lost requests, lost replies and kills. On seeds 1-260 it fails 16 seeds plain and 3 strict, the same as before
the review's fixes, against 84 and 77 on `main`; on 261-360, 8 and 1 against 35 and 31. No seed shows text twice
(`main` does in 51, 116 and 343). Each token lost here is lost on `main` in the same seed, but for seed 74, where `main`
goes another way after losing three earlier tokens. Classified:

- **Sent into a removed node** ([What remains](#what-remains), the first item): typing unsent when the browser deleted
  or joined away its paragraph or list, sent plain, or with its reply lost, before the newer body was stored. Plain
  27, 35, 39, 55 (q5x), 72, 85, 139, 140, 174, 177, 228 (q4x), 235, 243 and 258.
- **Gone with its paragraph**: the iPad's own Backspace moved sent text into a paragraph the browser then deleted
  without having read the move. 55 (q3x, plain and strict) and 228 (q3x, plain).
- **Not lost**: 74, both modes. Every character of " q6x" is on the page once; the browser's later " w8x" landed
  inside it where a rescue had written it again (" q6 w8xx"), so the walk's pattern no longer finds the token.
- **None of these**: 143, both modes, reduced in `bodies.followed.test.ts`. The person types in a paragraph offline
  and closes the page; a browser joins the paragraph into the block before; the iPad hears of it and the typing
  follows into the browser's copy; the browser then deletes that block before the iPad sends, and the iPad hears of
  that too. Heard in five orders (a body stored with the page closed, or a read with it open), with typing alone or
  followed by Enter, joined into a paragraph or a list: before the rows were replayed by their records, the typing was
  kept only when a read brought the join and a body the deletion, and, with strict updates, when two reads did. In every
  other order it was on no device and not in the recovery text: the follow's row carries no typed text, and the newer body
  has collected the text it copied. The records tell what the follow's copy stands for, so with strict updates every order
  keeps the typing now. Without them it is still lost where the iPad hears of the deletion in a read ([Not yet
  supported](#not-yet-supported)); each order that loses it is a `FAULT:` test.

#### A body stored under an open page

A newer body can call for a repair (typing follows a line a browser joined away, a settle takes the iPad's own copy
away) and leave typing without a place, which then becomes recovery text. No later build makes all of that again once
the newer body has replaced the one before. So on a page whose session has read it, the body, its repair and its
recovery text are stored in one write, or none of them is. The download queue hands the body it fetched to the session
(`EditingHold.store`), and the session stores it through the journal (`storeBody`, `DocumentJournal.queueBody`):

1. **Rows first.** Rows the journal holds already are written on their own. Then one write begins for the body. It
   checks what a read's write checks (`admits`, `current`), and runs the queue's part: every check the queue makes for a
   body it stores itself (access, catalog, selection, budget, the page's state), then the body. The queue can refuse it
   there, and nothing has happened. Rows released meanwhile join this write.
2. **The page applies the body** in one turn, between two statements of that write (`betweenStatements`), when no row is
   left to write ahead of it. What the editing document releases in that turn is the repair. Until this turn the page
   knows nothing of the body: a write that fails, is refused or is cut off before it leaves the page as it is, still
   editable, and the queue downloads the body again after its backoff.
3. **The repair's rows and the recovery text** (`recoverPlaceless`, as in the section above, with the body before at
   hand) follow in the same write. It commits or is rolled back as a whole. What the person types from that turn on is
   stored behind it.
4. **A write that fails after the page applied the body** is written once more, applied once, with everything behind it;
   rows that were ahead of the body get a write of their own first. Failed again, nothing of the body is stored: the
   session builds the page again from the replica, so **the page shows what it showed before the body came**, with the
   person's rows on it. It stays editable, and its rows wait as after a read that could not be stored
   ([Storing a read](#storing-a-read), step 5): a read that is stored ends the wait, and the queue tries the body again
   after its backoff. With typing behind the body in the failed write, that typing was never stored: the page is
   `failed`, as after any failed write of typing, until Retry or until it is closed.
   Typing on another page caught in that write is stored by a write of its own.
5. **While a body is on its way,** the session's own read waits for it (`storing`), since what the read lacks is worked
   out against the replica, and a second body waits too.
6. **Pages whose session does not repair** (the page in the trash, `failed`, a sender's block, no right to edit, a page
   still opening) are stored by the queue with what the body calls for, as in the section above, once the journal is
   idle; the session then builds the page again when that write stored rows, and otherwise applies the body
   (`refreshBody`).

Access that ends, another sign-in and a restore are writes of their own, before or after this one or between its two
tries: before, the checks of step 1 leave the body out; after, they take the repair away with the page's other rows, and
only the person's own words stay, in the recovery text. Discard is offered once the sender's refusal is written, so it
comes behind both tries and finds every row of them (`body-access.test.ts`, each at five moments). A lock on the page's
unsent edits (Access lost, edits locked, under [As built](#as-built)) is a write of its own too: before, the body, the
repair and the recovery text are left out; after, the stored body goes and the rows stay locked as they are, the
repair's among them.

A page without the editor has no hold: the queue stores its
body in the same statements as before, in the same order (`test/downloads/body-writes.test.ts`).

`read-write-body.test.ts` and `read-write-placeless.test.ts` break the write at its steps, with a disk that fails and
with an app that dies there: by default every eighth step and the commit, with `NIBLOFT_BODY_STEPS=1` every one.

A write that never succeeds leaves the rows as if the body had never come: it fails twice after the page applied the
body, or the app dies in it, and the page is closed, or opened again from the body before. A server with [strict
updates](#strict-updates) refuses typing in a paragraph a browser joined away, and it becomes recovery text. One without
takes it into the removed paragraph, where nobody sees it. So before a request that is not strict, while the iPad knows of
a newer version of the page than the one it stored (`download_pages.wanted_version`, `newerBodyWaits`), the sender reads
the page whatever its rows hold, open or closed, and typing whose place is gone becomes recovery text: in the write that
stores the read (`repairStored`), or behind it when the page is open (`moveRepair`). While that read fails in a way that
can end, the rows wait for it (`RepairUnstored`); refused, it lets them go, as before. A change the iPad has not heard of
still loses such typing there ([What remains](#what-remains), the first item).

**Worse than when the body was stored alone**, on a disk that fails. Before, the page showed a body only once it was
stored; now it shows one that may not be:

- **Typed between the two tries, and only the body does not fit.** The person types on the page after the first try
  failed, and the second fails too, while a few typed words would still fit: a nearly full disk. The typing builds on
  the body, so it is rejected with it, and the page says that it could not save and takes no edits until Retry. Those
  words are lost in each of 216 made-up cases, in none before. And while the page is `failed` it repairs nothing, so the
  third refusal of a strict server sends its rows plain ([Strict updates](#strict-updates)): typing stored earlier, in a
  paragraph a browser deleted, is lost with them, in 6 of 6 cases with strict updates; without them it was lost before
  too. Words typed right after are also lost when SQLite stores the body and yet answers with an error. Known
  faults, not yet cured ([Not yet supported](#not-yet-supported)).
- **Typed between the two tries, and the queue refuses the second**, because the page's access, the catalog or the
  choice of downloads changed in that moment. The typing builds on the repair, which went with the body: the page takes
  no edits (`incomplete`) until the next read, and the typing then becomes recovery text instead of staying on the page.
  When the queue stores that body after all, a poll finds nothing newer, so storing it asks for the read (`verify`).
  Nothing is lost in 324 cases. The message with the recovery text is not true for all of it (Not yet supported).

Another sign-in between the two tries is no worse than before: the body's write leaves itself out, and a line joined on
both sides can show twice, as with a working disk (Not yet supported).

The `body-disk` tests, written in review, fail the write at its commit with the real download queue (`disk-fault.ts`,
`body-scenes.ts`): `body-disk.test.ts` (typing, closing, a sign-in, another body or a kill between the tries, the page
opened or closed as the body comes, a refused second try), `body-disk.typing.test.ts` (typing whose place the body takes
away, on another page and between the tries), `body-disk.signin.test.ts` and `body-disk.access.test.ts`. They run a
sample by default and all of it with `NIBLOFT_BODY_DISK=1`.

### What remains

- **Typing sent into a node the server had deleted.** The iPad's typing that reaches the server after another device
  removed its paragraph or text node is deleted there on arrival. Once acknowledged it is held, so it does not follow
  the other device's copy, and it is no longer the iPad's to keep: lost, as on `main`. The walk counts these as
  "dropped on arrival". On a server with [strict updates](#strict-updates) such a batch is refused instead: the
  tracker follows the typing into the other device's copy, or it becomes recovery text. A plain send (a server
  without them, or a fallback) still loses it.
- **The window.** Typing another device adds inside a node the iPad moved is rescued if the iPad reads it before the
  server applies the move: always for a move made offline, and online unless it reaches the server in the one round
  trip between the read and the send. The web has the same window for its own joins.
- **A block the browser swaps with the one beside it.** The browser's Mod+Shift+Arrow moves a block past its neighbour.
  Whichever of the two the person moved, the one that ends below is deleted and written anew, a quote with all its
  lines. So the window holds for it too: what the iPad typed into it is lost when the iPad's typing reached the server
  while that browser was offline, also when the person in the browser only moved the other block. When the iPad reads
  the swap before it sends, the typing follows: always with strict updates, because the server refuses the typing.
  Without them typing alone is sent unread, and is lost when the swap arrives first, too. List items are another case
  (Known differences from the web, below). Pinned in `together.moves.mixed.mjs`, "FAULT: the browser moves a line, a
  quote or a divider past the block beside it ..." and "FAULT: against a server without strict updates, the browser
  moves a line, ...".
- **A block the iPad moves past the one beside it.** Move up and Move down write one of the two anew: what moves, or, where
  that is a card, the text it passes. The window holds for the lines written anew. What the browser typed into them while
  it was offline is lost when it arrives after the move; what it typed into the others stays. When the browser's typing
  is there first, the iPad reads it before it sends and the typing follows, also without strict updates. When both sides
  move the same line past the same neighbour and the iPad's move arrives first:
  - a line both moved down shows twice. Moved up it shows once, because the browser writes the other line anew;
  - a list item both moved shows twice, up or down, **and the item it passed is gone**. The browser writes the text of
    each of the two items into the other, and one of the two is the item the iPad's move has deleted. The page's history
    on the web has it: the server keeps a version when editing of the page begins, every ten minutes while it goes on,
    and when the last person leaves. What was written in the item since the last of these is in none. Pinned with the
    restore, "a list item that went because both sides moved the one beside it comes back from the page's history".

  When the browser's move arrives first, every word stays once: a line both moved down has an empty line beside it
  (Known faults, above), and a list item is back where it was (Known differences from the web, below). Pinned in
  `together.moves.mixed.mjs`, "FAULT: the iPad moves a line, ..." and "FAULT: both sides move the same line past the
  same neighbour ...". A mark or a check the browser sets on such a line is lost in both orders (Formatting, below):
  `together.inline.mixed.mjs`, "FAULT: the browser makes a word bold in a line the iPad moves up or down ...".
- **Comments on the moved half.** Enter keeps the longer half in place, so a comment on the shorter half still loses
  its passage: its anchor points into the characters the split deleted, as on the web for either half.
- **Formatting.** A rescue places text by the nearest moved character; formatting is what the server shows on the
  original. A link or another mark that went with the text node comes back on the typed text where the text beside its
  copy has it. Another device's concurrent mark or attribute on moved text stays on the deleted original, as on the web.
- **A word typed in a link that ends beside plain text** is plain. The browser presses Enter in the text before the
  link: the word stays in the upper line (Known differences from the web, below) and the link goes to the lower one. Or
  the browser types in a link stored without all six attributes: a word the iPad typed at its end stands just after the
  link. In 24,000 random runs of an iPad and a browser beside such a link, a linked letter ends plain in 570; in 12,000
  of two iPads, in 175. Beside a link stored in full it is 454 and 168. In 4 and 2 of the runs the plain letter still
  stands inside the link. This was counted before the repair put whole lines back, and not again since;
  `apps/web/test/documentModelLinks/compare.test.ts` counts it.
- **Two iPads** that both read before either move reaches the server both keep their copies: text shows twice, never
  disappears.
- **A copy whose source the server deleted goes**: an Enter whose moved half the browser rewrote at the same moment
  leaves that half in the first paragraph.
- **The same text hidden twice.** When the browser moves text the iPad moved into a paragraph the iPad removed, and the
  same text is also hidden where a rescue shows it (typed again in a paragraph the iPad joined away), the iPad cannot
  tell which is the move: its copy settles, as before the check above, and the moved text goes. Keeping it instead would
  show the text twice whenever the rescued one was the move, as a variant of the check that kept it did in the walk.
  `moves.rules.test.ts` pins both cases. A copy that stayed also stays when the browser deletes its own copy later: the
  deleted text comes back, as on `main`.
- **Text cut in one save and pasted in a later one.** The browser cuts a paragraph the iPad moved, the iPad reads, and
  the browser then pastes it into a paragraph gone on the server. At that read nothing is collected and the cut is a
  plain deletion: the iPad's copy settles, and the pasted text is nowhere, as on `main`, every time. No rule on the iPad
  can tell ([Not yet supported](#not-yet-supported)). Pinned as "LIMIT: the browser cut the text in one save ..." in
  `moves.settle.test.ts`, as the other limits of this rule below are.
- **Text pasted in one save, its original deleted in a later one.** The mirror of it. The browser pastes a copy of the
  paragraph the iPad moved into a paragraph gone on the server, the iPad reads, and the browser then deletes the
  original. At the second read nothing new is collected, so the iPad's copy settles and the text is nowhere, as on
  `main`. That is the rule: what was collected before the read that deletes the source does not count, or every deletion
  after it would bring its text back.
- **Text twice where the tracker does not see it.** Something of the browser's arrived collected, and a piece of the
  moved text shorter than 8 characters shows only inside text the browser typed anew: "Milk", typed on after the join.
  The iPad's copy stays beside it. In the walk 737 of 4,880 seeds with a fresh browser end with a token twice, against 4
  under the rule before; in the runs on readable text below, 118 of 3,000 with prose and 137 with similar lines, against
  6 and 6.
- **Deleted text back.** The browser deletes the paragraph on purpose while something else of it arrives collected in
  the same read. On the iPad that read is the same as one that hides the text, so the copy stays and brings the text
  back: in 503 of the 2,440 walk seeds with a fresh browser that deletes text, against 3 before, and, in the measurement
  of the design's prototype, for 37 % of the copies of text it deleted.

  These rates rank rules rather than predict what a person sees: the walk moves paragraphs of a few characters from both
  sides at every step, where nearly every piece is shorter than 8, and removes paragraphs all the time.
- **Hidden text that looks shown.** A copy settles, though the server shows its text nowhere, where the browser wrote
  the like of it elsewhere in the same window, and what stays can be a fragment:
  - the same 8 characters or more, in any text: the shared stretch goes, and with it, by the standard for moves, shorter
    pieces of 2 characters or more the two share, wherever they lie, such as ", paid" after an invoice number;
  - an equal paragraph, however short (the next entry), or a new paragraph that holds the whole of a short one and not
    much more: "Milk" goes for a new "Milk 2x". One that is only alike in shorter stretches takes nothing;
  - text before or after a mention or a hard break, as a whole run is a text node's and not the paragraph's: beside a
    new "Meet @Ben at 5", the hidden "Buy milk @Anna at 5" loses its " at 5". The cure would be that a whole equal run
    under 8 characters vouches only when it is the paragraph's whole content;
  - a similar line it had cut in an earlier read and pasted in this one: its source is deleted before the window, so it
    stands for the hidden line, and "AlphaAnna" is left of "Call the dentist about Anna".

  Measured on this build with readable text, 3,000 random runs each: the iPad removes and joins paragraphs while a
  browser that has read none of it joins, splits, types, drags and deletes. Of the hidden characters, 29 of 5,105 went
  with prose (pieces of this file), and 538 of 4,734 with short lines alike by design ("Call the dentist about ...",
  "Meeting with ... on ..."). In each of those 26 runs other text on the page shares a stretch of 8 characters or more
  with what went. The rule before deletes 5,105 and 4,696 of them.
- **Two similar lines paired crosswise.** The iPad joined two similar lines, and the browser hid the one and typed into
  the other. Each shown stretch goes to the deleted line it fits longest, which can be the wrong one: of "Call the
  dentist about Anna" (hidden) and "... about Ben" (shown, with " again" typed in it), "Alphabout Anna" and "OmegaCall
  the dentist again about BenCall the dentist" are left. The hidden line is torn, and no character is lost. `main` loses
  the hidden line.
- **A paragraph deleted and an equal one written in one read is a move** (decided in review). When another device
  deletes a node and writes a copy of it with the same text in the same read, whatever its length (`x`, `ok`, an emoji,
  two spaces, an equal list item), the iPad takes it for a move, and its unsent typing in the deleted node goes into the
  copy: " Anna" typed into a list item "Call" ends in the browser's new "Call" item. Deleting a paragraph and typing the
  same text elsewhere within one read cannot be told from moving it, and the typing was never sent, so nobody deleted it
  knowingly: it shows once, beside the text it was typed after, where `main` loses it without a trace. No threshold
  tells the two apart (the second review measured a minimum of two units: 37 failing seeds in 1001-1400 instead of 10;
  sixteen: 193), and equal paragraphs of any length match anyway. Typing the server acknowledged is not moved: delete
  wins. Pinned in `moves.rules.test.ts`, "decided: ...", the acknowledged case included.
- **A paragraph deleted and a similar one written in one read is a move too** (decided in review). The same holds for
  different text that shares more than half of each in stretches of two units or more: the browser deletes "the cat sat
  on the mat", which the iPad is typing " IPAD" at the end of, and writes "the dog sat on the log" elsewhere in the same
  read. The iPad takes it for a move, and its unsent typing lands where its nearest shared character maps to, inside the
  other person's new text, which can be mid-word: `the dog sat on the  IPADlog`; "Buy milk and bread" and "Buy eggs and
  butter" give `Buy eggs and b IPADutter`. That is what a browser rewriting a paragraph looks like, the common case,
  which must keep working, and the typing was never sent: it shows once, where `main` drops it. Two reads apart, the
  deletion and the new text are no move and the typing goes, as on `main`. Typing the server acknowledged is not moved:
  delete wins. Pinned in `moves.rules.test.ts`, "decided: ... a similar one", both examples, the two reads and the
  acknowledged case included.
- **Thresholds.** A copy covering no more than half of a node or of the item it lies in is no move, so what was typed
  into its original goes with it (walk seed 1204, below). An equal copy of a whole node is a move whatever its length
  (above). Walk seed 1117: an Enter moved a one-character left half into a new paragraph, the browser joined that
  paragraph away, and the iPad's unsent join into it went with it. With Enter keeping the left half, as on `main`, that
  seed passes; four fresh-browser seeds fail only with the longer half kept (1117, 1271, 1327, 5391), against eight that
  fail only without it.
- **Text with emoji is lost where any other text is.** It goes by the thresholds above and by those for hidden text, an
  emoji as two characters. The code before miscounted text that follows an emoji, and by that kept some lines and some
  unsent typing that these limits give up, as it lost others that they keep: of 224,000 made-up scenes with emoji, 805
  keep text it lost, and 529 lose text it kept. Each of those 529 loses the same with two letters in place of each
  emoji.
- **Text moved between two reads.** Text another device types and moves between two reads of the iPad reaches the iPad
  only as the copy (the server collected the original), so nothing beside it can follow it; where that typing is most
  of what moved, the copy is no move, and the iPad's typing in the paragraph goes with it, as on `main`.
- **A joined line that another editor deletes, between two browsers.** Joining a paragraph with a hard break (or another
  inline node) into the one before can keep the second paragraph and write the first one's text into it: y-tiptap's
  `updateYFragment` keeps the paragraph whose inline node it finds again. It keeps the first one where at least two other
  blocks stay as they were and one of them follows the pair, and always where the lines are plain text or the first one
  has such a node too. The iPad does what the web does, which the tests of both require. Whichever paragraph is kept, an
  editor that deletes it before it reads the join deletes the other line's text too: "Alpha", then "Beta line", a hard
  break and "second line", end as "Omega" alone. The iPad puts its line back ("A line put back", under
  [As built](#as-built)); the web has no move tracker, so two browsers still lose it. Pinned in the web's
  `documentModelMoves.test.ts`. When the browser joins the second paragraph into one that is gone on the server, that
  one's text goes on the iPad as well ([Not yet supported](#not-yet-supported)).
- **A line put back where it should not be, or not put back.** Each is pinned in `moves.putback.test.ts` as a LIMIT or
  among the tests named there:
  - *Twice.* The browser moves or rewrites the line without having read that it was joined, and saves too late for the
    iPad to read it before it sends the join and the line put back: both show, as after any move the iPad sent. The save
    can also arrive while the iPad sends, between its last read and the server's answer. The same where the page is
    downloaded again or the iPad killed, and the line put back was joined, split or typed in since. Two iPads that
    joined the same lines, both unsent, each put the line back. On 144,000 made-up scenes beside `main`, 18,197 lose
    fewer lines and 1 loses one more; a line shows twice in 108 fewer and in 116 more, and in 28 of those `main` ends
    right (24 of the first kind, 4 after a download or a kill). In the typing walk, where the browser often acts while
    the iPad sends, 10 of 7,355 seeds end so.
  - *Though someone deleted it.* The browser deletes the line without having read that it was joined, and that too is
    saved too late for the iPad to read it before it sends: the line put back stays, as any copy the iPad sent. So it
    can where the person typed into the line put back or joined it on, where the page is downloaded again, and where the
    browser wrote something and removed it again, which could be a copy of anything ("A copy whose text the server may
    show nowhere"). In the same scenes a deleted line shows more often than on `main` in 498 and less often in 226, and
    in 117 of the 498 `main` ends right. In 79 of these the browser deleted the line, its save too late as above; in 29
    it had saved before the join was sent, about 14 of them with a download in between and the rest at a limit of
    `keepUnseen` that `main` has too; in 1 it was both. In the other 8 the person on the iPad had deleted the line. 3 of
    those are right, as the browser had written the line anew and the person then joined that one; in 5 both versions
    show the same text and only later steps of the scene differ. In the typing walk 32 of 7,355 seeds end so, all of the
    first kind.
  - *What a browser wrote into it.* Where the person deleted the joined line, what a browser typed into the line
    meanwhile goes with it, as on `main`; the iPad cannot tell that line from one still wanted. Keeping such text would
    bring lines back that the person deleted. In 3 of 2,000 seeds of the loss walk with the page closed (101136, 101423,
    101976) and in 1 of 4,800 of the structural walk (120019) a browser's word goes this way. On 48,000 harder scenes,
    whose rows are stored as one the way the app does it and whose person often deletes a line put back, this and the
    check for a line deleted again cost a line in 7, which `main` loses in all 7.
  - *After the server is restored to an older state* two seeds of the loss walks with strict updates end worse than on
    `main`: in 5200589 a line shows twice; in 5200404, with the page closed, a word the person typed is neither on the
    page nor in the recovery text, where `main` shows it in the wrong line and with a paragraph the browser had deleted.
    The last is typing brought back by undo ([Not yet supported](#not-yet-supported)).
  - *Out of its place*, in 15 of 1,836 scenes: the line goes right after the node it stands for, and where the person
    made or lifted a paragraph there after the join, that can be on its wrong side.
  - *Shown and recovered.* With strict updates, what the person typed into the line before joining it comes back with
    the line and is also kept as recovery text: the naming plan (`planNames`) sees it in the join's deleted copy and not
    in the line put back. On `main` the line is lost and that text is recovery text alone. In the typing walk 52 of
    7,355 seeds end so. In one (104029) other typing in the same paragraph is lost as well ([Not yet
    supported](#not-yet-supported)). Pinned in `settle.test.ts` and in the typing walk. Where a newer body brings the
    deletion it is so without strict updates too, with the page closed, open or the app killed ([Not yet
    supported](#not-yet-supported)).
  - *Not put back*, so lost as on `main`: a line over a journal row's 96 KiB; one whose list item or quote holds
    something else the server shows; one whose surrounding node is gone from the server; fewer than four characters left
    of a longer one; one whose joined words the person deleted and brought back with undo (40 of 384 cases). What the
    person typed into the joined text after the join goes with the deleted line, as before.
  - *Undo and redo of the join.* A join undone and done again with redo loses the line as on `main` while the page stays
    open; opened again before the send, it is put back. In the model alone, undoing the join after the line was put back
    shows it twice; the iPad refuses that undo step ([Guarded steps](#guarded-steps)).
  - *Where the rows were stored as one and the page was downloaded again*: a hard break or mention can be missing from
    the line; a line joined together with one that the browser moved or deleted can be lost, as on `main`; of two lines
    with the same text, one can be missing. With a second download, a part the browser deleted can come back, and a line
    of which the person deleted a part in the middle shows once more, whole; what the person typed into a line before
    joining it goes when the browser deletes that line, as on `main`.
- **A new paragraph in a quote that a browser writes anew with a heading in it.** The iPad presses Enter at the end of a
  quote's paragraph and types, unsent; the browser writes the quote anew and turns that paragraph into a heading. The
  page ends with the browser's quote alone, on `main` too. A node pairs only with a copy of the same name (`nodePairs`):
  the paragraph pairs with no heading, so neither does the quote around it, and the iPad's paragraph has no place to
  follow to. Against a server with strict updates its text becomes recovery text; against one without them it is gone
  without a trace. It is kept when the paragraph stays a paragraph, when only the paragraph is written anew, and when
  the quote is taken off or made a list. Pinned, not fixed, in the model's `moves.standins.pairs.test.ts`, "LIMIT: it is
  lost where the browser also turns the quote's paragraph into a heading".
- **No session open.** A repair larger than a row (`UPDATE_LIMIT`) is not made: the sender stores neither it nor its
  read and sends as before, so what another device typed into the moved part goes, as it did before this change.
- **Access ending before the read** that would repair: own typing the server dropped inside a paragraph the browser
  joined away is neither on the server nor in the recovery text.
- **A browser that edits without reading** while the iPad moves the same text: both moves apply, and text can show
  twice or go. The walk's stale browser only checks that every side converges.
- **Seeds that still fail** in the walk with a fresh browser (the table above). Each is a token lost at the end that the
  walk could not count as one of `main`'s losses it names (dropped on arrival, gone with its paragraph, moved by both),
  or text twice at a send as with the tracker off; none is text a repair removed or doubled. Without `extended`: the
  iPad's typing in 1005, 1204, 1241, 1269, 1271, 1362, 2144, 2338, 2356, 2393, 5204, 5208, 5335, 5340, 5350, 5394, 6041,
  6113, 6144, 6148, 6169, 6180, 6204, 6234, 6399, 7197, 9056, 9139, 9310, 9314, 9341 and 9382; the browser's in 2069,
  5242, 5391 and 7276; the page's original text in 1117, 1327, 2163, 5001, 5051, 5073, 5322, 6010, 6093, 6346, 7034,
  9035 and 9272; text twice in 9062. With `extended`, 65 lose the iPad's typing, 17 the browser's and 9 original text,
  and 3 show text twice (6038, 6320, 9206). Reduced, one per kind of token: 1117 (the threshold above); 1204, where the
  browser joins two paragraphs into the one before, the second just split off from a longer one, and the iPad reads both
  joins at once: Yjs merges the two copies into one item, the second copy's original stayed in a live text node (the
  split kept it in place) and cannot be compared, so the first match covers half the item and is no move, and the iPad's
  typing in that paragraph goes with it; 1301, which the walk now counts as gone with its paragraph, where the browser
  types into a paragraph an iPad undo removed and wrote again as a new node before the iPad read the typing, in a text
  node of the browser's own with no copied unit beside it to anchor at, so it goes with the paragraph. `main` loses the
  last two the same way.
- **Seeds the settle correction changed** (6001-6400, `extended`). 6038 lost a character to a settle before the first
  check, then a token of the browser's that went with a paragraph; now the copy stays and the seed shows a character
  twice at step 35, as it does with the reads alone and with the tracker off. 6320 passed and now shows a character
  twice at step 78, as with the tracker off: the tracker keeps a copy it is unsure of. 6316 passed and now loses two of
  the browser's tokens at the end; the steps run the same with and without the correction up to the last one, and the
  tokens go at step 39 either way, with the whole page (the iPad joins a paragraph into one the browser had removed),
  which the walk counted as gone with its paragraph. At step 79 the correction keeps a copy that brings the paragraph's
  other text back, as `main` does, so that count no longer applies.
- **Text twice from Yjs's merge.** Seeds 9062 and 9206 show text twice after a read, before any repair, and seeds 8186,
  8263 and 8346, outside the measured ranges, at a send, with the tracker, with the reads alone
  (`EDITOR_MOVES_TRACKER=reads`) and with neither (`EDITOR_MOVES_TRACKER=0`); 8186, 8263 and 8346 also with `main`'s
  Enter, which keeps the left half: Yjs's merge of concurrent edits doubles it, as on `main`, not a repair or a read.
- **A join that reaches the iPad only in a body** follows at the body write ([A body stored under unsent
  rows](#a-body-stored-under-unsent-rows)); where the body before is gone or the rows wait for their reconciliation, the
  typing becomes recovery text ([Not yet supported](#not-yet-supported)). The session walk with the browser's Backspace
  (`NIBLOFT_SESSION_JOINS=1`, off by default) no longer loses a token on seeds 9, 25 and 30 of 1-40, nor on 312, 318,
  349 and 353 of 301-360, and with strict updates on none of those nor on 339 and 346. Without strict updates, 339 and
  346 still lose one token each, as on `main`, both through paths this does not change: in 339 the browser typed into
  a paragraph and joined it away between two reads of the iPad, so its copy holds more of its own text than of what
  the iPad saw and is no move ([Thresholds](#what-remains)), and the iPad's typing there goes with the paragraph; in
  346 the join reached an editing session that was read-only (the page in the trash), which applies and stores reads
  but repairs nothing. Both iPads then send the typing into the collected paragraph: with strict updates the round
  recovers it.
- **A kill after a read on a torn page.** On a page where a move may be torn (`torn`), a read is applied and stored,
  and the tracker repairs nothing. When that read calls for a settle (a join the browser made too,
  the iPad's unsent), the settle is made by the first read after the page is whole again. A kill in between stores
  nothing that makes it: the relaunch's build never settles, so the join shows its text twice ("charliedeltadelta"), in
  both modes. `main` does the same since rows are set aside, with its read stored first. Holding reads on such a page,
  as a read-only build holds them (`holdsReads`), is no cure: only a read can bring the text the rows wait for, so the
  page would stay read-only. A cure stores what the settle needs with the read, the server's state vector: without it a
  build that settles takes text from everyone ([Storing a read](#storing-a-read)). Pinned in `torn-reads.test.ts`,
  "FAULT: killed after that read ..."; the same without the kill passes.
- **Moves told by records, compared with moves found by text.** `moves.records.random.test.ts` of the model opens the
  same page both ways and then reads, repairs and sends it: 28,000 random pages with unique letters, 28,000 where letters
  repeat. Where nobody deletes, every character has to end on the page once. Records leave fewer characters missing or
  shown twice in 225 and 195 of these pages, more in 16 and 33, and in 1 and 3 fewer in all but more missing. The test
  pins those seeds, and 337, which ends worse only since lines are put back ([Not yet supported](#not-yet-supported)). All
  counts here and under [Records of edits](#records-of-edits) are from before lines were put back; since then only seeds 1
  to 400 and the pinned ones were run. (Seed 10101 gives the iPad and the browser the same client ID and is no fair page;
  none of these counts has it.) They go one of these ways:
  - *Shown twice.* The server had deleted a line's text before the page was opened, as a browser moved it, so the iPad's own
    copy never settles (the next item). By records the browser's copy or its typing goes where it belongs, beside the
    iPad's; comparing text found no place for it. Or both show either way when the page opens, and comparing text, which
    knew of no move, sent without a read, so the server dropped the iPad's copy with a line a browser had just removed.
    With a read before every send, which a strict server brings about, 8 and 7 of these pages are no longer worse. In one
    page (seed 23044) a single letter shows twice, as in a page that stays open: a browser's copy holds an equal one.
  - *Missing*, in 3 and 6 pages. In one of them (seed 557) nothing more is gone than by text: there a word shown twice makes
    up for it in the count. In all others but one, comparing text kept a word the browser typed into a line that was gone, by
    pairing an equal letter that has nothing to do with it, and put it in the wrong place. The other (seed 15438) is typing
    the server had, in a line a browser moved before it read that: it goes, as in a page that stays open. Comparing text
    kept it, in the wrong place too.
  - In 3 pages (11518, 14821, 23334) the browser's copy is shorter than the 8 characters a settle asks for.
  - Not in these pages: equal letters in the page's first line, with a line break after the caret. An Enter between two
    halves that start alike ("Buy milk Buy eggs") leaves them where they are. In 35,000 pages aimed at it by the first
    generator none is worse than by text ([Records of edits](#records-of-edits) has the rule and what is left).

  Where people delete as well, 296 and 362 pages end differently. A letter someone typed is gone from 15 and 21 of them.
  Most stood in a paragraph or a selection the iPad's person deleted: delete wins there, as everywhere else, and comparing
  text had kept it by taking the deleted letters for moved ones. In 3 and 6 of these pages nobody had deleted it: it stood in
  a line the iPad had joined another one to, unsent, and the browser removed or moved that line. With every letter another
  one, comparing text loses the same letters in all 36 pages. In 57 and 12 pages a letter is there that was lost by text. In
  2 pages with unique letters one shows twice, in a line that shows twice either way.

  In a third kind of page the iPad keeps each row until a read's page holds it, as the app does, replies get lost, much is
  undone and redone, and every letter is another one, so nothing is right by luck. Of 28,000 pages where nobody deletes and
  28,000 where both do, records alone lose a letter in none and show one twice in 7 and 4; text alone loses one in 33 and 42
  and shows one twice in 119 and 110. In 5 of those 11 pages text shows other letters twice, in 3 it loses 4 to 14 instead,
  2 are the next item, and in the last the browser's copy is shorter than 8 characters. In 140,000 pages of each, records
  alone lose a line of 2 letters in one (seed 68698), as a page that stays open does. In 160,000 other pages they do in 4
  (seeds 204299, 204635, 326192 and 342568), about 1 in 40,000, and a page that stays open loses the same text in all of
  them. Text alone loses a letter in 215 of the 160,000. Records alone show one twice in 45, text alone in 623.
- **A replayed move whose original the page's body had already lost never settles.** A move settles when the server deletes
  the text it moved. If the server had deleted it before the page was opened, the iPad's copy stays beside the one another
  device made, and the text shows twice: by records and by text alike, as on `main`. Letting such a move settle as well was
  tried with records. In the same pages it leaves fewer characters wrong in about 2,000 of each kind, not 200, but takes
  text away in some where the other device's copy landed in something already deleted (seed 1882 loses a whole line). A
  read says that something arrived already deleted and a page's body does not, so this needs a check of its own first. Not
  done.
- **Reading records has no work budget, and what is left was not measured on an iPad.** Comparing text stops at 4,000,000
  units (`MAX_WORK`); reading what a row's record tells stops nowhere, and its time
  grows with the square of the pieces the rows move. What bounds it is the size of a record (64 KiB, about 13,000 pieces)
  and of a row; nothing bounds the number of rows. The worst cases the first review found, in Node: a line of 1,500 pieces
  by two devices, split, joined, deleted and brought back 10 times, opens in 552 ms by records and in 87 ms by text. A line
  of 4,000 pieces split and joined takes 289 and 66 ms, a join of 5,000 characters undone and redone 60 times 1,463 and 838
  ms. Run again, the median of three times: 390 to 520 and 22 to 31 ms, 220 to 300 and 13 to 20 ms, 1,300 to 1,770 and
  770 to 960 ms. So these take up to a second more, and up to 20 times what comparing text takes.
  One such cost is bounded now: equal letters that stay in each other's place, more than 4 s to open a page of 500 rows made
  for it ([Records of edits](#records-of-edits), "The bound"). **What the rows copy is not bounded, and a page made for it takes
  over a minute.** The bound does not count rows of undo and redo, whose copies are their own. The review of round 5 joined a
  paragraph of short pieces, every other word bold, to the line above it, and undid and redid that in rows of their own:

  | Pieces, times undone and redone | Pieces all rows copy | By records | By text |
  | --- | --- | --- | --- |
  | 100, 200 | 20,100 | 3.0 s | 0.9 s |
  | 600, 50 | 30,600 | 6.2 s | 2.7 s |
  | 200, 200 | 40,200 | 8.4 s | 2.6 s |
  | 400, 200 | 80,400 | 30.1 s | 7.1 s |
  | 600, 200 | 120,600 | **74.2 s** | 14.6 s |

  That is processor time in Node on a Mac under load, two to four times what the same Mac takes when it is less busy, and not
  measured on an iPad. The time over text grows with the square of the pieces that all rows together copy, not of those one
  row moves: `recordedMoves` goes through what every earlier row copied for each piece. Without formatting it is less: 2,000
  characters deleted, then undone and redone 500 times, open in 0.8 s and in 5 ms by text, and a line of 2,000 characters
  joined to the one before it, and that undone and redone as often, in 1.4 s and 0.5 s (a less busy Mac, the least of up to 15
  runs, as in "The bound"). Ordinary writing on formatted pages and in pasted logs copies 1 to 2.5 pieces a row, and 2,000 such
  rows open in 0.29 s, by text in 0.12 to 0.15 s. **Not done yet:** bound what the rows copy, in the
  same place and shape as the letters (past 20,000 pieces or 250,000 letters the page would open by text, which ordinary
  writing reaches after some 8,000 rows), and measure on an iPad: the page of 600 pieces with 50 and 200 repeats, the 2,000
  characters deleted and brought back 500 times, two dashes with 3,000 rows of Enter, Backspace, undo and redo, and 5,000 rows
  of ordinary writing on a formatted page.

## Records of edits

> **Used where a page is opened.** Every row an editor writes is stored with its record, and the move tracker replays the
> iPad's own rows by them (step B). Everything else decides as before, the naming plan of a strict send among it.

Several faults in this document have one cause: the iPad has to tell its own typing from text that an edit only
moved, and it does so by comparing text. Equal words and letters are then taken for each other. A record keeps what the
edit itself knew: which units of a journal row show what was typed, which are copies and of what, and why a repair
deleted something. The [document model's README](../../../../../packages/document-model/README.md#what-an-edit-wrote)
gives the fields, the stored form and the tests.

What decides by records comes in steps, and until its own step everything decides as before. All but G need A; C comes
after B, and E after D.

| Step | What it adds | What still remains after it |
| --- | --- | --- |
| A (done) | The record: the model tells it, `record.ts` builds it, and migration 608 stores it with each row (`document_updates.written`). The migration also adds the mark on recovery text that access had ended (`sync_detached_updates.ended`), for step F | By itself nothing decides by it |
| B (done) | The move tracker replays the iPad's own rows by their records | Edits made while the page is open, and another device's moves, are still recognised by comparing text: the first are not rows yet, the second have no records. Sent rows lose their record when a newer body covers them. More below |
| C | The naming plan of a strict send, and with it recovery text, follow records instead of looking typing up by its text | Hard breaks and embeds are followed, but recovery text holds text only. Someone else's text that this iPad moved into a paragraph another device deleted still sends the batch back to a plain send. Typing deleted after a plain send stays lost |
| D | A row placed in another restore generation stops deleting a copy whose source is alive there | A second copy of recovery text after a third refusal, until E |
| E | A deletion stays with the copy that belongs to it when the sender gives up on a row, and a new naming row follows a third refusal | A request still on its way after the read that decided. Text whose paragraph someone else deleted since. Embeds and hard breaks |
| F | A draft's check that text is the person's own, and the reason shown with recovery text | Drafts write no records, so `typed.ts` goes on deciding for them |
| G | A move torn by the sender's repair of another device's row: its deletions wait until the text has arrived | Needs no record. An unrelated deletion in the same row waits too |

Four rules hold for all steps:

- **All or none per page.** Records decide only if every own row of the page has a complete one. In the prototype, batches
  where some rows had no record lost typing that today's rules keep.
- **Copies are read in order.** Where equal letters changed places, a unit that was there stands for another one from that
  row on, also one the server has. So what was typed is looked for where the records say it stands at the end of the
  batch, not at the units it was typed as. With the prototype's plan for step C reading them so, "The plan" typed before
  someone else's "The place" is recovered whole, as a text without equal letters is. In merged rows one unit can be named
  more than once, and `back` holds from the first copy that names the unit until a later one does.
- **Not complete is the safe side.** Where equal letters changed places, an undo or a redo of that edit has no complete
  record, nor has text typed over a selection when an equal old letter keeps a typed one from its place, nor, after any
  of these, an undo or a redo that brings text back until the page is opened again. The page then keeps today's rules.
- **An undo after a relaunch does not exist**, so a record says what an undo brought back (`back`) only for typing since
  the page was opened. Rows already written keep theirs.

**How the tracker reads them** (`applying` in `moves.ts`, `recordedMoves` in the model's `moves.ts`). A build replays the
rows on this iPad for the session, for the sender's read before a send and for the naming plan. When every row of the page
that this iPad wrote has a complete record, sent or not, each gives its record to `replay`, and the moves of text come from
there. When one has none, all of them are compared by text, as before, and so they are when the rows leave more than 1,000
letters in an equal one's place ("The bound" below).

- A unit that stands for another one at the end of the row is that one's copy, if the row deletes the original and did not
  write it itself. The records of a row are read whole and in order, so a unit that took an equal one's place is known too,
  also one another device wrote.
- An undo or a redo writes text again whose original was deleted before the row. If the row deletes the copy an own move had
  made of it, or whatever else stands for the same first unit, the text moved back. If another row on this iPad had deleted
  that first unit, the text is here again and no move. If neither, the page's body covers the row that deleted it, and
  nothing on this iPad tells whether that was a move: those units are compared by text, and so is what a later row takes
  from their place.
- Whatever an undo or a redo wrote again, and text that one row wrote and moved on, is kept with what it is now
  (`broughtBack`), as Yjs does while the page is open (`redone`). A later undo that deletes it moves it back like any
  copy, so typing in it follows. A line a browser moved carries it: the browser's copy holds the first one.
- Of several copies of one unit in a row, the last one shows, also when another device deleted the ones before it.
- Paragraphs and text nodes are no units of a record. They are matched as before.
- What the rows themselves wrote and an undo and a redo brought back in its place counts as unsent typing, also when the
  server has the first copy: a browser that moved the line may not have read it, and then it follows the line. If the
  browser had read it, its copy holds it, and it shows once. By text it shows twice. In a page that stays open such typing
  goes with the line instead, as all typing the server has.
- An equal letter can stay where another one was to go: Enter in "Buy milk Buy eggs", in the page's first line with a line
  break after the caret, deletes the second "Buy " and leaves the first, which now stands for it; the copy stands for the
  first. Two letters show then, for two originals that anyone may have moved. The one that stayed goes when either
  original does: with itself, or by the move of the one whose place it took. So the copy goes only when the server deleted
  both, and as many equal letters go as the server deleted (`placesGone`). This is followed through earlier rows and, where
  a place was that of a letter that stayed too, to the last one. What an own row deleted that the server has is nobody
  else's deletion and does not count, nor does what was gone before the row. Where any of these deletions left a text the
  iPad cannot see, the copy stays.

  A deletion counts once over openings too. When the open page has read that someone deleted "Buy milk ", its repair lets that
  half go, and the repair's row says for which deletion (`gone`). Opened again before the rows are sent, the page does not take
  that deletion for one of the letters whose place was taken (`answered`): the "Buy " of "Buy eggs" would go with it. The review
  of round 5 found it going in 72 of 2,160 such openings; now in none.

  And where the person took a letter out that an equal one stood for, someone else's deletion of the place that one took is
  taken for the same letter (`answeredIn`): both can have deleted "Buy milk ", and of two equal beginnings a browser deletes
  the last. So the start of what is left stays. Without it "eggs" was left of "Buy eggs", in lines that only start alike: of 11,772
  openings with deletions and typing on the iPad, 133 lost more than by text (the same review), and 3 do now. With a third edit
  1,256 of 113,076 did, and 137 do ([Not yet supported](#not-yet-supported)).

  That has a price, taken knowingly: where the two took out different ones of two equal words, one stays, a word too many and
  not one too few. In the review's 17,360 random pages, 30 show a word more than without this rule, and 17 one more than by text
  (12 without it); of the 11,772 openings 36 show more than by text (28).

  Words can end split over two lines that comparing text keeps whole, with nothing lost: Enter waits before "Buy eggs", a
  browser deletes or moves "Buy milk ", and the page opened again has "Buy " and "eggs", by text an empty line and "Buy eggs". Of
  the 1,080 openings of such lines where a browser deletes, 270 do not end as meant by records and 280 by text.

  Checked with every sequence of up to three edits (Enter, Backspace) on lines of two to four parts that start alike, where
  a browser moves or deletes any choice of the parts: in 63,132 openings, and in 9,684 of two edits on repeated words, every
  letter ends on the page once. With the first rows on the server, 48 of 25,662 openings show letters twice that show once
  by text: the iPad wrote them, brought them back in their place, and such text never settles (above). In headings, quotes,
  lists and bold text it is the same rule: none of 270,540 openings loses a letter, and 3,000 show one twice that shows once by
  text, most of them where the iPad took a line out of a list or a quote and so wrote it. In all of these the browser changes the page
  once, the page is opened once after that, and the iPad deletes nothing. Otherwise equal words can end worse than by text: [Not
  yet supported](#not-yet-supported).
- A move settles as before, and a repair writes the same.

**The bound** (`MAX_STAYED` and `byRecords` in `moves.ts`, `stayedIn` in `record.ts`). What equal letters that stay in each
other's place cost grows with their number and with that of the rows: 500 rows of Enter and Backspace in a line of 200
dashes took more than 4 s to open. So before any row is applied, the letters are counted that the page's records put in
another's place without their row having written them. Up to 1,000 the page is opened by its records, past that every row
is compared by text.

- *All or none, and the same each time.* The count needs only the stored rows, whichever of them the server has and
  whatever the page's body holds, so the session, the sender's read before a send and the naming plan decide alike, and a
  relaunch does too. One row without a complete record and one letter too many lead to the same place: the whole page by text,
  as every page was before there were records.
- *Why 1,000.* It is 2.7 times the most found on a page of ordinary writing: 377, on a page of notes between rulers of 60
  dashes and signature lines of 40 underscores with a line break, where 5,000 rows leave 161 to 377 (the review of round 5).
  Nothing else came near. 5,000 rows of typing, Enter, Backspace, words deleted and undo leave 4 to 17 letters in prose, 5 in
  a list of tasks, 0 to 3 in logs and code, 3 to 22 in Chinese and Japanese, 28 to 60 in tables as text, forms with lines to
  fill in, pasted chat, and between lines of dashes and table bars. 1,000 rows of nothing but Enter and Backspace in one line
  of prose leave 26, and of 20,000 random pages with equal letters the most is 26. The page made for it has 49,501. One Enter
  in a line of more than 1,000 equal characters passes the bound too: that page opens by text, as it did before records.
- *What it costs just under it.* The shorter the line, the more rows it takes to get there, and each letter costs more with
  every row. A line of 8 dashes gets there in 284 rows of Enter and Backspace, which open in 26 ms. The worst found is a
  line of 2 dashes: 2,000 such rows open in 0.25 s by records and in 0.08 s by text, and with every Backspace undone and
  redone as well, 3,000 rows and 750 letters, it is 0.6 s and 0.15 s. The first read and the send add little to either. A
  bound of 2,000 would have let the 2,000 rows be 4,000 and take 1.0 s. The number of rows itself has no bound, by records or
  by text.
- *Counting* 5,000 rows takes about 1 ms. Opening them takes 0.18 s, and 0.09 s by text.
- *What `answered` and `answeredIn` cost:* up to an eighth more in the longest of these, measured again with and without them on a
  less busy Mac: 0.22 and 0.20 s for the 2,000 rows, 0.53 and 0.47 s for the 3,000, and nothing to see in ordinary writing.
- *A page can cross it* between two openings, as it can when a row without a record comes or goes: rows are added, or the
  page's body covers them and they are dropped. What the earlier opening repaired is in rows of its own by then, and stays.
  Changing between the two loses nothing that both alone keep: in every one of 40,083 cases (lines of equal words, up to
  three edits, a browser that moves words in two goes, one before each opening, rows not sent, sent, or sent with the reply
  lost) and on 15,000 random pages with up to four openings, each opened in every order of the two ways. In 196 of the cases
  records alone lose a word that text alone keeps ([Not yet supported](#not-yet-supported)), and so does an opening by records
  after one by text. What can happen besides is what comparing text does by itself: the page's word is taken for the equal one
  the person typed. When the browser types in one word twice, once before and once after the crossing, and nothing was sent in
  between, the two can end in different ones of the two equal words. A word that shows twice where both ways alone show it once
  is seldom: 580 of 80,166 mixed openings of those cases.

What it cures is text that an equal one was taken for: typing by someone else goes with the word it was typed into, not with
an equal one the person typed or moved in the same row; typing that a join moved is found where the person typed equal text
elsewhere; text deleted and brought back is not taken for a move; a row that joins, undoes and joins again is followed
whole. In every order of undo and redo up to five steps after six kinds of edits, wherever the page's body and a browser
stand, records leave no more missing or shown twice than text. Not all of it is right:

| The edit itself, when the page is opened again | Openings in the test | Wrong by records | Wrong by text |
| --- | --- | --- | --- |
| On the server and in the page's body | 8,460 | 344 | 520 |
| Still waiting, or not in the page's body yet | 16,860 | 896 | 1,499 |

In these the iPad undid something, the browser read that, and the iPad redid and undid it once more before it read again.
If it was a deletion, what the browser typed in the line that came back is lost (132 and 290 openings, by text too), and
a line the browser joined to another shows twice; so does one an Enter had made. A deletion that still waits can end this
way also when the browser had read neither it nor its undo: what came back is not the text the browser has. Pinned in
`moves.records.test.ts` of the model, `record-moves.test.ts`, `record-undo.test.ts` and `send.strict.typing.test.ts`.

What it makes worse, seldom, is text that a wrong match had kept: [What remains](#what-remains), "Moves told by records",
has the cases and the numbers. And in one case a right match: the iPad cuts a line and pastes it elsewhere, and a send
that fails has merged the two rows into one. Pasted text counts as typed, so what someone else typed in the line
meanwhile goes with the line, as it does with rows of their own and in a page that stays open. Comparing the text of the
merged row took it for a move, and that typing followed. It is a known fault, not yet cured ([Not yet
supported](#not-yet-supported)). Pinned in `cut-and-paste.app.test.ts`.

**Which rows have one.** An attempt (one edit, a paste, a run of keys the controller makes one insertion of, an undo
step) gives one record: the editing context says what each of its transactions wrote (`onWritten`), once they are kept,
and the controller where the attempt ends. A row of several attempts joins their records (`rowsOf`).

| Row | Its record |
| --- | --- |
| What the person did | `edit` |
| The tracker's repair: by the session (with a read, in the read's write), by the sender's read before a send, or by the write that stores a newer body, under unsent rows ([A body stored under unsent rows](#a-body-stored-under-unsent-rows)) or an open page ([A body stored under an open page](#a-body-stored-under-an-open-page)) | `repair`: what it copied and why it deleted |
| What the server lost, sent again | `server`: complete, and it says nothing of its units: the kind says that nothing in it was typed here |
| A naming row: a strict round's, or the one for typing whose place is gone (`recoverPlaceless`) | `naming`: `gone` pairs each copy it names with the unit that copy stands for, when that is gone from the server's state. Complete when that or the recovery text is the reason for every unit it names; a paragraph or a text node is no unit, and goes with what it held |
| A draft's row, a row of server state (set-aside rows too), a row from before migration 608 | none |
| Two or more rows merged into one | their records joined, in their order. A row without one makes the result incomplete |

The record is in the row that holds the bytes, written by the same statement. So it stays with them under a new ID,
behind a repair that is put first, in a new order and once the server has the row, and goes when the row goes. Bytes
sent again after a lost reply are the same bytes with the same record. A record over 64 KiB is not stored; the row is.

**A naming round** changes records after the fact. The plan finds typing by comparing text, moves it into the recovery
text and takes it out of the row's typed text; `recordsAfterNaming` moves the units that show it from `typed` to `moved`
in the same write. Where the plan and the records do not agree (it took someone else's equal letter), the row's record
and the naming row's are not complete, so no later step decides by them. Typing whose place is gone changes the records
the same way.

**What it costs.** Medians in Node, not measured in Hermes. A key takes about 0.05 ms more (0.4 ms without a record), an
Enter or a join in 5,000 characters 0.4 ms more (1.3 to 1.5), a paste of 24,000 characters 2.1 ms more (0.5), and 200
lines pasted before 5,000 characters 14 ms more (82). A record takes 8 to 25 bytes for one edit and about 10 for each
line of such a paste. `PASTE_TIME_LIMIT` does not count this. Nor did it ever count the text after the caret, which every
pasted line moves once: its constants, measured on the simulator, are about ten times what a paste takes in Node, so
those 200 lines take longer than its 500 ms already without a record. When four such pastes become recovery text in one
naming round, their records take 86 ms; the plan alone takes about 4 s for 40,000 characters, with records or without.

Replaying rows by their records when a page opens takes up to a few times as long as comparing their text, in Node: 3 ms
for 500 keys either way, 17 ms and not 7 for a join of 24,000 characters, 48 and not 14 for 100 Enters each joined back
in 400 characters, and 0.6 s and not 0.2 for a join of 5,000 characters undone and redone 60 times. A page past the bound
costs what comparing text costs, and the count. The worst cases left are under [What remains](#what-remains), "Reading
records has no work budget".

**Notes for the steps that follow.**

- **An edit says what it means. Order is kept unless the edit declares a move, which today is one Backspace, and a test
  holds that no other edit reorders** (`written.order.test.ts` in the document model).
- "Complete" says that every claim is right, not that every typed letter has a unit. A letter typed over an equal one
  that stays has none (`NO_UNIT`): step C must count it neither as lost nor as found.
- `copies` is a list to read in order, never a map from unit to source. In merged rows a `back` unit counts as typed from
  the first copy that names it until a later one does.
- Once something was written that nothing tells, every later undo or redo that brings text back is incomplete until the
  page is opened again. With "all or none per page" that page then keeps today's rules for that long.
- A naming row and typing of one build still merge as before: the sender keeps the naming row out of a merge only while it
  remembers the round, so a relaunch before the round's rows are sent can merge them. Nothing is lost by it today, and the
  merged record is incomplete. Step D has to keep them apart.
- An attempt the model refused types nothing, also when it left a change behind. The record of that change is incomplete.
- Unsent work saved from a damaged replica (`storage/recovery.ts`) comes with neither `written` nor `ended`: the columns it
  takes are listed there. Without `written` such a page goes by text, as before there were records. Step F has to add
  `ended` to that list, or recovery text loses its mark with the replica, and a replica from before migration 608 has no
  such column.

**Tests.** `record-check.ts` watches every replica that `session-fixture.ts` opens, and the sender's walk. At the end of
each write, so in every state a kill can leave, each editor row must have a record that can be read, adds up to the row's
typed text, shows it, names only units its bytes insert or that were once on this iPad, tells every unit its bytes insert
that shows, and equals the joined records of what was queued in it, less what a naming round moved. A record that is not
complete needs one of the reasons above. `NIBLOFT_RECORDS=show` prints how many rows there were and which were not
complete, and `NIBLOFT_RECORDS=0` leaves the check out, to run the same tests on sources that write no records. It reads
the page's rows and body in each write, so `session.measure.test.ts` leaves it out too (`records: false`).
`record-kills.test.ts` kills the app at every write of one session that makes each kind of row, `record-rows.test.ts`
follows a record through each way a row is written again, and `record-upgrade.test.ts` upgrades a replica of build 11
and one of the build before the migration. `record-moves.test.ts` holds when a page is opened by its records and when by
comparing text (a record missing, unreadable or incomplete, in that row or another, waiting or sent), for the session and
for the sender with the page closed. `record-bound.test.ts` holds the bound: what is counted, a page on each side of it, that
its rows alone decide and for all of them, and what opening takes, with limits a busy machine keeps.
`record-crossing.test.ts` takes a page over it and back through the app, with a browser typing meanwhile, and
`moves.records.crossing.test.ts` of the model goes through a part of the cases above, or all with `MOVES_CROSSING=all`.

## Known differences from the web

- Deleting a selection removes exactly the selected characters. The web writes the change through a text diff, which
  can keep an equal character from the selection and delete its neighbour instead. The text left is the same; only what
  someone else does to one of those characters at the same time can end differently (the rule and its limits:
  [Which of two equal characters a deletion takes](../../../../../packages/document-model/README.md#which-of-two-equal-characters-a-deletion-takes)).
- An item put in the middle of a line moves the text after it, as Enter and a line break do. What someone else types in that
  text at the same moment stays, and shows right before the item, as when two browsers do this. With nothing before the word
  the iPad moves nothing, and the typing stays where it was, where the web loses it.
- Forward delete at the end of a block joins only with a following text block in the same parent.
- Lines of plain text pasted into a list item become separate items. Of what a Nibloft editor copied
  ([Paste](#what-a-nibloft-editor-copied)), lines from inside a quote, a callout or a list go on in the one of the same
  kind they are pasted into; at the start of a line there, the web puts a whole new one in it.
- **Backspace beside a quote (not yet decided: the owner decides which of the two is wanted).** At the start of a later
  line of a quote, the iPad joins the line to the one above, and the web takes it out of the quote, as a paragraph after
  it. At the start of the paragraph after a quote, the iPad takes the paragraph into the quote as a line of its own, and
  the web joins its text to the quote's last line. No text is lost either way. TipTap's quote handles the key itself;
  the model does what ProseMirror's own join does, which is what the comparison tests in `apps/web` call, so they see no
  difference. Pinned in `parity.mixed.mjs`, "known difference ... Backspace beside a quote". Beside a callout the two do
  the same, which is what the iPad does beside a quote.
- **Divider in the block type menu.** In a list, a quote or a callout, the iPad puts it below the whole of it, also when
  the caret's line is empty; the web puts it where the caret is, inside. Pinned in `parity.mixed.mjs`, "known difference
  ... Divider". In the middle of a line with text the web cuts the line in two around it; the iPad leaves the line whole.
- **The kind a list already is**, chosen again, takes the item out of its list on the web. On the iPad it changes nothing;
  Text takes a top-level item out.
- **A list between two lists of the kind it is made** joins only the one above it on the iPad, and both on the web, as a
  paragraph made a list item does ("A paragraph between two bulleted lists made a bullet", under Known faults).
- **Code.** Code of several lines made a line of text, by Backspace, another type or a deletion over several blocks: the
  web leaves its newline characters in the line, which it draws as line breaks; the iPad writes the web's own line breaks.
  The two look the same. Pinned in `parity.mixed.mjs`, "known difference ... Code". A line that holds a mention or another
  inline item is refused where the web makes it code without the item. The first line of a list item is refused too: the
  web takes the item out of its list. Code block chosen on code changes nothing, where the web makes text of it. Enter
  over a selection from code into a later block puts a line break in its place, where the web leaves the code. Code
  below a quote goes into the quote whole with Backspace, as any line does on the iPad. A long line wraps in the editor
  also where the page has wrapping off, and the read view and the web scroll it sideways.
- **Toggles.** Enter on the empty last line of a toggle leaves it on the iPad. The web has the same rule, but it takes a line
  for an empty one only until it has written on it who made it, a moment after the Enter: from then on Enter stays in the
  toggle, and a person leaves it with the arrow keys or the mouse (a fault of the web, issue 164). Pinned in `parity.mixed.mjs`, "known difference ...
  Toggles". Code of several lines made a toggle becomes one title with spaces for its line breaks, where the web leaves the
  newlines in. Toggle in the Block type menu makes the line the title of the new toggle, as the web's block menu does, and
  takes a toggle away from its title. A selection over a closed toggle is refused, where the web deletes what it holds.
- **Typing in a list item the browser moves** is shown once, in another place. When a browser swaps two list items,
  y-tiptap writes each item's new text into the item that was there. What the iPad typed meanwhile stays with the item
  it was typed in, which now holds the other line: the word stands at the start of that line, in both orders of arrival.
  Outside lists it stays with its line or falls under What remains, above ("A block the browser swaps with the one
  beside it"). Pinned in `together.moves.mixed.mjs`, "known difference ... the browser swaps two list items".
- **Both sides move the same list item** past the same neighbour, and the browser's move arrives first: the item is back
  where it was. The browser has written the other line's text into the iPad's item, which then moves past its neighbour
  as the person asked. Nothing is lost and nothing shows twice. Outside lists the line has moved once. Pinned in
  `together.moves.mixed.mjs`, "both sides move the same line past the same neighbour, and every word stays once ...".
- **A selection over several blocks** moves as a whole with Move up and Move down. The web's keys move its block selection
  as a whole, and with a text selection over several blocks the first of them alone.
- **A line that moves down past a card** leaves the card as it is. The web also marks the lines inside the card as edited,
  with the person's name and the time. The model never writes into a card.
- **Missing default attributes** clear the iPad's undo. Content stored through the server's API as JSON, by a template
  or by the Notion import can lack an attribute the web's schema gives a default, such as a numbered list's `start`. The
  browser writes it when it draws that block again: someone typing in one item changes the list itself. On the iPad that
  is another device's change to the list, and an undo of the iPad's Enter in another item is then refused
  (`undo-unavailable`), where it works in a list the browser wrote. Nothing else changes. Pinned in `online.mixed.mjs`,
  "known difference ... Missing default attributes".
- What the server lost and the session sends again (see Server loss under [As built](#the-session-as-built)) is sent
  as the iPad person's update, so page history credits a browser person's lost typing to the iPad person. Two iPads
  that both saw it both send it; the text appears once, because both carry the same items.
- The browser's Enter before the iPad's typing that is committed and not sent, in either order: the iPad reads the
  Enter first, or its send reaches the server first (decided: shared behaviour, not a fault). The typing was written
  after a character the Enter moved, and Yjs puts it after that character's deleted original, at the end of the half
  that stayed: "Gamma" and " first second" with the typing after "Gamma". Two browsers end the same way; nothing is
  lost and nothing shows twice. A follow of the moved half was built and taken out in review: a browser that had not
  seen the follow and removed the new paragraph, or joined it away, hid the typing the follow had moved there, which
  the place Yjs gives keeps. The review's walk of the browser's Enter, join and removal against unsent typing lost
  typing in 74 of 200 seeds with it and in 15 without it, as on `main`; 12 of the 15 are held typing the browser
  deleted, which `unsent.random.test.ts` counts as deleted knowingly. The acceptance harness's `faults` keeps both
  orders pinned with this reason.

## Not yet supported

The editor was switched on with the faults of this list open. The bar for that was the acceptance list which the
[mixed-client tests](../../../test/document/mixed/COVERAGE.md) hold; rare compounded cases are written down here as known
faults and were not cured first. **Known fault, not yet cured** marks what this list had asked to cure before the switch.

Most of them need rare things at once, such as a server that loses state or a full disk, together with someone else's
edit of the same lines. These a person can meet in ordinary use:

- formatting, a link or a checked to-do made on the iPad goes when a browser that has not seen it moves its line;
- what someone else types in a line goes when the person moves that line up or down and the typing reaches the server
  after the move. While both are online that takes typing within the same moment; from a browser that was offline, all it
  typed there goes. The same happens to typing on the iPad in a line someone moves in a browser. Joins and block types
  have done this all along; moving lines makes it easier to meet;
- a line that two people move at the same moment can show twice, or leave an empty line beside it. A list item both move
  can end where it was, or show twice while the item it passed is gone from the page; an older version of the page in its
  history on the web still has that item;
- a comment loses its passage when its line is moved, also with nobody else there;
- what someone else types in a line goes when the person cuts that line and pastes it elsewhere at the same time;
- a mention or a hard break goes, or changes place, when the person and a browser join the same line;
- on a server without [strict updates](#strict-updates), which is every release up to 0.2.0, typing goes with a paragraph
  someone deletes or joins to another in a browser at the same moment, and sends are slower while typing;
- a page with a very long history of unsent edits can open slowly: how slowly was not measured on an iPad.

- **Undo can put text or a line back in the wrong order: known fault, not yet cured.** No text is lost, and nothing stands
  twice. It takes a word that was deleted and brought back with undo, then lines pasted or joined inside it, and a further
  edit of the line that is undone: "aJK" comes back as "aKJ". Yjs looks for the place of "K" by the "b" that stood before
  it. The copy of that "b" is gone for good, and Yjs goes on from the old "b" instead of from its copy. 20 of the 127,000
  undos and redos of 5,000 random walks; a cure means other restore code than Yjs's own. Pinned in `undo.order.test.ts`,
  "FAULT: lines pasted into a word that an undo had brought back ...".
- **A read stored after a sign-in can lose a paragraph `main` keeps, or show text twice: known fault, not yet
  cured** (accepted in review as a known exception; worse than `main`). Signed in again as a read is
  written, in the same restore generation, the read is stored with its repair ([Storing a read](#storing-a-read), step
  5), where `main` drops it and repairs nothing. Two cases end worse than `main` in the same order. A join the browser
  made too, the server then restored to before the browser's change: "Beta line" is on no device, in both modes
  (`catalog.reads.test.ts`, "FAULT: a join the browser made too ...; the server restored to before the browser's change
  right after the sign-in"), where `main` keeps it. And the catalog walk's seed 301 with strict updates
  (`catalog.random.test.ts`): a browser's two words show twice after a rescue, where `main` shows them once. Each needs
  a sign-in during the read's write, a read that releases a repair, and a restore or a further change to the same text
  before the repair is sent. Without the sign-in, `main` loses the same paragraph and shows the same words twice, as
  this change does; storing the read with its repair does not cause it, it lets the fault without a sign-in happen with
  one. The first case is the fault of "Repair rows across a restore lose text" below, which step D of [Records of
  edits](#records-of-edits) cures (a row placed in another restore generation stops deleting a copy whose source is
  alive there); seed 301 is one of the
  catalog walk's faults without a sign-in (it loses a word and shows two twice there, on `main` too), not classified
  further, and so is seed 351, which loses a browser's word in both modes as both versions do without the sign-in.
  Seed 354 of the same walk is of this kind, and shows a list item's text twice in both modes: a read is stored with the
  rescue it called for, the page is built again, and the browser then joins the text on once more. The settle takes the
  iPad's first copy, not the rescued one. Closed and opened, or killed, at that point, both versions do the same without
  a sign-in; the sign-in builds the page again too, and `main` with it has stored no rescue. Seed 371 is of this kind
  too: two of the browser's words show twice after a sign-in, a repair and a further change to the same text
  ([Storing a read](#storing-a-read), the catalog walk), and so are seeds 413 and 419. That was found before a line could
  be put back and before rows waited for a repair. With both, and a build that takes no copy away, 371 and 419 still show
  the text twice in both modes; 301, 354 and 413 end right, and 351 keeps the browser's words, two of which `main` loses.
- **Repair rows across a restore lose text: known fault, not yet cured.** A naming row and a
  settle row are worked out against the server's state of one restore generation. When a restore to a new generation
  brings back the source of a copy one of them names, the iPad's move deletes the source again and the row deletes the
  copy, so the text is nowhere: the iPad joins "Beta" into "Alpha" while the browser deletes both, the backup the
  server is restored from still has them, and the page ends as "Alpha". Settle rows had this before strict updates;
  naming rows add to it. The cure is a marker that drops such rows when they are placed in a new generation, and the
  rule for dropping them; it may need a replica migration. Pinned in `send.strict.test.ts`, "FAULT: a copy the
  naming row named ..." and "FAULT: a copy the tracker's settle row deleted ...". The same settle row loses text when
  a restore to before a join the browser made too comes while the settle is unsent: the restore takes the browser's
  copy away, and the settle, sent with the iPad's join, deletes the iPad's copy (`catalog.reads.test.ts`, "FAULT: a
  join the browser made too ...", with the rows unsent and no sign-in, as on `main`). Since this change it happens
  after a sign-in as the read is written too (the item above).
- **Typing that followed a join is lost when the browser then deletes the block it followed into, without strict updates:
  known fault, not yet cured.** Closed-page walk seed 143, reduced in `bodies.followed.test.ts`: where
  the iPad hears of the deletion in a read, whether it heard of the join in a body or in a read, the typing is on no
  device and not in the recovery text ([A body stored under unsent rows](#a-body-stored-under-unsent-rows), the walk's
  classes). In the other orders, and in every order with strict updates, the rows' [records](#records-of-edits) keep it.
- **A hard break in a paragraph someone else joins away or deletes is lost** (decided). Under [strict
  updates](#strict-updates) the naming row names a hard break, and other structure with no text in it, that the iPad
  added in a node another device joined away or deleted, together with the copy the break made: the text stays once,
  the line break goes. The cure is the tracker carrying such a break into the other device's copy, as it carries text.
  Pinned in `strict.test.ts` and `strict.mixed.mjs`, "decided: a hard break ...".
- **Typing in a paragraph another device joined away, when the newer body comes after a trash purge, a restore
  generation or signing in again** (accepted in review). The body before is gone with the purge, or the rows wait for
  the sender to reconcile them when the body is stored, so nothing can follow the join: a person finds the typing in the
  recovery list, once, and the page shows the joined paragraph without it. Pinned in `session.moves.test.ts`, "... the
  typing is in the recovery text exactly once".
- **A line joined on the iPad is lost when the page goes to the trash and comes back, and a browser changed that line
  meanwhile.** The body the unsent join was made on goes with the purge too, but what the join moved is not typing, so
  it does not become recovery text. With the iPad's Beta joined into Mid, on a server without strict updates: a browser
  that joins Mid into Alpha loses Beta; words a browser typed in Beta are lost, and a line it joined into Beta goes with
  them. A strict server refuses the join, and all of it is kept.
  Right when the iPad had stored the newer body before the page went. `main` does the same. Pinned in
  `body-disk.access.test.ts`, "FAULT: a join ..." and "FAULT: typing and a join ...".
- **Settles due when server state is stored first, or on `regained`** (accepted in review). A row the sender stores
  ahead of the unsent rows (`serverStateFirst`: signing in again, a restore generation) and the `regained` row are
  stored without a repair, and a build replays them before the iPad's own moves, so no build settles against them:
  the iPad's copy of text another device deleted stays, and a person sees that text again, once, on every device, as on
  `main`.
- **A line joined here and by another device shows twice, when the newer body with that join is stored after signing in
  again and before the sender placed the page's rows in the new session.** Nothing repairs rows of an earlier session
  against a body (`followBody`, `storeBody`), page open or closed, with a working disk too, and `main` does the same.
  The body's write leaves itself out when the sign-in falls between its failed first try and its second, and the queue
  then stores the body that way: 4 of the 2,868 runs of `read-write-second.test.ts`, recorded there. Of 90 cases of a
  sign-in around a body, 20 show the line twice; typing is kept in all. A line joined into one the browser joined away
  was lost in 10 of them before the iPad put such a line back ("A line put back", under [As built](#as-built)). Pinned in
  `body-disk.signin.test.ts`, "FAULT: ...: twice beta1". The cure is a rule of its own: with the restore generation
  unchanged, make the repair in the session of the rows, before they are placed.
- **A read-only build** (the page in the trash, a failed write of typing, a sender's block) that holds an own move of
  text the server holds, not yet settled, neither applies nor stores reads (`holdsReads`): a person sees the page as it
  was until it is editable again, when it reads and settles. One without such a move applies and stores reads without
  repairing them, as on `main` (walk seed 346, [What remains](#what-remains)).
- Pasting formatting; moving a block by dragging it; carets of others in the text, and their typing letter by letter. Their
  names and their changes within seconds are there ([Live rooms](../live/README.md)).
- **What someone else types in a paragraph that a deletion across blocks removes at the same moment goes with it: known
  fault, not yet cured** (decided: the deletion may win, as between two browsers). A person selects from the middle of
  one paragraph to the middle of a later one and deletes that or types over it; someone else is typing in a paragraph in
  between and neither has seen the other's edit. Those words are on no device afterwards, in both orders, and nothing
  says so. Typing before the range, where it begins and after it stays, with one exception: when the range runs from one
  list, quote or callout into the next one, the lines after it there join the first, as on the web, and are written
  again in it. Someone's typing in one of those lines is lost as well when it arrives after the deletion, though the
  line itself was not selected; before it, it is kept. Typing in what is left of the last paragraph follows it, as after
  a join: not when it arrives after the deletion. What is left of the last paragraph goes as well when someone deletes
  the first one at that moment, as it does today after deleting its start and joining it. Pinned in the model's
  `ranges.concurrent.test.ts`, "FAULT: what someone types in a block between the two ends ...", "FAULT: typing in the
  last block ..." and "FAULT: what is left of the last block ...", and with a real server and browser in
  `together.ranges.mixed.mjs`, "FAULT: the iPad deletes, types over or pastes over four blocks ..." and "FAULT: the iPad
  deletes from one list, quote or callout into the next ...". A change that arrives on the iPad before the edit is
  applied refuses the edit instead ([A range over several blocks](#a-range-over-several-blocks)). One case ends
  differently: when the pasted text shares four letters or more with the text it replaces and the typing arrives first,
  that typing stays, but can stand in the middle of a pasted word. The iPad compares the text of an edit made while the
  page is open to tell what it moved (step B of [Records of edits](#records-of-edits)), and takes the pasted letters for
  the old ones. Three lines pasted into code meet it as one line between paragraphs does, as both are one edit. Pinned
  in the same file, "FAULT: the iPad pastes words that end like the text they replace ...".
- Giving a toggle another heading level or colour; choosing a callout's emoji or colour, or the language of code; colouring code by its language; inserting link cards and formulas.
- Unchecking a repeating to-do on the day it is due again. A browser with the page open does that and moves its date, for
  one checked on the iPad too; until then the iPad shows it checked. Held in `repeating.mixed.mjs`.
- **The "@" list and keys know the rows of databases on this iPad only**: the web asks the server's search. A person whose name
  does not match is not found by their email address, as the iPad is not told the addresses.
- **Several keys pasted at once** are not all turned into links: each is offered when the caret is at it.
- **A link to an item that only the server knows** keeps its title on an open page after the person may no longer read the
  item, until something else changes on this iPad or the page is opened again. When the account's access is read anew, it goes at once.
- **A link chip keeps the link's text as its name.** The web fetches the title of the address; the route for that is not open
  to devices.
- Tables, columns, tabs, synced blocks, embedded databases, media, maths and diagrams, passage comments and linked PDF
  quotes. They stay visible as cards and intact.
- **A line taken out of the middle of a callout leaves two**, the one below or above, whichever holds less, written anew
  with the emoji and colour the iPad knew. A browser that changes them at the same moment changes the other one alone.
  Held in `together.callouts.mixed.mjs`, "the iPad takes a line out of the middle of a callout ...". A line cannot be
  taken out from between two blocks the model does not know: one of them would have to be copied.
- **The iPad's formatting is lost when a browser moves its line: known fault, not yet cured.** The
  person makes a word bold, links it or checks a to-do on the iPad. A browser that has not seen it joins that line to
  the one above, gives it another type, indents it, or presses Enter in front of the word. The text is there once, and
  the bold, the link or the check is gone on every side: a to-do that was ticked shows as open. Nothing says so, and
  there is no recovery text, which holds typing alone. It happens in both orders: with the iPad's edit still unsent,
  although the iPad reads the browser's change before it sends, and with the iPad's edit on the server while the browser
  was offline. The move tracker carries the iPad's unsent typing into the other device's copy; a mark or an attribute
  stays on the characters or the block the browser deleted. This is the other direction of "Formatting" under [What
  remains](#what-remains), where the browser's mark is lost. For the unsent half the tracker would have to set the
  iPad's unsent marks and attributes again on the other device's copy, since it knows which character stands for which;
  the other half is "The window" there. With a mark over several lines, only the line the browser moved is without it.
  Pinned in `together.inline.mixed.mjs`, "FAULT: the iPad makes a word bold, links one and checks a to-do ...", and in
  `together.ranges.mixed.mjs`, "FAULT: the iPad makes four lines bold, or links them, ...", in both orders.
- **A comment loses its passage when its line is moved: known fault, not yet cured, as far as the
  iPad does it.** A comment is anchored to the characters of its passage. When the line is joined to the one above, gets
  another block type, is moved up or down, indented or outdented, or loses an inline atom in front of the passage, its
  text is copied and those characters are deleted. (Of two lines that change places, the browser always copies the one
  that ends below, and the iPad the one the person moves.) The comment stays in the list with the words it quotes, and nothing on the page is
  highlighted. Nobody else has to be editing. **Today's web does the same alone, in all of these cases,** so it is a
  fault of the web to report as well; switching the iPad's editor on adds a second way to it. Only Enter is better on
  the iPad (Comments on the moved half, under [What remains](#what-remains)). A to-do's check, another heading level and
  joining the next line to the commented one keep the passage on both. What keeping it on the iPad would take, none of
  it built:
  - **to show it again:** the model's `resolveAnchor` finds a passage by the comment's quoted words when they are on the
    page exactly once, and the iPad has each comment's anchor and quote. No screen uses it yet, and the web's highlights
    do not do it, so the web would need the same. It fails when the passage was edited or its words are there twice.
  - **to keep the anchor:** the model knows which new character stands for which old one, so the iPad could give each
    comment on a line it moves a new anchor. The server has no way to change a comment's anchor. It would need one,
    taken together with the update that moves the text, and open to people who may edit the page and did not write the
    comment.

  Pinned in `together.comments.mixed.mjs`, "FAULT: a comment keeps its passage when its line is ...": on the iPad alone, in
  the browser alone, and on either side while the other types in the passage, in both orders.
- The lock of a row the catalog does not list as a page: its projection carries none, so the editor opens and learns of
  it from the server's first refusal.
- A row with a draft or unsent editor rows that leaves its database is held (the state table in [As built](#as-built)).
  What a person with such a row meets now:
  - the row is unreadable and its draft unsent from the write that holds it until a fact ends the hold: the row listed
    again, another page type, Discard, signing out, or this iPad deleting the row or its database, or a page above it
    or its space while the catalog lists the database there;
  - a row deleted for good on the web or by another device stays held until Discard or signing out: its typing is
    listed once in the recovery list and shown by the reader with Retry, Copy and Discard all along. A server answer
    that tells a page in the trash from one deleted for good (in one reply, for a page the account may no longer
    read) would let the iPad end such holds; no route the app calls gives one today;
  - while held, the reader shows the draft only as its typed text; its plain-text buffer, other people's lines
    included, its unsent rows and a draft's acknowledged rows stay on the iPad as they are, shown nowhere. A bound on
    how long they stay would need that server answer, or a time limit tied to how long the server keeps pages in the
    trash; neither is in this change;
  - a row the catalog lists itself, shared directly, whose database the replica cannot name (no frame of it kept, no
    draft) is held under its own id when the catalog drops it: it is released only once it can be read again (a catalog
    that lists it, or a projection that lists it as a Document, at the next catalog write), and only the facts that
    name the row end it. Deleting its database or a page above it here ends nothing;
  - a hold an earlier build gave a row the catalog listed itself, when the trash showed it, keeps the catalog page's
    rule when the replica cannot name the row's database (no `document_row_sources`, no draft): its access ends once
    the trash no longer shows it, as before;
  - another row of the same database without unsent work, dropped from the catalog in the same write, clears the
    database's projection (the catalog-page rule): the row with unsent work is then held, not ended, until the
    database's next batch lists it again (the second state table, §);
  - the database recorded for a row is the first the replica saw (`document_row_source_kept` inserts or ignores), and
    a draft keeps the one it was created in. A row moved to another database keeps them until a catalog that drops the
    row names its parent, or a release records the database it is read through (`settleHeldRow`). A row the catalog
    does not list, held under its new database, is then ended when this iPad deletes the database it left
    (`endDeletedRowBodies` reads the draft's `database_id`), as on `main`. Its typing is offered once; nothing is lost.
    While the catalog lists the row itself, a recorded database ends nothing (above);
- A row body that stops being a Document while the row stays in its database keeps its Document rows until its access
  ends otherwise, unless the row is held: a held row listed as another page type ends. Until then its typing is out of
  view, and offered as such. So does a draft of a row the
  catalog lists itself when a catalog lists it as another page type, as on `main`: the draft is neither held nor
  retired and its unsent row stays, while editor rows become recovery text.
- **Why typing was recovered: known fault, not yet cured.** Editor typing that became recovery text
  because access to its page ended is explained, once access is back, as typing whose place in the page is gone
  (`documentReader.draft.dependencies` with the note, or the editor's own), which is not why. A draft records it
  (`document_drafts.access_ended`); a page without a draft has nowhere to: `sync_detached_updates` holds the text alone.
  It needs the reason stored with the recovery text, which is a replica migration: one flag on the page's
  `recovered-text` row, set when `endDocumentAccess` writes it and not when a placement does, read where the reader now
  reads `access_ended`. Pinned in `recovered-reason.test.ts`,
  "FAULT: is explained by the access that ended, for editor typing".
- **What was typed on a body refused on its second try: known fault, not yet cured.** It becomes
  recovery text with the note that its place in the page is gone, also when its line is still there ([A body stored
  under an open page](#a-body-stored-under-an-open-page)). The better cure is that the words go back into the line. They
  cannot only because the page's repair and its typing share one Yjs client: without the repair, the typing that follows
  it has a gap before it. A repair written under a client ID of its own, about ten lines in `storeBody`, put them back
  in all 324 cases when tried, and the page never stopped taking edits; three tests that expect the pause would change.
  A true note instead needs the reason stored with the recovery text, the migration of the item above. Pinned in
  `body-queue.test.ts`, "FAULT: typing on a body that was refused on its second try goes back into its line ...".
- **What was typed on a body that does not fit on the disk: known fault, not yet cured.** The
  words typed between the two tries are lost, and with strict updates typing stored earlier in a deleted paragraph too
  ([A body stored under an open page](#a-body-stored-under-an-open-page)). With the repair under a client ID of its own,
  as above, the typing no longer needs the body in most places, and the journal could write it alone when the body fails
  for good, as it does for other pages; the page need not become `failed` then. Not built. Pinned in
  `body-disk.typing.test.ts`, "FAULT: is kept" and "FAULT: takes no typing with it that was stored before ...".
- **What was typed right after a body was stored with an error for an answer: known fault, not yet
  cured.** The page takes the write for failed and tries it once more. The second try writes the repair's row
  again, which is there already (`document_edits.operation_id` is unique), so it fails, and the typing behind it is lost
  as in the item above: in 288 of 324 cases, all but the 36 in which the iPad's own words become recovery text. The body
  itself is stored. The cure is a second try that recognises its own rows. Not built. Pinned in
  `body-disk.typing.test.ts`, "typing on the page right after its newer body was stored with an error for an answer".
- **Recovery text that cannot be stored behind a read before a send: known fault, not yet cured.**
  On a server without strict updates, with a newer body waiting and the page open, the sender's read is stored in one
  write and the recovery text it calls for in the next (`moveRepair`). When only the second fails, the read counts as
  fresh for ten seconds (`movesRead`), and the next send lets the typing go into the paragraph a browser deleted: lost,
  in 4 of 54 cases with three failed writes, as before the sender read there at all. The cure, tried in those 54: count
  the read as fresh only once the recovery text is stored. Pinned in `body-disk.typing.test.ts`, "FAULT: the typing is
  there once".
- **A draft on a sent repair row: known fault, not yet cured.** A draft out of view is read on its
  acknowledged rows when they are the person's own (As built). A row that gives back text the server lost keeps no mark
  once it is acknowledged, and one that holds a single other person's insertions looks like the person's. A row whose
  draft is still unsent on top of it, then held, would show that person's text. Only an editing session writes such
  rows, so no build up to 11 has one. It needs the mark kept until the draft retires, in the sender's
  acknowledgement. Pinned in `hidden-draft.test.ts`, "FAULT: shows only the typing of a draft on a sent row ...".
- **How the sidebar shows a page out of view whose only unsent rows give back text the server lost: known fault, not yet
  cured** (Text the server lost, out of view, under [As built](#as-built)). Two things to do:
  - its button is the drafts', "Recover document draft", though there is no draft, nothing to recover, and only Discard
    to choose: it needs a label of its own;
  - the button does not name the page.

  The sidebar's status also counts each such page as "1 change couldn't be saved" until Discard or the page's return,
  though the change is not the person's and nothing failed.
- **The reader takes an emptied page for one whose text the server lost: known fault, not yet
  cured.** On a page created on this iPad whose draft has not retired, the person deletes the only words, and someone else
  makes the same deletion. The server lost nothing. But Discard would take the stored copy (`server`), and there is no
  text, and the reader takes the two together for a page with only text the server lost (`onlyServerText` in
  `LocalDocument.tsx`). While nothing is refused, it then shows no text field and no message; once the server refused the
  deletion, it says that this iPad still has text the server lost, which is not true, and offers only Discard. `server`
  has two meanings there, and the cure is a mark of its own for the second. The iPad's answer to the reader is pinned in
  `discard-final.test.ts`, "FAULT: is not told as a page with only text the server lost"; what the screen shows for it is
  from the code.
- What the reader says of such a page, and does not say:
  - it is listed for text alone, so an image or a divider that only this iPad still has is told of nowhere; signing out
    asks about it, and it is given back when the page returns;
  - the person may have deleted the lost text themselves before the page left. It is listed all the same, and when it
    returns the row is sent and no text appears;
  - an unsent row the iPad cannot decode counts as text (`insertsText`) and lists the page. Read in the code only.
- Text the server lost goes at once, unsent and without a question, with a page of the catalog's own (not a database row)
  that leaves the catalog and is not in the part of the trash this account sees: that shows the first 50 pages, and only
  to people with full access. Nothing tells such a page from one deleted for good (`trashHold` in `catalog.ts`). The
  person's own typing becomes recovery text then. `main` does the same.
- What an end of access keeps of a draft is the typing its saves recorded, also when the draft holds nobody else's text
  and showed as it was left until then: a note that read "Call Anton tomorrow" while its row was held can become "Call
  Anna at 5" when this iPad deletes the row for good. `main` keeps the same text.
- Typing the recovery list does not follow at once:
  - when a late reply acknowledges a held row's last unsent row, the triggers of migration 606 release the hold, and
    the replica reports no change for what a trigger deletes: the row can stay in the list until the sidebar next
    refreshes, and opening it shows nothing. A held draft does the same;
  - when a database's projection is dropped on its own (the database is no longer followed, or its rows are evicted) and
    no catalog changes, a row of it with unsent editor rows is listed from the sidebar's next refresh. The reader offers
    its typing at once.
- Of the holds of database rows:
  - no test pins down which catalog's watermark a hold records. A catalog write that holds a row passes its own
    (`endRowBodies` in `replaceCatalog` and `applyChanges`); two mutants that leave it out, so that the hold takes the
    stored catalog's, the one before it, pass every test. With that, an editor row's `gone` block could lift one
    catalog early on a readable row, and a second `404` would block it again until Retry. Retry sends it. The
    hold `endUnlistedRowBodies` gives a row the catalog listed itself, open in the editor, when the catalog that drops it does not list its database takes the stored catalog's watermark (`settleDroppedRows` passes
    the write's own);
  - a row created on this iPad (its draft records its database), moved out of the database on the web while its draft
    lasts, then trashed as a page with unsent work, is taken for a row by `settleTrash` (`knownRowDatabase` reads the
    draft): it stays held until a fact ends it (listed again, Discard, the scrub, this iPad deleting it or that
    database) instead of ending once the trash no longer shows it. Nothing is lost; the hold can last longer. A
    catalog page's hold records no page type, so `settleTrash` cannot tell it from a hold an earlier build gave a row.
    A row moved out whose database the replica recorded from a frame keeps the catalog page's rule when a catalog
    lists it as a page after that record (`forgetListedPageSources`). When its database's batch drops its frame after
    the catalog already lists it as a page, the batch records the database again (`document_row_source_kept`), and a
    trash hold before the next catalog write is taken for a row's, as for the draft above.
- Ten known faults of [edits that move text](#edits-that-move-text), not yet cured, none of the cures
  built: the first found in the second review, the second with the rule for copies the server may show nowhere, the
  third in the review of the two characters that no text holds, the fourth with the rule for a line put back, the
  next four in the review of that rule, the last two in that of the sender's read on a page that waits. The three before
  those two are the same on `main`:
  - **Slower sends while typing, against a server without strict updates.** The read before a send counts against the
    same request budget as the sends, so a page edited all the time sends about half as often: an Enter every three
    seconds for three minutes made 29 sends, the longest gap 36 seconds. With [strict updates](#strict-updates) the
    same run makes 60 sends three seconds apart, with no read before them; Enter in the middle of text the server holds
    still reads before each send. A server without strict updates keeps the slower rate; fewer reads there would bring
    the losses back.
  - **A copy the tracker left, whose new paragraph is removed before the send.** The iPad holds the only copy of a text
    (its other copy was collected on the server), and before the iPad sends it the browser removes the paragraph the
    copy is in. The server refuses the send, the naming plan (`planNames` in `strict.ts`) finds an own copy whose source
    the server had deleted and names it, as for a delete that wins, and the text is nowhere, with no recovery text.
    Pinned as a failing test in `settle.test.ts`, "FAULT: its text becomes recovery text, not nothing", with its setup
    as a passing one. The plan reads the rows on a tracker of its own (`openInOrder`), which never repairs, and
    `leftUnseen` lives in the session's tracker alone and does not survive a relaunch, so the plan cannot ask which
    copies were left. It does not need to: it can name such a copy only where the server's state shows its characters,
    by the rule a settle goes by, and move the rest into the recovery text. That text has to come from the document,
    since the iPad copied it and may never have typed it, so no row's typed text holds it.
  - **A line with a mention, joined into the page's first line, is lost when the browser moves it into a line that is
    gone.** The iPad deletes a line, which is sent, and joins "Meet @Anna" below it into "Alpha", the page's first line,
    unsent. The browser, which has read neither, presses Backspace at the start of "Meet @Anna", so its text goes into
    the deleted line. "Meet @Anna" is gone on every device; "Alpha", whose text the iPad wrote into the paragraph the
    browser deleted, is put back: the rule for a line put back cures that half. The browser's copy was collected on
    arrival, and the iPad has no copy of its own to leave, as the paragraph the browser deleted is the one it kept
    ([What remains](#what-remains)). With another paragraph before "Alpha", and one after the line, the iPad keeps the
    first one and copies the second, and nothing is lost. Without the iPad's join the line goes too, as between two
    browsers. Reproduced with the web's binding, for a mention and for a hard break. Pinned in `moves.faults.test.ts`,
    "the browser moves a line with a mention into one that is gone already ...".
  - **A joined line with a hard break or a mention, out of order.** The iPad joins "Beta", a hard break and "2nd" into
    "Alpha", unsent, and the browser makes "Alpha" a heading, quotes it or joins it further up. The joined text follows,
    each part right after "Alpha": "Alpha2ndBeta" and then the break, or no break where the browser joined the line up.
    As on `main`. Nothing is lost but that break, so no line is put back. Pinned in `moves.faults.test.ts`, "the browser
    writes a line anew that the iPad joined one with a hard break into".
  - **A line put back shows twice when the join is then undone**, in the model alone: the iPad's editor refuses that undo
    step ([Guarded steps](#guarded-steps); "Undo and redo of the join", under [What remains](#what-remains)). The iPad joins
    "Beta line" up, unsent; the browser removes the paragraph the line was in; the iPad reads that and puts the line back; the
    join is undone. The line stands there twice on the open page already, so also when the page is opened again, by the rows'
    [records](#records-of-edits) and by text. Pinned in the model's `moves.records.test.ts`, "FAULT: a join undone in the row
    that made it ...".
  - **Typing beside a line put back, lost with strict updates.** The person types into a line, joins it up and types
    beside it, unsent, and the line is put back ("Shown and recovered", under [What remains](#what-remains)). The naming
    plan (`planNames`) then counts the letters typed before the join twice, in the join's deleted copy and in the line
    put back, takes them for written again, and no longer finds the other typing in that paragraph. In seed 104029 of
    the typing walk 9 typed characters are lost that `main` recovers. Following a source to its last copy that shows,
    and leaving the gone one out, is not enough: built and tried in the review, it cured none of the 8 affected seeds
    among 491. Typing and join are in one stored row there, so nothing knows the source of the gone copy. The next step
    needs the pairing inside one row. Pinned in `typing.random.test.ts`.
  - **The same join on the iPad and in a browser, and Enter there again.** The iPad joins "Beta", a hard break and "2nd"
    into "Alpha" and presses Enter at the same place, unsent; the browser, which has read neither, makes the same join.
    The page ends as "Alpha2ndBeta": joined, the parts of the line in the wrong order and the break gone. With another
    such line joined to it first, both lines' parts are mixed and both breaks lost, and in one random scene a letter of
    "Alpha" went too. On a longer page the two lines are joined as in the browser, and a line with only a break is left
    below. Pinned in `moves.faults.test.ts`, "the iPad joins a line with a hard break up and presses Enter there again
    ...".
  - **A line joined up again after a browser wrote it anew shows twice once the page is opened again.** The iPad joins
    "Beta line" into "Alpha" and types before it, unsent. The browser writes both lines anew, "Beta line" as a heading,
    and the iPad reads that, so its own copy settles. The person joins the heading up. The page is right while it stays
    open; opened again before the send, "Beta line" stands there twice, for everyone. Pinned in `moves.faults.test.ts`,
    "the person joins a line up again that the browser wrote anew ...".
  - **Typing brought back by undo is only partly recovered**, with strict updates. The person types " typedone" at the
    end of "stone water", deletes "water typedone", takes that back with undo and types " typedtwo". A browser deletes
    the line before the send. The recovery text is " ty" instead of " typedone typedtwo". Without the deletion and undo
    it is whole. Pinned as a failing test in `send.strict.typing.test.ts`, "FAULT: brought back by undo, it is recovered
    as well".
  - **A page that waits, opened again before its row leaves, shows a line twice** (a rare known fault). The sender's
    read is stored, the copy is left (What shows twice for it, in Set-aside rows under [The session as
    built](#the-session-as-built)), and when the requests after it fail and the page is closed or the app killed, the
    line is there twice when it opens, and is sent so. That is so for a single join, where a move may be torn or a
    change has no place. `main` ends so too in both cases once the page has read the browser's change by itself, which
    it stores as well, and before that where a move may be torn; it also ends so after such a read where the person had
    joined the line further up, which shows once here. The build of the page opened again does not know that the read's
    deletion is another device's. Pinned in `waiting-page.test.ts`, "FAULT: shows once when the page is opened again
    before the row leaves".
  - **A line with a mention, joined by the person and by a browser, loses the mention.** The page holds "alpha",
    "second" and "Meet @Anna at five". The person joins the last line to "second", and before that is sent a browser
    does the same. The server loses nothing. The page ends as "alpha", "secondMeet " and " at five" everywhere: the
    text is there, in two lines, and the mention is gone. A hard break goes the same way. The iPad's join keeps the
    lower paragraph and writes "second" into it, as in the join around a hard break above ([What
    remains](#what-remains)); the browser's keeps the upper one and deletes the lower one. Together both are gone, and
    the repair writes back only text. With the person's join alone the line is whole. `main` does the same, on an
    ordinary page, every time. Pinned in `known-losses.test.ts`, "FAULT: is one line, with the node".
- **A page opened again can show a line twice that it showed once, for everyone: what a repair knew is not stored** (a
  rare known fault). The person deletes the line "gone" and joins "second" to "alpha", unsent. A browser that has read
  neither moves "alpha" and "second" into "gone". The page reads that and shows every line once. Then it is closed, or
  the app is killed, and it is opened again: "second" stands there twice, and is sent so. A page that stays open sends
  it once. The repair is stored with the read ([Storing a read](#storing-a-read)), but no row says that a repair wrote
  it: replayed, what it wrote counts as the person's own edits. Nor does a row say which copies the repair left because
  their text may show nowhere else. In every case seen the browser had changed several lines, or the page had read
  several times. In walks of the tracker alone it is 155 of 6,000, and none loses text only because the page was opened
  again. Records of what a row did ([Records of edits](#records-of-edits)) could hold both. Pinned in
  `opened-again.pages.test.ts`, "FAULT: two lines moved into a line the person had deleted show once".
- **A word typed on a server put back to a backup goes, when a page opened again by its records had joined the line** (a
  rare known fault; comparing text kept the word). The person joins "bravo" to "alpha", and the reply is lost. A browser
  joins the result to "charlie", and the page reads that. The server is put back to a backup in which "bravo" still stands,
  and somebody types " theirs" behind it. The page is closed, or the app is killed, and it is opened again and sent: " theirs"
  is gone everywhere, with no recovery text. A page that stays open keeps it. The records name the iPad's own copy of
  "bravo", which the browser had deleted before the row is replayed, and `finalCopy` looks no further from there; comparing
  text knows no such copy, and finds the browser's. Looking for the browser's copy where the own one is gone cured it when
  tried, and changed no test of the model. It is a new rule and not in here. Pinned in `opened-again.pages.test.ts`, "FAULT:
  the word typed there stays".
- **A line that a browser joined with lines the person had deleted goes, on a page that stays open** (a rare known
  fault). The person deletes "alpha" and "charlie", unsent. A browser that has not read that joins "charlie" to "bravo",
  and "bravo" to "alpha". The person's deletion of "alpha" comes first on the page, so the browser's copy lands in a
  line that is gone, and "bravo", which nobody deleted, is gone everywhere. The person's own typing in such a line goes
  too on a server without strict updates; with them it becomes recovery text. A page opened again applies what the
  server holds first and keeps both; not where its rows are sent while it is closed, without strict updates. Pinned in
  `opened-again.pages.test.ts`, "FAULT: a line that nobody deleted stays" and "FAULT: the person's own typing in another
  line that the browser moved stays".
- **A line that the person and a browser both joined shows twice, for everyone, when the server lost something else and
  the page closes before the next read** (a rare known fault). The person joins "second" to "alpha", unsent, and a
  browser does the same. The server loses something that has nothing to do with it, and a read shows both. Such a read
  takes no copy away ([Storing a read](#storing-a-read)), so "second" stands there twice. A page that stays open puts
  that right at its next read. A page closed before that, or an app killed, does not: opened again, it sends the line
  twice, and no later read takes one away. It is the same when the page was closed before that read. Nothing is lost.
  Pinned in `loss-reads.test.ts`, "FAULT: it shows once".
- **A joined line goes when the server loses the join and the edits then leave one per request** (a rare known fault).
  The person joins "second" to "alpha", the server takes that, and the iPad does not hear back. The server then loses
  the join and a browser's words with it. After a timeout the sender sends one row per request. What the server lost
  goes back first, with the join's deletion of "second" but without the joined text. When the join's own request fails
  after that, the next read finds "second" deleted on the server and takes the iPad's copy away, which is the last one.
  The line is gone for everyone. When that request goes through, the line stays. Pinned in `loss-reads.test.ts`, "FAULT:
  a joined line stays when the edits go one by one and the join's request fails".
- **A joined line goes when one read brings two joins of a browser's** (a rare known fault; no fault of the server is
  needed). The person deletes "Gone" and joins "Beta" to "Alpha", unsent. A browser that has not read that joins "Beta"
  to "Gone", and then "Alpha" to "Title". When the page reads both at once, "Beta" is gone for everyone. When it reads
  one after the other, the line follows, as "TitleAlphaBeta". It was so before the rule for a lost reply too. Pinned in
  `moves.faults.test.ts`, "FAULT: read together, the line is lost".
- Text cut in one save and pasted in a later one into a paragraph gone on the server, while the iPad moved it ([What
  remains](#what-remains)): lost, as on `main`, and nothing the iPad reads tells it. A later improvement, not designed
  further: the server, which decodes every update it takes, notes the text another device wrote into something already
  deleted, and a read returns those notes past the device's state vector. Leaving a copy only where such a note says so
  was measured in the design: with a fresh browser all 4,880 seeds ended as under the rule before, none of the 433
  hidden copies went, and 21 of 4,880 stale seeds newly showed text twice. The notes hold what someone deleted around,
  so they need the access checks and the lifetime of the body, and against a server without them the iPad keeps the rule
  it has now.
- Own typing the naming plan does not find in typed text, in a place another device removed before the iPad's send. The
  batch falls back to a plain send, and the server hides that typing with no recovery text, as before the plan looked
  typing up in the order it was typed ([Finding typing in typed text](#strict-updates)). Typing and corrections alone
  leave nothing behind (`strict.test.ts`, the random rounds); undo, Enter and joins in the same row leave these:
  - typing out of order that the iPad itself moved before it was sent: " one", " two" before it, then Enter in front of
    both, an indent or a Backspace join, and another device deletes the place it went to (the list both items are in,
    for one). The sender merges those edits into one row, and the tracker sees no move inside a row: the copy is one
    insertion, " two one", that nobody typed in that order. Typing in order, moved the same way, is found; so is typing
    out of order moved after it was dispatched, as the move is then in another row. Pinned in `strict.test.ts`, "FAULT:
    moved by the same row before it was sent ...", and in the typing walk (seeds 1161 and 2019). The row's record
    says which of its units show what was typed; the plan reads that from step C of [Records of edits](#records-of-edits)
    on;
  - typing in more than one go, in order or not, in a row that also shows one of its letters written again by an undo or
    a copy the tracker did not infer: nothing tells which of the two was typed. " one" in one paragraph, " two" in
    another, " three" in the first again, beside someone else's "here" deleted and brought back, is lost for its "e".
    Pinned in `send.strict.typing.test.ts`, "FAULT: beside a word of someone else's that an undo wrote again ...";
  - typing in more than one go, out of order or right beside such text, whose letters the batch also deleted from
    someone else's text and wrote again, brought back by an undo or moved by Enter and joined back: they may be someone
    else's. "about " typed before someone else's "noon" is lost that way when " noon" was typed and deleted elsewhere
    and "noon" was joined up, deleted and brought back before anything was sent (`send.strict.typing.test.ts`, "its line
    joined up before a relaunch ...", and the three tests around it);
  - only on a page with a row that has no complete record: typing inside a line that was joined to the one before it in the
    same batch, when the person typed text equal to part of that line elsewhere: " tomorrow" typed into someone else's
    "with Anna at noon", with " at noon" typed in a line that stays (the same file, "its line joined to the one before,
    with typing inside it ...", with records and without). So is typing right beside such text, with nothing between,
    since typed text does not hold the two as one run (seeds 1043 and 2055 of the typing walk, before there were records);
  - the person's own word deleted and brought back, then Enter and more typing out of order: the undo writes the word
    with new clocks, so the word and what was typed after the undo look like one stretch, which typed text does not hold
    in one piece (seed 4013 of the typing walk);
  - any of the batch's typing, when something else in the batch is unaccounted (someone else's rewritten word is enough)
    and a browser removes its place between the plan and the plain resend: the whole batch is sent plain (seeds 3133 and
    20115 of the typing walk, until the rows' records told what moved in them).
- The browser's Backspace join and its deletion of the paragraph or list before the iPad's typing that is committed and
  not sent (the acceptance harness's `faults`): with strict updates they pass; against a server without strict updates,
  or after a fallback, the join sent before the iPad's next read and both deletions still hide the typing on every
  side with no recovery text, as on `main` ([What a fallback can lose](#strict-updates)). The browser's Enter in the
  same place is under [Known differences from the web](#known-differences-from-the-web).
- Merging a paragraph's two text nodes. Two devices that type into an empty paragraph at once leave it with two; the
  web merges them at its next render (y-tiptap's `mergeNextYText`, on the device that made the second), the iPad's
  model never does. Its edits no longer delete a text node (Enter empties one), and typing that lands in a node the
  browser merges away follows the browser's copy (see [Edits that move text](#edits-that-move-text)). So the sequence
  that lost text here before keeps every character: two iPads type `x` and `y` into an empty paragraph at once, then
  one presses Enter between the nodes while the other types `w` at the end. Edits that rewrite a paragraph's inline
  content through the full reconciler (`reconcileInline`) can still delete a text node; the repair treats that like
  any other move.

- **Typing that is recovery text shows on the page too: known fault, not yet cured.** Offline, a
  person types " X" into a page, closes it, opens it again and types " Y" into text a browser added; the browser then
  deletes both places. It takes two openings of the page, not two versions of the app. A strict round moves both to the
  recovery text and journals a naming row that deletes them. If the server then loses the browser's changes and the
  iPad's copy of them is purged (the trash), the naming row cannot be placed, as it names " Y" too, and it goes at the
  third refusal: " X" is on the page again and is offered with Copy and Discard as well. The same happens when a restore
  reconciliation places the rows, or when the iPad signs in again while the naming row waits (seed 640862 of the closed
  walk with strict sends, where `main` keeps the typing off the page), and when a browser had cut the typing and the
  paste arrives, or comes back, after the round: seeds 3101209 and 61353 of the third walk with `NIBLOFT_LOSS_READS=1`
  and strict sends, where the round is one before the page's first read, and `main`, which takes no read there, loses
  other typing. The row may have been sent, so its bytes cannot change under its ID, and cutting it to what can be
  placed would delete copies it names. The cure needs the copies a naming row names stored with their sources, as the
  first item of this list does: the sender can then journal a new naming row, under a new ID, for the typing that is
  recovery text and not for the copies, and delete the old one once a snapshot shows that the server never took it.
  Pinned in `rounds.test.ts`, "FAULT: typing that is recovery text shows on the page too after ...".
- **Typing in a line put back is recovery text too, when a newer body brings the deletion: known fault, not yet
  cured.** The person types into a line and joins it into the one before, unsent, and a browser deletes
  that one. The iPad puts its line back with the typing in it ("A line put back", under [As built](#as-built)), and the
  write that stores the body also offers the typing with the note that its place is gone: `recoverPlaceless` finds it
  collected in the join's copy and does not look for the later copy, as the naming plan does not ("Shown and
  recovered", under [What remains](#what-remains)). Nothing is lost. With the page closed or the app killed `main` did
  the same, in both modes; with the page open it is so since a body is stored with its recovery text ([A body stored
  under an open page](#a-body-stored-under-an-open-page)), and before, the typing was on the page alone. A read that
  brings the deletion adds no recovery text without strict updates. The cure is to leave out typing of which a later own
  copy is still on the page. Pinned in `read-write-placeless.test.ts`, "FAULT: alone: the typing is on the page only,
  not recovery text too".
- **A deletion and the text it goes with can part: known fault, not yet cured** (found by the loss
  walk; `main` does the same). Deleting a word and pressing undo makes two rows, the deletion and a copy of the word.
  When the server and the iPad lose the browser's text the copy was written behind, the deletion can be placed and the
  copy cannot, and a row without typed text goes without recovery text: the word, the server's or the person's own, is
  gone on every device. No request has to fail for it. Merged into one row they share their fate, but three things keep
  them apart: a row of deletions only that is the first unsent row or the first of its opening, which the merge gives to
  no build (Merging under [Journal](#journal)); a request between the two, whether it failed or the server took the
  deletion with it; and a restore from a backup that arrives before the next send, which is what merges them. The first
  one needs an edit in the same paragraph within the last minute: after that the deletion writes the paragraph's edit
  stamp too, so its row is not only deletions, and merges. Text cut and pasted parts the same way: it then shows twice
  on the page, or on the page and in the recovery text. For the first cause the journal can
  store the Yjs client of the build with each row. For the others the sender has to see that the row that goes holds the
  only copy of what an earlier row deleted, which the copies stored with their sources (the first item of this list)
  would show, and keep it as recovery text. Pinned in `rounds.test.ts`, "FAULT: keeps a word deleted and brought back
  with undo ...".
- **Moved text sent as already deleted: known fault, not yet cured.** A browser cuts a
  word, which is saved, and pastes it behind text the server then loses, with the paste. On the iPad the cut applies and
  the paste is set aside; the server has the cut too, so the page takes edits, and what the server lost besides waits in
  a row of lost state. Before that row leaves, the server goes back further, to before the word was written. The row is
  refused, and the sender's repair (`storedBeyond`) sends the word as its stored copy holds it, deleted: it leaves out
  deletions of text the server holds, and the server does not hold this text, so its deletion stays. When the tab that
  wrote the word sends it again, the word stays gone, until the tab that moved it comes back as well. `main` keeps such
  a page read-only from the first loss on, sends nothing, and the word shows once the first tab is back. A person gets
  there with a cut and paste in a browser and two restores or losses, the second reaching back further than the first,
  while the iPad is connected in between; plain or strict, with the page open or closed. It is in this change since rows
  are set aside, not only since the repair leaves deletions out. Sending nothing while anything waits and the lost text
  itself holds deletions was tried: it closes this case and loses words `main` keeps in 10 of 480 seeds of the closed
  walk, since the same repair carries browser text only the iPad still holds. The cure has to tell a deletion whose
  insertion waits from any other, for example from copies stored with their sources (the first item of this list), and
  send neither the word nor its deletion. Pinned in `known-losses.test.ts`, "FAULT: the text shows again when the tab
  that wrote it comes back".
- **Typing in a line that the iPad cuts and pastes is lost: known fault, not yet cured** (`main`
  does the same). The iPad cuts a line and pastes it elsewhere, and before it reads that, someone else typed in the line.
  Pasted text counts as typed and not as the cut line's copy, so the deletion wins and that typing goes with the line, with
  no recovery text. It is so in a page that stays open and in one opened again with a row for each edit. When a failed send
  had merged the rows into one, `main` finds the move by comparing the row's text and keeps the typing; by the rows'
  [records](#records-of-edits) it goes there too. Taking typed text for a move again is no cure: it brings back the equal
  words that records tell apart. The paste itself would have to say what it was cut from. Pinned in
  `cut-and-paste.app.test.ts`, and in `moves.records.test.ts` of the model, "not with a line the iPad cut and pasted ...".
- **Equal words in one line can still end worse by records than by text: known fault, not yet cured.**
  The first eight need a line that holds the same word or letters more than once, most of them with a line break in the
  paragraph, and an edit that leaves one of them in another's place ([Records of edits](#records-of-edits), "An equal letter can
  stay"). The others were found in one random page each, of 25,000 to 100,000. `main` compares text and keeps the letters in each
  of the pinned cases. Pinned as "FAULT" in `moves.records.test.ts` of the model.
  - *A word is lost when a browser moves equal words in two goes.* "the the the place", Enter after the second word, not sent. A
    browser moves the first "the ", the iPad stores the page as it is then, and the browser moves the second. When the page is
    opened, the letter that stayed is already deleted, so `recordedMoves` does not see that it stayed and leaves its copy to be
    matched by text. That finds a word whose place another one already took, and one deletion takes two words. In every
    sequence of up to three edits, with every choice of words for each go and the page opened again in between, 177 of 9,902
    openings lose a word, none by text. Where the page stays open, all 9,902 end right.
  - *A word shows twice in the same way* where the first go took the word whose place was taken: what was gone before the row
    does not count. With the losses, 3,444 of those 9,902 openings end wrong, and 1,068 by text. Once the iPad's rows are sent
    too, it is 8,224 and 7,620.
  - *A letter the person typed is lost.* "the the the plan", Enter after the first word, and "z" typed inside the first word of the
    second line. Someone else removes that line. By text the "z" goes to the line that is left. With a letter typed at every
    place after one or two edits, 143 of the 8,380 openings where a line with equal words is removed lose it only by records,
    and none only by text.
  - *A word shows twice in a line this iPad wrote* and the server has, after a single Enter: `back` in `recordedMoves` asks whether
    the letters are the iPad's own, not whether they still wait to be sent, and what waits never settles. The iPad has to
    have written the line in the session whose rows are still stored. 2,031 of 9,134 openings of such lines show a word twice that
    shows once by text; of 9,134 where someone else wrote the line, none, when the page is opened once after the browser's
    change and the iPad deletes nothing.
  - *Two people take the second of three equal words out, and another goes with it.* "the the the cat", Enter after the second word,
    and the person deletes that one; a browser deletes it too. "cat" is left of "the cat". The Enter left the first word in the
    third one's place, and `answeredIn` takes the browser's deletion for the person's only where that was of the first. These are
    the 3 of 11,772 openings above.
  - *The start of the next words goes when an Enter was taken back and both people take out the words before it.* "Buy milk Buy
    eggs", Enter before "Buy eggs", Backspace, "Buy milk " deleted, and a send fails, which merges the rows into one. A browser
    deletes "Buy milk " as well: "eggs" is left, by text "Buy eggs". With a row for each edit it is lost by text too. `goneHere`
    finds the "Buy " that is left, once a copy of the first one, and so takes the first one for still there. With undo in place of
    Backspace, after other edits whose rows were merged, and with equal words also in rows of their own it is the same, and it
    needs no line break. Of 113,076 openings with up to three edits (Enter, Backspace, undo, a word deleted, a letter typed), 137
    lose more than by text, this kind and the one before it, and 156 less. Without `answered` and `answeredIn` 1,256 lost more.
    Of the 137, 106 have merged rows, and in 29 the words only start alike.
  - *A word that a browser deleted shows again when the page is opened again.* "the the the cat", Enter after the second word,
    offline, and nothing else on the iPad. A browser deletes one "the ", the iPad reads that, and the browser deletes another. The
    open page is right, with one "the " left; opened again before the rows are sent it has two, and everyone gets that. The open
    page's repair pairs the letters by text and notes the copy it lets go as the answer to the first deletion. By the records that
    copy is the second one's, so both deletions take the same word (`answered`). Of 85,248 openings where a browser changes the
    page twice, 684 show a word more for it: the iPad deleted nothing in 648, and in 36 a word that has nothing to do with it. By
    text 636 of them are right. One cure was tried and is not in the code: a deletion counts as answered only where the letter
    that the copy stands for is not deleted too. It ends those 636 right, but loses the start of a word in 5 others.
  - *A word taken out and brought back counts as taken out.* "Buy milk Buy eggs", Enter before "Buy eggs", "Buy milk " deleted and
    that undone. A browser deletes "Buy eggs", and its "Buy " stays: `goneHere` does not see that the undo wrote the word again.
    It is so in 34 of 23,544 openings with undo; by text it stays as well in 28 of them.
  - *The end of a line is lost*, also words that are there once. "the the", a line break and "today". The iPad presses Enter
    after each word, both rows reach the server and the replies are lost; then it takes both back and presses the first one
    again. A browser meanwhile joined the line between them to the one above. Opened again, "today" is gone with that line,
    and since lines are put back ("A line put back", under [As built](#as-built)) "the the" stands there once more. By text,
    and in a page that stays open, the page ends as "the the today". (Aimed page 1401 of 25,000.)
  - *The start of a line is lost where by text the line is put back.* A browser removes a line whose words an unsent edit
    had moved. By records one of its letters is found in another place, and a line of which something still shows is not
    put back (`goneLine` in the model's `moves.ts`); by text nothing of it is found, and the whole line comes back. In the
    pinned page "e the abDelt" is gone. Only since lines are put back: before, the line was lost both ways. (Page 337 of
    `moves.records.random.test.ts`, where it is pinned by name.)
  - *A word an undo brought back is taken for an equal one a browser moved.* A list with "2 milk" and "2 milk and eggs"; Enter
    inside the second item, sent, its reply lost, and undone. A browser removes the item that was left and moves "2 milk" to
    the end of another line. One "milk" is gone; by text both are there. A page that stays open loses it too, on `main` as
    well. (Page 50626 of 100,000 with lists, headings, quotes and formatting.)
  - *What a browser typed beside a word the iPad deleted and brought back*, in a line the iPad also moved, is lost for one way
    the three rows can have been merged. By text it is lost for another one, and with a row for each edit both lose it. (Page
    31350 of 59,677 with several reads and openings.)
  - *A word is lost on a page the server was put back on*, to a state before a browser's change that the iPad had read and
    joined lines on, when that change then comes back and another browser had moved a word meanwhile. Opened on what its edits
    were made on, as every other page is, it ends right. (Page 79293 of the same 100,000.)
  - The other two such pages (33105 and 24197 of 59,677) are the first and the third kind.
- **What a browser typed behind text the iPad moved can stay hidden: known fault, not yet
  cured.** The person joins a paragraph into the one above, unsent, and types behind text a browser wrote. The
  server loses that text; the browser then types a word behind the joined paragraph's old text, and the iPad reads it.
  The server loses that as well, and the browser that wrote the word does not come back. The repair brings the word
  back, but in the paragraph the join deletes, and nothing copies it behind the moved text: no page shows it. `main`
  keeps the word when the page is open, by an accident: it sends the word ahead of what it builds on, is refused for
  some twenty seconds, and a read in that time shows the word to the tracker. Of 96 variants (plain and strict, the page
  open or closed, nothing typed or typing before or after the join, the reply taken, lost once, lost twice or failed
  once, with and without the second loss) `main` keeps the word in 16, all with the page open and typing behind the lost
  text, and this change in none. Seed 530997 of the closed walk with strict sends ends there. There were two causes, and
  the cure has three parts:
  1. Done: the move tracker took text of another replica that the server does not hold for deleted there and never
     considered it again. It now stays a candidate until a read shows it, or shows that it is deleted (`planRescues` in
     `packages/document-model/src/moves.ts`).
  2. The order of the rows after a round (`serverStateFirst`) puts the word and the person's join into one request, so
     no read comes between them. What the server lost has to leave in a request of its own.
  3. A read has to come before the person's rows then, also when the last one is recent (`MOVE_READ_FRESH_MS`).

  Built together they keep the word in 60 of the 96 variants, the 16 of `main` among them, and lost no word `main` keeps
  in 480 seeds of the closed walk or 900 of the walk in which the browser moves words. The second and third part alone
  keep it in 20, without the 16; the first alone in none. Eight existing tests expect the single request: seven of "a
  second loss while the first one's row waits for its reply" in `rounds.test.ts`, and "sends what the iPad's stored copy
  holds ahead of the typing that needs it when the editor is closed" in `session.test.ts`. It is a change of its own.
  Pinned in `known-losses.test.ts`, "FAULT: is copied behind the moved text"; the first part by "copies it at a later
  read ...".
  Another way there needs one loss only, and `main` fails it too: the browser's word also builds on text the server
  lost, so the server's copy keeps it waiting until the iPad has sent that text back. The three parts cure that as well.
  Pinned in `rounds.test.ts`, "FAULT: keeps what a browser typed behind text the iPad moved ...".
- What a page over 4 MiB still does not say. Without unsent edits, one that has to be read first says that a part of it
  has not arrived (`incomplete`), and not that the page has to be smaller for that. After the page has become smaller and
  its edits have left, an open one says so too until it is opened again.
- **Typing a strict server refuses is lost when its page has lost its text and is closed: known fault, not yet
  cured** (`main` does the same). The trash deletes the page's text from the iPad and keeps the unsent
  rows. While the server does not answer the page whole, the rows wait, with the page closed or open. Once it does, an
  open page keeps the typing as recovery text. With the page closed it is lost: nothing on the iPad names the paragraph
  the typing was in, as on a page downloaded again, so the round sends the row plain. The banner, which only an open page
  shows, says that the iPad tries to send the edits again and does not mention this loss; Copy, while the page is open,
  keeps the typing. Pinned in `large-page.test.ts`, "FAULT: is recovery text after that page has become smaller while it
  was closed, not lost".

  For whoever changes the sender next: `AccountSender` makes the rows of an open page wait only while the server does
  not answer that page whole (`if (waits)` in `asking`). Were they to wait in every round for which the open editor asks
  for no read, 2 more pinned losses in `known-losses.test.ts` would become recovery text, those of a failed journal
  write. Only that file and `large-page.test.ts` have been run with it, not the walks. It would concern pages of any
  size, so it belongs in the sender itself (`strictRound`).
- **Typing a strict server refuses after a journal write failed is lost: known fault, not yet
  cured** (`main` does the same). When the page cannot write to its journal (the disk is full), it is read-only (`failed`)
  until the person taps Retry or opens it again. Rows written before that still leave. The session takes no read for the
  round after a refusal, and the third refusal sends the row plain. Letting that read through for `failed` as well
  (`moveRepair`) cures both pinned cases; nothing else has been run with it. Pinned in `known-losses.test.ts`, "typing a
  strict server refuses after a journal write failed".
- **A deletion the sender's repair leaves out stays undone while the page is open.** The person deletes a word, and the
  server takes it. They type behind a browser's text, the reply is lost, and the browser types behind that: a stored row
  now builds on typing the iPad holds only unsent. The server loses all of it. The stored copy waits, so the session
  cannot work out what to send back; the typing is refused, and the sender's repair, which cannot tell the deletion from
  half of a move, leaves it out. In the end the server shows the word, and the page takes edits and does not. Text a
  browser moved shows twice on the server the same way, and typing that has become recovery text can show there beside
  it (seed 630211 of the closed walk with plain sends). Further reads do not repair it: 16 more rounds changed nothing.
  Opening the page again does, and nothing is lost meanwhile. `main` sends the deletion with the repair, as did this
  change before the repair left deletions out. The cure is to compare the page once more after such a round, when
  nothing waits. Found by seeds 1134 and 1198 of the walk in which the browser moves words. Pinned in
  `known-losses.test.ts`, "FAULT: is sent again while the page stays open".
- **What the server lost is not given back when the stored copy waits for a row not sent yet** (a rare known fault). The
  cause is that of the entry above. The server takes the person's word, the reply is lost, a browser types behind that
  word, adds a line and deletes one, and the page reads that. The server is then put back to an older backup. The stored
  copy builds on a row that is unsent as far as the iPad knows, so `restoreLost` cannot tell what the server lost, and
  leaves it at that. The row is sent and taken, and the page goes on showing what the server does not have, and hiding
  what the browser had deleted. No later read of the open page compares it again, and nothing says so. Opening the page
  again gives it back. When nothing the page read builds on such a row, all of it is given back at once. Pinned in
  `known-losses.test.ts`, "FAULT: what the server lost is given back while the page stays open".
- **A word typed into a line that a browser deleted goes, when the server is put back to a backup that still has the
  line** (a rare known fault). The word is not sent yet when the page reads the deletion. With strict updates it would
  become recovery text at the send. But the server that went back has the line, takes the word, and shows it. The iPad
  then gives back what the server lost, the browser's deletion of the line with it, and the word goes with the line,
  with no recovery text. Pinned in `known-losses.test.ts`, "FAULT: the word the person typed becomes recovery text".
- **A row of lost state that deletes moved text without its copy: known fault, not yet cured**
  (`main` does the same). A row of lost state holds what the server lost and, as Yjs writes it, every deletion of the
  stored copy. Only a row written while rows are set aside leaves out deletions of text the server holds. Any other can
  be sent after a further loss that took a move's insertion and left its source: the row then deletes the source, and no
  page shows the text until another replica sends the move again. The walk in which the browser moves words ends so in 9
  of 2,100 seeds (1003, 1027, 1252, 1291, 1375, 1398, 20106, 20719 and 20798), where the request that brings such a row
  is the one that takes the word; `main` loses words in the first eight too, and took other steps in the last. Giving
  every such row only the deletions the server lacks was tried: it mended two of the five known then (1375 and 1398) and
  brought deleted text back in more seeds of the closed walk, 8 of 480 against 4.
- **A deletion is stored without the move it belongs to: known fault, not yet cured** (`main`
  does the same). The iPad gets a line another device moved in a downloaded body, and then reads a later change. The row
  it stores for that read holds only the text the page lacks, but every deletion of the server's, so that of the line's
  old place too, while the copy is in the body alone. When the server then loses the move and the iPad downloads that
  page, the copy is only in the replaced body, which lives in memory (Keeping what only replaced bodies hold, below).
  With the page closed before its next read, the next opening sends the deletion as lost state, without the copy, and
  the line is gone from the server until another replica sends the move again. Nobody has to type on the iPad for it. A
  page that stays open sends the copy too. Two ways to cure it. One is to store with such a row only the deletions the
  editing document does not have yet (`storeServerState`). Tried: it cures this, and fails three other tests (seed 19 of
  the closed walk with strict sends, and one each in `rounds.test.ts` and `settle.test.ts`), so it needs more than that.
  The other, not tried, is to keep what a replaced body holds beyond the newer one in the replica, which should cure the
  entry below as well. Pinned in `known-losses.test.ts`, "FAULT: is still on the server when the page was closed before
  its next read".
- Comparing a page that opened incomplete with the server in the same opening. When the downloaded body or an unsent row
  waits for text no copy holds, the session has no record of what the server held (`known`), and it gets none when a
  read completes the page. What the server lost by then shows on the iPad, the page takes edits, and nothing sends it
  until the page is opened again, which does. Nothing is lost, and `main` does the same. The closed loss walk ends there
  in 5 of 3,680 seeds (510066, 510074, 510076 and 510625 with plain sends, 530353 with strict ones).
- **Typing merged with typing nothing can place becomes recovery text with it** (decided). The merge joins a build's
  undispatched rows before the first send, so typing in text the server holds (` x` at the end of a paragraph) and later
  typing into text no copy holds (` typed`) become one row, and at the third refusal the whole row becomes recovery
  text, ` x typed`, though ` x` alone could be placed. The person finds it in the recovery list instead of on the page;
  it is not lost, and it does not show twice. Keeping such rows apart was built and taken out in review: a deletion and
  the text it goes with then went separate ways, so that a word deleted and brought back with undo was gone on every
  device, and text cut and pasted showed twice. In the review's walk beside `main`, now `loss.random.test.ts`, 51 of
  6,342 seeds came out worse and 50 better; keeping rows apart only before a build's first deletion still left 7 worse
  against 32 better. The cases are tests in `rounds.test.ts`, "typing merged with typing nothing can place", for whoever
  tries again.
- Offering the iPad's own typing in a set-aside row (Set-aside rows under [The session as
  built](#the-session-as-built)). Typing the server took and then lost, together with the text it was typed into, waits
  in an acknowledged row. The page opens for editing without it, unless a move may be torn, and nothing says so: the
  row's typed text went with the server's reply, so the recovery list has nothing to show. What becomes of it: when
  another replica sends the text around it back, it shows again and is sent; when a newer body holds it, it shows from
  there; otherwise it stays unseen until a restore from a backup, the end of access, the trash or signing out deletes
  it, and signing out does not ask first, since it is no unsent work. Before set-aside rows the typing was as invisible,
  but the page stayed read-only. To offer it, the text has to be read from the row's Yjs items, which hold what was
  typed but not where one edit ended. Kept as recovery text while the row can still be placed, it could later show
  twice, so the recommendation is to show it in the recovery list from the row itself for as long as the row waits (a
  message in five languages), and to turn it into recovery text only when a restore from a backup deletes the row. The
  end of access should go on deleting it: the server had accepted it, so it is the page's text. Pinned in
  `rounds.test.ts`, "that holds the iPad's own typing".
- Asking the person about rows nothing can place. At the third refusal in a row the sender decides alone: typing that
  no copy can place becomes recovery text, and the page blocks only when every row places. When another replica sends
  the lost text back later, for example a second iPad that had it while the server lost it, the typing is recovery
  text already: offered once, but no longer in its place. A blocked page could instead ask the person (Retry, or keep
  the typing as recovery text), which belongs to the editor screen.
- **Keeping what only replaced bodies hold past the end of a build: known fault, not yet cured.**
  A build keeps the bodies it replaced in memory only, so signing in again, closing the editor, a relaunch, or the
  reload after a failed journal write drops them. When that happens after a newer body replaced one that held text the
  server lost and before the next pull compares (one probe interval, longer while the session's requests fail), the iPad
  no longer holds that text: it is not sent back, and typing in it becomes recovery text at the third refusal. Typing
  and deletions the server took and lost go the same way once a body had covered their row: the typing is nowhere, and
  the deleted text shows again. `main` does the same on an ordinary page. But it deletes no covered row behind one that
  waits for text no copy holds, so on such a page it still shows the typing, and sends it once the page opens whole; now
  that such rows are set aside, the covered ones behind them go too (Body refresh under [The session as
  built](#the-session-as-built)). Seeds 1042 and 21127 of the walk in which the browser moves words lose typing that way
  that `main` keeps. Pinned in `known-losses.test.ts`, "FAULT: is still on the iPad when the page was closed before the
  next read". The same gap loses text although nobody types: a browser joins a line into another, the iPad downloads
  that body, the server loses the join, and a read then brings the browser's deletion of the line without the text it
  had moved. Keeping it needs the bodies stored, or what they add journaled when the build ends. Storing what the newer
  body lacks as a remote row, in the write that stores that body (`storeBody`), is a few lines but not enough on its
  own: a stored remote row counts as text the server holds. Tried, it broke nine tests of `known-losses.test.ts` that
  pass without it: text of a server that went back showed again at once, and on a page too large to read, a row of
  unsent typing counted as covered and went, though the server did not have it. So such a row needs a mark of its own,
  which the covered-row check, the comparison with the server and the `incomplete` state know, and which ends when a
  read confirms or outdates it.
- **A repair written just after Discard brings back text the server lost: known fault, not yet
  cured.** The sender works a repair out from the page's rows and stored copy (`dependencies` in `send.ts`) and then writes
  it as a row, checking only the catalog session and the restore generation (`amend` without rows). When Discard commits
  between the two, the repair still holds the lost text and is sent. It never holds the person's typing. It takes a
  server that lost text twice, refuses a row for it, and a Discard within one local read and write. The cure is a rule
  in `send.ts`: write the repair only while the page's first unsent row is still the one it was made for. Pinned in
  `discard-final.test.ts`, "FAULT: of text the server lost is final when it commits between ...".
- Discard that takes the stored copy (Discard is final, under [As built](#as-built)) asks whether to remove any text the
  server lost that only this iPad may still have, and says that the page cannot be read offline until it is downloaded
  again. The text can be more than the iPad was sending back: what the server lost after the last read, or a loss larger
  than a row. The question does not say:
  - how much text that is, or whose;
  - that the server no longer sends a page whose whole state is over 4 MiB (`413 document_too_large` on the snapshot
    route): the iPad cannot download it again, and it can be read only in the browser. Before, it stayed open here;
  - that text the session notices while the question is open goes too, when nothing named it before;
  - that a deletion the server lost stops being given back.
- Server state the server lost that is larger than one row (128 KiB). The session notices it but does not send it;
  rows that depend on it reach the sender's repair for `document_dependencies_missing`, which can block the page as
  `dependencies`.
- A bound on the bodies the session keeps after a server loss. Each time a newer body lacks part of the one it replaces,
  the session keeps the whole replaced body in memory for the rest of the build, with no limit on their count or size.
  That needs the server to lose state again and again while the page stays open. Measured in Node, ten such losses on a
  1 MiB body keep 10.4 MiB of bodies and grow the heap by 48 MiB; on a 3 MiB body, 31 MiB kept and 147 MiB of heap. A
  bound is a later improvement, and a plain cap on the count or size is unsafe: a dropped body can be the iPad's only
  stored copy of what the server lost, so the session could no longer send it again. A safe bound keeps what the kept
  bodies hold beyond the stored body, for example as one merged update of only that part. While any are kept, every pull
  also compares them with the stored copy (`regained`), which reads the stored copy and builds a document of every kept
  body. No cheap test skips that safely: a state-vector test against the last comparison skips only a pull that brings
  nothing new, which is rare, since the server's state grows with every change and a pull comes only after one.
