# What the acceptance tests of the Document editor hold

The bar the editor was switched on by: a real web client (a headless browser against a throwaway local server) and the
iPad's model edit the same Document at the same time, including a block type the iPad does not know and a comment
anchor; also offline edits, a kill and relaunch, a lost reply, revoked access and a restore. The result must show:

1. **Lost**: no confirmed edit is lost. An edit is confirmed once it is in the iPad's journal.
2. **Twice**: nothing shows or is stored twice.
3. **Kept**: nothing of a page stays on the iPad after access to it ends.
4. **Unknown**: nothing the iPad does not know is dropped.

This file says which test holds which line of it, what the test really does, and what no test holds. It was written by
reading the tests, not the [README](../../../src/document/edit/README.md). Update it with the tests.

## Reading the tables

| Mark   | Meaning                                                                                                               |
| ------ | --------------------------------------------------------------------------------------------------------------------- |
| **B**  | Held with a real browser, both sides editing without having seen each other's edit, in both orders of arrival         |
| **B1** | As B when the browser's edit arrives first. The other order is an expected failure named `FAULT:` with a README entry |
| **F**  | An expected failure in both orders, named `FAULT:` with a README entry                                                |
| **D**  | As B, but the outcome is a known difference: the test states what happens, and the README records it                  |
| **S**  | Held with a real browser, but one side edits after the other, not at the same moment                                  |
| **M**  | Held only without a browser: by the model's or the editor's own tests                                                 |
| **✗**  | Not held by any test                                                                                                  |
| –      | The iPad has no such edit or refuses it, or the family has no such place                                              |

The two orders (`atOnce` in `together.mjs`):

- **The browser's edit arrives first.** The iPad's edit is in its journal and cannot be sent until the server holds the
  browser's. The iPad then reads before it sends.
- **The iPad's edit arrives first.** The browser is offline while it edits, and connects once the server holds the
  iPad's edit. The browser merges without repairing anything.

Every scenario in `together.*` ends in `expectSame`: the iPad's lines are exactly the expected ones; the server, its
stored body, the browser's document, the text its editor draws, the iPad's model and its stored copy hold the same
text, and the browser's XML is the server's; every word the scenario names is there once on every side; the iPad has
nothing unsent and offers no recovery text (or exactly the expected one); the browser raised no error. That is outcomes 1
and 2. Scenarios with content the iPad does not know compare it item for item as well: outcome 4. Outcome 3 is looked for
in every table of the replica, its search index, its files and each committed state its write-ahead log still holds, raw
and decoded (`scan.mjs`). That the search index forgets the words is also held without a browser, in
`test/document/edit/access.test.ts` ("access ends: search").

**Strict updates.** Every scenario sends strict updates, as the app does against a server that offers them.
`MIXED_STRICT=0` runs all of them with plain updates, as against a server without; the scenarios about one of the two
(`strict`, one of `faults`, six of `together.moves`, one of `together.links`) ask for it themselves. The scenarios below
in which the iPad moves text hold with plain updates because of that move: a batch with a move of its own makes the iPad
read before it sends. Typing alone is sent unread, so `together.moves` has it apart, "the iPad only types, in text the
browser joins, …": with strict updates nothing is lost when the browser's edit arrives first; with plain updates all of it
is.

## Both sides edit the same block, by family

Each edit is made on each side while the other types in the same block. H1 to H3 are the heading levels, Nested is a
bulleted list inside an item. The callout has an emoji and a background. Tests are in `together.text` (T),
`together.moves` (V), `together.inline` (I), `together.links` (L), `together.mentions` (N),
`together.ranges` (R), `together.formats` (Y).

| Edit                                                                                   | Paragraph | H1  | H2  | H3  | Heading in an item | Bullets | Numbers | Nested | To-do | Quote | Callout | Divider | Test                                                                                                                              |
| -------------------------------------------------------------------------------------- | --------- | --- | --- | --- | ------------------ | ------- | ------- | ------ | ----- | ----- | ------- | ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Typing                                                                                 | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | T "typing and deleting in the same block"                                                                                         |
| Deleting                                                                               | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | B       | T the same, "both sides delete the same word"; I "a divider added or deleted"                                                     |
| Enter in the middle and at the end                                                     | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | S       | T "Enter in the middle and at the end"; `families`                                                                                |
| Backspace at the start, typing in the line above                                       | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | V "while the other side types in the line above"                                                                                  |
| Backspace at the start, typing in the line that moves                                  | B1        | B1  | B1  | B1  | B1                 | B1      | B1      | B1     | B1    | B1    | B1      | –       | V "Backspace at the start of a line"                                                                                              |
| Another block type                                                                     | B1        | S   | S   | B1  | B1                 | B1      | B1      | –      | B1    | B1    | B1      | –       | V "another block type"; `families.web` headings                                                                                   |
| Another heading level; a to-do checked                                                 | –         | B   | B   | B   | B                  | –       | –       | –      | B     | –     | –       | –       | V "another heading level and a to-do checked"                                                                                     |
| Indent                                                                                 | –         | –   | –   | –   | ✗                  | B1      | B1      | B1     | B1    | –     | –       | –       | V "indent and outdent"                                                                                                            |
| Outdent, or out of the list                                                            | –         | –   | –   | –   | ✗                  | B1      | B1      | B1     | B1    | –     | –       | –       | V the same                                                                                                                        |
| Into a callout of its own, or out of one, first line                                   | B1        | B1  | ✗   | ✗   | ✗                  | –       | –       | –      | –     | ✗     | B1      | –       | V "into a callout and out of it"                                                                                                  |
| A swap with the block beside it, in the browser alone, typing in both                  | B1        | B1  | B1  | B1  | –                  | D       | D       | D      | D     | B1    | B1      | B1      | V "the browser moves a line, a quote, a callout or a divider past the block beside it"; lists: "the browser swaps two list items" |
| Move up and Move down on the iPad, past the block beside it, typing in both            | B1        | B1  | B1  | B1  | –                  | B1      | B1      | B1     | B1    | B1    | B1      | B1      | V "the iPad moves a line, a list item, a quote, a callout, a card or two selected lines past the block beside it"                 |
| Paste of plain text, three lines and one                                               | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | T "paste in every family"                                                                                                         |
| Paste of rich text, in the browser alone                                               | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | T the same                                                                                                                        |
| Paste of three lines copied on the iPad, with their structure                          | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | T "copied lines pasted in every family"                                                                                           |
| Undo and redo of own typing                                                            | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | T "undo and redo on the iPad", "undo and redo in the browser"                                                                     |
| Undo and redo of the iPad's own Enter                                                  | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | T "undo and redo of the iPad's Enter"                                                                                             |
| Undo on the iPad after the browser moved the block's text                              | B         | –   | –   | –   | –                  | B       | –       | B      | –     | –     | –       | –       | V "undo on the iPad after the browser changed the type or the depth"; refused, and nothing changes                                |
| The same Enter on both sides                                                           | B         | B   | B   | B   | B                  | B1      | B1      | B1     | B1    | B     | B       | –       | T "both sides press Enter at the same place"; V "both sides make the same edit"                                                   |
| The same join, type, indent or outdent on both sides: the text                         | B1        | B1  | B1  | B1  | B1                 | B1      | B1      | B1     | B1    | B1    | B1      | –       | V "both sides make the same edit that moves text"                                                                                 |
| The same type, indent or outdent on both sides, the browser's first: no line left over | F         | –   | –   | F   | F                  | F       | F       | F      | F     | F     | F       | –       | V "… and no empty line is left"                                                                                                   |
| The same move up or down on both sides: the text                                       | B1        | B1  | B1  | B1  | –                  | B1      | B1      | B1     | B1    | ✗     | ✗       | ✗       | V "both sides move the same line past the same neighbour"                                                                         |
| The same move on both sides, the browser's first: moved once, no line left over        | F         | F   | F   | F   | –                  | D       | D       | D      | D     | ✗     | ✗       | ✗       | V "… and no empty line is left"; a list item is back where it was                                                                 |
| One edit over two or four blocks, on the iPad; typing in the first one, or below       | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | R "deletes or cuts", "types over", "pastes one line over", "pastes three lines over", "pastes part of a copied line over", "pastes three copied lines over" |
| The same, typing in the last one, whose rest moves up                                  | B1        | B1  | B1  | B1  | B1                 | B1      | B1      | B1     | B1    | B1    | B1      | –       | R the same; "FAULT: … (or the last one)"                                                                                          |
| The same, typing in a middle one, which goes                                           | F         | F   | F   | F   | F                  | F       | F       | F      | F     | F     | F       | –       | R "FAULT: the iPad deletes, types over or pastes over four blocks"                                                                |
| The same from one list, quote or callout into the next; typing in a later line of that | –         | –   | –   | –   | ✗                  | B1      | B1      | ✗      | B1    | B1    | B1      | –       | R "deletes from one list, quote or callout into the next"; as a deletion alone                                                    |
| Two and four whole lines cut, on the iPad; typing in the line below                    | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | R "cuts two and four whole lines"                                                                                                 |
| A mark or a link over two and four blocks, on the iPad; typing in the first, a middle and the last one, and below | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | R "makes the text of two and four blocks of every family bold", "links the text …" |
| Bold over four blocks taken off, undone and redone on the iPad; typing in the same places | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | R "bold over four blocks of every family is taken off, undone and redone" |
| Undo and redo of the iPad's deletion of two and four blocks; typing in the line below  | B         | B   | B   | B   | B                  | B       | B       | B      | B     | B     | B       | –       | R "undo and redo on the iPad of a deletion"                                                                                       |
| Headings of two and four blocks, on the iPad; typing in the first, a middle and the last one | B1 | B | B | B | B | B1 | B1 | B1 | B1 | B1 | B1 | – | Y "makes headings of two and four blocks" |
| A list of them, or one of another kind; the same typing | B1 | B1 | B1 | B1 | ✗ | B1 | B1 | B1 | B1 | B1 | B1 | – | Y "makes a list of" |
| Into a quote or a callout, or out of one; the same typing | B1 | B1 | B1 | B1 | B1 | – | – | – | – | B1 | B1 | – | Y "puts in a quote, or takes out of one", "puts in a callout, …" |
| Indent of three items, outdent of two and four; the same typing | – | – | – | – | – | B1 | B1 | B1 | B1 | – | – | – | Y "indents", "outdents" |
| Each of these four, with typing in the line below; undone and redone with typing there | B | B | B | B | B | B | B | B | B | B | B | – | Y the same; "undo and redo on the iPad of every format" |

- A paragraph changes into heading 2, a bullet, a number and a to-do; heading 3 and each list into a paragraph; a quoted
  paragraph and one in a callout into a heading; a heading in an item into a paragraph of the item.
- What a callout has beside its lines, in both orders, in `together.callouts`: the browser changes its emoji, its
  background or its text colour, or takes them off, while the iPad types, makes a list and takes the next line into it
  (**B**); both type and press Enter beside a callout, in it, in a nested one and in one in a list item (**B**); the iPad
  takes a line out of the middle, which leaves two callouts, while the browser types in the part that stays and changes
  the emoji, which the new one does not get (**D**).
- Toggles have no column above. In `together.toggles`, in both orders: both sides type, press Enter and delete in the title
  of an open one and in its lines, and type in toggles in a list item, a quote, a callout and one another, and in the code
  and the callout in one (**B**); the browser edits what a toggle holds that is closed on the iPad, which types in its title
  and around it, is refused a deletion, typing, a paste and bold over it, and finds the browser's words once it opens
  (**B**). A toggle made of a line and taken away, by each side, and one moved past a line by the iPad, closed, while the
  other side types in it: kept when the browser's edit arrives first (**B1**). Which toggles are open is each side's own in
  all of them. Their keys against the web's are in `parity`, open and closed.
- Code, whose lines are lines of one block, has no column above. In `together.ranges` it is a family like the others,
  with the same marks. A range that starts in a line of text and ends in code, or the other way round, with a code
  block between: deleted, typed over and pasted over while the browser types in the first block and in the line below,
  in both orders, and in the last block when its edit arrives first ("a range that starts or ends inside code"). Bold and
  a link over lines with code between them and at their end, and off again, while the browser types in that code: the
  code takes no mark and stays on screen in the browser (**B**, "the iPad makes lines bold and links them, with code
  between them"); the web's editor would delete code with a mark in it. In `together.formats` it is a family as well:
  headings and a list make text of it, with its line breaks, and a quote and a callout take it in as code (**B1**). In
  `together.code`, on the page and in a callout, a quote and a list item, in both orders: both type in the same lines,
  press Enter and Tab, delete and paste (**B**); one side leaves the code with Enter on its last empty line while the
  other types in it (**B**); the browser changes the language and the wrapping while the iPad types (**B**). A line
  made code, code made a heading, a line joined to code and code joined to a line while the browser types in the text
  that moves: kept when the browser's edit arrives first (**B1**).
- "Heading in an item" is a heading after the first line of a bulleted list's item. The first line of an item has to be a
  paragraph: the iPad refuses to make it a heading, and the browser takes it out of the list (`parity`, "the iPad refuses").
- Indent goes from the first level to the second and from the second to the third, outdent from the second to the first and
  out of the list, each in bulleted, numbered and to-do lists.
- Undo and redo run while the other side types in the block next to it. In a block the browser typed in, the iPad's typing
  and deletions are undone and redone (`online` "undoes and redoes only the iPad's own typing after the browser typed inside
  it", "undoes the iPad's deletion"). Its Enter, join, block type or deletion over two paragraphs there is refused and changes
  nothing (`online` "refuses to undo the iPad's ... after the browser typed in what it made"), and so is any undo after the
  browser gave the block another type, indented it, took it out of its list, joined or split it.
- The iPad pastes the structure of what a Nibloft editor copied, and plain text of anything else. `clipboard` has, for
  every family, code, dividers and a stretch of ten kinds of blocks in one, each line with bold, a link, a mention, a link
  chip, a page link and a line break: copied in the browser, pasted on the iPad, copied there and pasted in the browser,
  the Document is the same each time, attribute for attribute (**S**); and four lines cut and pasted back, by either side
  after either side's cut, leave it as it was (**S**). A toggle copied in the browser, whole or from its title on, is
  one on the iPad, open there, and copied on the iPad it is the same toggle in the browser (**S**). Which ranges do not
  come back as they were, as on the web, is in `test/document/edit/copied.test.ts`, without a browser.
- "One edit over blocks" is a deletion, typing over them, and a paste of one line and of three, as plain text and with the
  structure of lines of the same family. A cut reaches the iPad's
  TypeScript as a deletion; the view puts the copy on the pasteboard first.
- **An edit over several blocks that the iPad's view has not sent yet when the browser's edit arrives** is refused, and
  nothing changes: R "a deletion over three lines waits in the iPad's view" and "bold over three lines …", one order, with the view's own queue
  (Swift, on a Mac alone) between the person and the TypeScript. The rule itself is held by `test/document/input`: unit
  tests in Swift, and a random run of that queue against the controller.
- In the row of the iPad's moves the line moves up in half of the families and down in the others; a quote and a callout
  move up past a line, and a line down past them; a line moves past a divider, a card past a line, and two selected lines
  past a third. Both sides type in every line, the iPad in half of them before the move and in half after it. **B1** for a
  divider is about the line beside it. The same runs against a server without strict updates, the browser's edit first.
- A list item that goes because both sides moved the one beside it comes back when the older version is restored in the
  browser: V "a list item that went because both sides moved the one beside it comes back from the page's history" (**S**).
- **What the iPad cannot do at all**, so no row has it as the iPad's edit: give several blocks another type or depth at
  once; move a block by dragging it; make a nested item plain text in one step, or the first line of an item a heading;
  paste rich text of another app. It refuses the middle ones as `unsupported` and changes nothing.
- `online` "both clients type in the same and in neighbouring paragraphs" adds a seeded random order of typing, online.
- `parity` compares the result of single edits with what the browser's own keys and commands do, one side at a
  time; four are known differences. Many more are compared without a browser, in
  `apps/web/test/documentModelDifferential.test.ts` and `documentModelBlockTypes.test.ts`.

## Marks, links and what sits inside a line

| Content                                                                                                     | Edit                                                                                                                                                                                                             | Mark | Test                                                                          |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------- |
| Bold, italic, underline, strike, code, colour, highlight, link (each)                                       | Set or removed on one side, typing inside on the other                                                                                                                                                           | B    | I "one side sets or removes a mark"                                           |
| Overlapping marks                                                                                           | Set on the iPad                                                                                                                                                                                                  | S    | `families.web` marks, `families.ipad` marks                                   |
| Bold; a to-do checked                                                                                       | Set in the browser, in a line the iPad joins, gives another type, indents or moves up or down                                                                                                                    | F    | I "the browser makes a word bold in a line the iPad joins", "… the iPad moves up or down" |
| Bold, a link; a to-do checked                                                                               | Set on the iPad, in a line the browser joins, gives another type, splits or indents                                                                                                                              | F    | I "the iPad makes a word bold, links one and checks a to-do"                  |
| Bold, a link, over four lines | Set on the iPad, while the browser gives one of the lines another type; the others keep the mark | F | R "FAULT: the iPad makes four lines bold, or links them" |
| A link, however it is stored                                                                                | Taken off, given another address or typed in by the browser; on the iPad typing before, at both edges of, in and after it, deleting or replacing a part, Enter in it, joining the next line to it, undo and redo | B    | L "the iPad edits in and around a link", "the iPad's undo", "the iPad's redo" |
| A link, however it is stored                                                                                | Its line made a heading or a list in the browser, typing in it on the iPad. The iPad's first: "another block type" in `together.moves`                                                                           | B1   | L "a word the iPad types in a link keeps the link"                            |
| A link the server or an editor writes today                                                                 | Taken off or given another address on the iPad, typing in its line in the browser                                                                                                                                | B    | L "the iPad takes a link off or changes its address"                          |
| A link stored before with fewer attributes                                                                  | The same: taken off on the iPad                                                                                                                                                                                  | F    | L "the iPad takes a link off that is stored without all its attributes"       |
| A link                                                                                                      | Its address changed in the browser, taken off or its words deleted on the iPad                                                                                                                                   | F    | L "the iPad takes a link off or deletes its words"                            |
| Links from Markdown, HTML, Notion, the API and the web editor, stored before, and with an unknown attribute | The page opened on the iPad and in a browser: nothing is written. Typing in another line leaves them                                                                                                             | S    | L "a page with links from …"                                                  |
| Link chip, inline maths, page link, date, person, line break (each)                                         | Typing before and after it on both sides                                                                                                                                                                         | B    | I "both sides type before and after a link chip, …"                           |
| The same six                                                                                                | Deleted as a unit on one side, typing before it on the other                                                                                                                                                     | B    | I "one side deletes an atom or a line break"                                  |
| The same six                                                                                                | Deleted as a unit on one side, typing after it on the other                                                                                                                                                      | B1   | I the same                                                                    |
| The same six                                                                                                | Deleted on both sides                                                                                                                                                                                            | B1   | I "both sides delete the same atom or line break"                             |
| Line break                                                                                                  | Added on one side while the other types                                                                                                                                                                          | B    | I "a line break and a divider added or deleted"                               |
| A person, a group, a page, a date, a date with a reminder (each)                                            | Chosen in the iPad's "@" list, in the middle and at the end of a line, typing before and after it in the browser. What the browser types after the word shows right before the item                              | B    | N "the iPad puts a person, a group, a page and dates in a line"               |
| The word after "@"                                                                                          | Typed in by the browser while the iPad chooses for it: the typing stays, right before the item                                                                                                                   | B    | N "what the browser types into the word itself"                               |
| The word after "@"                                                                                          | Changed by the browser before the iPad chooses: the choice is refused and nothing changes                                                                                                                        | S    | N "a word the browser changed before the choice"                              |
| A link shown as a chip on the iPad                                                                          | Typing before and after it in the browser                                                                                                                                                                        | B    | N "the iPad shows a link as a chip"                                           |
| A chip shown as a link on the iPad                                                                          | Typing before it in the browser                                                                                                                                                                                  | B    | N "the iPad shows a chip as a link"                                           |
| A chip shown as a link on the iPad                                                                          | Typing after it in the browser                                                                                                                                                                                   | B1   | N the same                                                                    |
| The atoms                                                                                                   | Enter between them                                                                                                                                                                                               | S    | `families.web` "Enter between atoms and before a page link"                   |
| A repeating to-do with a date | Checked on the iPad, in the browser, and on the iPad after a browser had checked it for another day; on the day it is due the browser unchecks each and moves its date | S | `repeating` |

## Content the iPad does not know, and cards

| What                                                                                                                                                                                                    | Mark                                                              | Outcomes | Test                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| The browser edits inside a callout, tabs, a table, a plugin's block, and a callout and tabs in list items; the iPad edits around them; what would move, join or delete the tabs or the table is refused | B                                                                 | 1, 2, 4  | `together.protected` "the browser edits inside a callout, …"                                                               |
| Both type and press Enter beside a table, a callout, tabs and an image                                                                                                                                  | B (online, one order)                                             | 1, 2, 4  | `protected` "keeps the cards item for item when …"                                                                         |
| The iPad edits around them, one side at a time                                                                                                                                                          | S                                                                 | 1, 2, 4  | `protected` "keeps a table, a callout, tabs, an image and a plugin block", `families.web` "blocks the iPad shows as cards" |
| Link cards and contents in all their forms: the iPad edits above, below and on each one                                                                                                                 | S                                                                 | 4        | `families.web` "%s written on the web: the iPad edits around every one of them", `families.roundtrip`                      |
| Mentions of a group: the iPad edits their lines, also with edits that copy them; every attribute stays                                                                                                  | S                                                                 | 4        | `families.web` "mentions of a group written on the web", `families.roundtrip`                                              |
| Text that looks like one of those blocks, pasted on the iPad, stays text                                                                                                                                | S                                                                 | –        | `families.ipad` "pasted as text on the iPad stay lines of text"                                                            |
| An unknown block, inline node, mark and attributes of a newer version: the iPad types around them                                                                                                       | S                                                                 | 4        | `families.web` "content of a newer web version: the iPad types around it"                                                  |
| The same, while the newer client changes each of them, adds an unknown block and puts an unknown attribute on the line the iPad types in                                                                | M (real server, no browser: today's browser deletes such content) | 1, 2, 4  | `together.protected` "a newer client edits inside a block, a mark and attributes"                                          |
| Today's browser opens a page with such content                                                                                                                                                          | expected failure                                                  | 4        | `families.web` "today's web opens the iPad's result without changing it"                                                   |

## Comments

Each scenario checks that the thread's anchor covers the expected words on the server and that the browser highlights them.

| Edit in or at the commented passage, the other side typing inside it                                                                                        | Mark                  | Test                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------- |
| Typing before, inside and after it on both sides                                                                                                            | B (online, one order) | `protected` "keeps a comment anchored when the browser and the iPad type" |
| Its start, middle or end deleted                                                                                                                            | B                     | `together.protected` "a comment keeps its passage when …"                 |
| Enter inside it: the comment keeps the part that stays in place                                                                                             | B                     | the same                                                                  |
| The next line joined to its line                                                                                                                            | B                     | the same                                                                  |
| A to-do checked, another heading level: its block stays in place                                                                                            | B                     | the same                                                                  |
| Enter on the iPad in front of it                                                                                                                            | S                     | `faults` "Enter on the iPad before a commented passage"                   |
| Enter in the browser in front of it                                                                                                                         | expected failure      | `faults` "Enter in the browser before a commented passage"                |
| Its line joined to the one above, given another type, moved past the one below, indented or outdented, an inline atom in front of it deleted: on the iPad alone, in the browser alone | F                     | `together.comments`, 2 tests                                              |
| The same on either side, the other typing inside the passage                                                                                                | F                     | `together.comments`, 2 tests                                              |

## Offline, killed, lost replies

"Edits of every kind" are typing, Enter in a list, a join, a new block type, an indent and a checked to-do, made
together; the browser meanwhile types in the same blocks.

| What                                                                                                    | Mark                        | Outcomes | Test                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | --------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Nine minutes offline, two rounds of edits of every kind on both sides                                   | B1 (the browser is online)  | 1, 2     | `together.delivery` "nine minutes offline"                                                                                                             |
| The same for three hours                                                                                | B1 (the browser is online)  | 1, 2     | `together.delivery` "three hours offline"                                                                                                              |
| Typing offline, merged with the browser's                                                               | B1                          | 1, 2     | `delivery` "merges what the iPad typed offline"                                                                                                        |
| Typing offline, in the editor and in a page made there: both say so until the server has it             | S                           | 1, 2     | `offline` "a page says that its typing is not sent while the iPad is offline"                                                                          |
| A join after three hours offline; two iPads join offline                                                | B1                          | 1, 2     | `faults` "Backspace-join on the iPad after three hours offline", `moves` "two iPads join offline"                                                      |
| Killed before the journal write: the edits are gone whole, as the README says; what was committed stays | B1                          | 1, 2     | `together.delivery` "killed before the journal write"                                                                                                  |
| Killed after the journal write, before the send                                                         | B1                          | 1, 2     | `together.delivery` "killed after the journal write"; `delivery` "after a kill, relaunches" (typing)                                                   |
| Killed after the send, which never arrives                                                              | B1                          | 1, 2     | `together.delivery` "killed after the send, which never arrives"                                                                                       |
| Killed after the server took the send, before its answer                                                | B                           | 1, 2     | `together.delivery` "killed after the server took the send"; `delivery` "after a kill after dispatch" (typing)                                         |
| Killed after the answer arrived, before it is stored                                                    | B                           | 1, 2     | `together.delivery` "killed after the answer arrived"                                                                                                  |
| Killed after the answer is stored                                                                       | B                           | 1, 2     | `together.delivery` "killed after the answer is stored"                                                                                                |
| Killed and relaunched without a connection: the page opens, and each edit is sent once                  | S                           | 1, 2     | `delivery` "after a kill, relaunches without a connection"                                                                                             |
| Killed, relaunched, and the page opened before the launch's first sync                                  | B1                          | 1, 2     | `together.delivery` "killed after the answer is stored, and relaunched with the page opened before"                                                    |
| A device backup on a new install: nothing is sent before the first sync, and the typing once after it   | S                           | 1, 2     | `editing` "sends nothing from a replica restored from a device backup", and that its page shows read-only meanwhile (2 tests)                          |
| Killed between a join and its repair                                                                    | B1                          | 1, 2     | `moves` "killed between the join and its repair"                                                                                                       |
| The answer lost, edits of every kind                                                                    | B                           | 1, 2     | `together.delivery` "the answer to a send is lost"                                                                                                     |
| Mentions made offline, killed twice, the answer lost, then Enter, undo and redo: each person told once  | S                           | 1, 2     | `together.mentions` "a mention made offline tells its person once"                                                                                     |
| A mention undone before it was sent: nobody told; undone later and back by redo: told once              | S                           | 1, 2     | `together.mentions` "a mention that was undone before it was sent tells nobody"                                                                        |
| The answer lost, typing: the same IDs and bytes again, and typing meanwhile                             | B                           | 1, 2     | `delivery` "after a lost reply, …" (2 tests)                                                                                                           |
| The request lost, once and six times                                                                    | B1                          | 1, 2     | `together.delivery` "a send is lost before it reaches the server"; `delivery` (2 tests)                                                                |

In the rows marked B the server already holds the iPad's edits when the browser types, so the browser has seen them: what
is held is that the retry or the relaunch adds nothing. `together.delivery` also checks that the server accepted each row
once: one receipt for each ID, and no two receipts for the same bytes.

## Access ends

The iPad's unsent edits stay as they were stored, locked: not shown, not offered as recovery text and not sent, until the
server confirms the access again; then they are sent once (`locked.mjs`). Each test looks for the other people's text and
the iPad's own sent text everywhere `scan.mjs` looks, and finds it nowhere, but for the words a locked Enter, join or
repair holds because it moved them. Three probe intervals pass without a request. Where a test gives the access back,
every word is then there once, on the server and on the iPad.

| What                                                                                                                                                                          | Outcomes | Test                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------- |
| Access revoked with the page open and unsent typing, or an unsent Enter that copied another person's words; access back                                                       | 1, 2, 3  | `access` (4 tests, two of them for the write-ahead log)               |
| Revoked while the iPad is offline with unsent edits, also when it is killed meanwhile and relaunched offline: nothing is taken from it later; access back                     | 1, 2, 3  | `together.delivery` "access is revoked while the iPad is offline" (2) |
| Revoked with an unsent repair that holds the browser's typing; access back                                                                                                    | 1, 2, 3  | `access` "when access ends with an unsent repair"                     |
| Revoked with an unsent join, the page closed; the browser types in the line it took; access back                                                                              | 1, 2, 3  | `access` "when access ends with an unsent Backspace join"             |
| Several pages at once; the page deleted for good                                                                                                                              | 3        | `access` (2 tests)                                                    |
| Revoked while a request is in flight, before or after the server took it                                                                                                      | 1, 2, 3  | `access` (2 tests)                                                    |
| The device session revoked or signed out, and signed in again; the account deleted in the browser or on the iPad, and the locked typing erased; the space deleted             | 1, 2, 3  | `endings` (5 tests)                                                   |
| Made a viewer; the page locked or in the trash: nothing sent, sent once afterwards. A viewer goes on reading the page, without the unsent typing                              | 1, 2     | `endings` (2 tests), `access` (1 test)                                |

## A restore

| What                                                                                                                     | Outcomes | Test                                                         |
| ------------------------------------------------------------------------------------------------------------------------ | -------- | ------------------------------------------------------------ |
| The server back to a backup, the iPad holding sent edits the backup lacks: not sent again, gone from the iPad too        | 2        | `together.delivery` "the server is restored to a backup" (3) |
| The same, unsent typing of the same launch: it depends on the lost edits and becomes recovery text                       | 1, 2     | the same, "becomes recovery text"                            |
| The same, unsent typing after a relaunch, with and without a connection: sent once                                       | 1, 2     | the same, "is sent once" (2 tests)                           |
| A restore to a new generation with several unsent rows, some of which still have their place                             | 1, 2     | `access` "after a restore to a new generation"               |
| A restore from the page's history in the browser, the iPad offline with unsent typing, or online                         | 1, 2     | `access` (2 tests)                                           |
| The server lost text without a new generation: sent back once                                                            | 1, 2     | `faults` (3 tests, "the server lost")                        |

## Names, carets and live reads

`live` (7 tests), with a real browser. The iPad's side of the names is what its screens are given; `editor-screen.test.tsx` and
`reader.test.tsx` hold how they are drawn.

| What                                                                                                                                                        | Held by                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Each side names the other; the browser draws the iPad's caret where the person types, and it follows the iPad's typing and the browser's                    | "the browser shows the iPad's name and its caret"                     |
| Both leave the browser when the keyboard is put away (the caret), the app goes to the background, the connection drops or the page closes, and come back    | the same                                                              |
| Both leave the browser when the person signs out or loses access, and the iPad forgets the browser's name                                                   | "the browser drops the iPad's name and caret when …" (2)              |
| A name that was only in the browser's presence is nowhere on the device: no table, file or write-ahead log                                                  | "the browser shows the iPad's name and its caret"                     |
| What a browser types for a minute without a pause shows on the iPad within 7.2 seconds, the first word within half a second; at most 10 reads in any minute | "the iPad shows what a browser types for a minute"                    |
| Both type for a minute: the same, at most 30 Document requests in any minute, sends included, and nothing lost or twice                                      | "both type for a minute"                                              |
| A viewer's iPad shows the names and the browser's typing in the read view, and sends its name but never a caret                                             | "a viewer's iPad shows the names and the browser's typing"            |
| A restore from the page's history in the browser, both with the page open: it shows on the iPad with the next read, and later typing there is kept          | "a history restore in the browser shows on the iPad"                  |

The other scenarios run without live rooms, because many decide themselves when the iPad reads. `MIXED_LIVE=1` runs them
with live rooms, except those that say they need the page's room closed or are about the ten-second check itself.

## Fixtures for every family

- **Written on the web.** `families.web`: the browser writes the family, the iPad shows the expected lines, runs an edit
  script, and a browser that never had the page opens the result and writes nothing. `families.roundtrip`: the iPad's copy
  is the server's item for item, opening writes nothing, and after the iPad rewrote every block with edits that cancel out,
  the Document is as before by the parity rule of the model's tests: every element, attribute, mark and character.
  Neighbouring runs of text with equal marks count as one, in the Document and in the iPad's display: Enter and Backspace
  inside a marked phrase leave it in two runs that look like one.
- **Written on the iPad.** `families.ipad`: the iPad writes the family, a browser opens it and writes nothing.
  `families.roundtrip`: what the iPad wrote is what the browser writes for the same content, and it is as before after the
  browser rewrote every block with its own keys.

| Family                                                                          | Web → iPad             | Web → iPad → web unchanged          | iPad → web | iPad → web → iPad unchanged |
| ------------------------------------------------------------------------------- | ---------------------- | ----------------------------------- | ---------- | --------------------------- |
| Paragraphs (alignment, colour), headings 1 to 3, dividers                       | yes                    | new                                 | yes        | new                         |
| Bulleted, numbered, nested lists, to-dos                                        | yes                    | new                                 | yes        | new                         |
| Quotes                                                                          | yes                    | new                                 | yes        | new                         |
| Callouts, in all their forms                                                    | yes                    | new                                 | yes        | new                         |
| Toggles, in all their forms                                                     | yes                    | new                                 | yes        | new                         |
| Code, in all its forms                                                          | yes                    | new                                 | yes        | new                         |
| Marks, links, line breaks                                                       | yes                    | new                                 | yes        | new                         |
| Link chips, maths, page links, dates, people                                    | yes                    | new                                 | –          | –                           |
| Cards (table, image, equation, columns, tabs, database, contents)               | yes                    | new                                 | –          | –                           |
| Content of a newer version                                                      | yes, without a browser | no: today's browser cannot write it | –          | –                           |

"New" fixtures came with this file. The iPad cannot create maths, cards or unknown content, so those have none of its own;
nor can it set alignment or colour of a block. The mentions, dates, page links and link chips it makes are in `together.mentions`.

## Expected failures

`it.fails` with the wrong result written out: a cure, or another wrong result, turns the test red. "iPad's first" is the
order in which the browser was offline and the iPad's edit reached the server first. The README gives that window one round
trip while both are online; while a browser is offline it is as long as the browser stays offline.

| Test                                                                                            | The fault                                                                                                                                                                          | README entry                                                                      | Line it breaks                                          |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `FAULT:` in `together.moves` (3): a join; another type; indent and outdent                      | iPad's first: what one side typed into text the other side moved is lost.                                                                                                          | What remains, "The window"                                                        | 1                                                       |
| `FAULT:` in `together.formats` (6): another type, a list, a quote, a callout or a depth for several blocks | iPad's first: what the browser typed in lines the format writes anew is lost. In the line below, and where only a heading's level changes, it stays. | What remains, "The window" | 1 |
| `FAULT:` in `together.inline`: an atom or a line break deleted                                  | iPad's first: the same for what was typed after it, because the deletion makes the rest of the line anew.                                                                          | What remains, "The window"                                                        | 1                                                       |
| `FAULT:` in `together.mentions`: the iPad shows a chip as a link                                | iPad's first: the same for what the browser typed after the chip, because the text on both sides of it becomes one run.                                                            | What remains, "The window"                                                        | 1                                                       |
| `FAULT:` in `together.moves`: the browser moves a block past another                            | iPad's first: what the iPad typed into the block that ends below is lost, also when the browser moved the other one.                                                               | What remains, "A block the browser swaps with the one beside it"                  | 1                                                       |
| `FAULT:` in `together.moves`: the iPad moves a block past another                               | iPad's first: what the browser typed into the lines the iPad wrote anew is lost.                                                                                                   | What remains, "A block the iPad moves past the one beside it"                     | 1                                                       |
| `FAULT:` in `together.moves`: both sides move the same line                                     | iPad's first: a line both moved down shows twice. A list item both moved shows twice, and the item it passed is gone.                                                              | What remains, the same entry                                                      | 2, and in lists 1                                       |
| `FAULT:` in `together.toggles` (3): a toggle made or taken away on either side, or moved on the iPad | iPad's first: what the other side typed in the lines written anew is lost.                                                                                                    | What remains, "The window"                                                        | 1                                                       |
| `FAULT:` in `together.moves` (2): against a server without strict updates, the iPad only types  | The browser's first: what the iPad typed into text the browser joined, retyped, indented, outdented or swapped is lost.                                                            | What remains, "Typing sent into a node the server had deleted"                    | 1, with plain updates only                              |
| `FAULT:` in `together.moves` and `together.inline` (2): the same edit on both sides             | iPad's first: the text both sides moved shows twice.                                                                                                                               | What remains, "A browser that edits without reading"                              | 2                                                       |
| `FAULT:` in `together.inline` (4): the browser formats a line the iPad moves                    | Both orders: the browser's mark or check is lost.                                                                                                                                  | What remains, "Formatting"                                                        | 1, for formatting                                       |
| `FAULT:` in `together.ranges` (2): the iPad deletes, types over or pastes over four blocks      | Both orders: what the browser typed in a middle line goes with it (decided). iPad's first: the same for the last line, whose rest moves up.                                        | Not yet supported, "What someone else types in a paragraph that a deletion …"     | 1                                                       |
| `FAULT:` in `together.ranges`: the iPad pastes words that end like the text they replace        | The browser's first: what the browser typed in a middle line stays, in the middle of a pasted word.                                                                                | Not yet supported, "What someone else types in a paragraph that a deletion …"     | None: no text is lost                                   |
| `FAULT:` in `together.ranges`: a deletion from one list, quote or callout into the next         | iPad's first: what the browser typed in a line after the range, which joins the first list, is lost.                                                                               | Not yet supported, the same                                                       | 1                                                       |
| `FAULT:` in `together.inline` (2): the iPad formats a line the browser moves                    | Both orders: the iPad's bold, link or check is lost, and nothing says so.                                                                                                          | Not yet supported, "The iPad's formatting is lost when a browser moves its line"  | 1, for formatting                                       |
| `FAULT:` in `together.comments` (4)                                                             | Both orders, and on either side alone: the comment covers nothing any more.                                                                                                        | Not yet supported, "A comment loses its passage when its line is moved"           | The comment anchor, on both                             |
| `FAULT:` in `together.links` (2): the iPad takes off a link stored without all its attributes   | Both orders: the link is back; after a single key the rest of the line is linked too.                                                                                              | Known faults, "The iPad takes a link off that an earlier server wrote"            | 1, for formatting                                       |
| `FAULT:` in `together.links` (2): one side changes the address, the other takes the link off    | Both orders: the rest of the line is linked to the old address.                                                                                                                    | Known faults, "One side changes a link's address"                                 | None: no text is lost, the rest of the line gets a link |
| `FAULT:` in `together.moves` (2): no empty line is left                                         | The browser's first: an empty line stays beside the text.                                                                                                                          | Known faults, "The iPad and a browser give the same block the same type"          | None: a stray empty line                                |
| `families.web` "today's web opens the iPad's result without changing it"                        | Today's web deletes unknown content when it opens the page.                                                                                                                        | Known faults                                                                      | 4, on the web                                           |
| `faults` "Backspace-join in one browser keeps what another browser typed" (control)             | A join in one browser loses what another browser typed in the line.                                                                                                                | Known faults                                                                      | 1, between two browsers                                 |
| `faults` "Enter in the browser before a commented passage" (control)                            | The browser's Enter takes the passage from the comment.                                                                                                                            | What remains, "Comments on the moved half"                                        | The comment anchor, on the web                          |
| `faults` "Enter in the browser keeps the iPad's committed, unsent typing" (2)                   | The typing stays in the first line when its line moved to the second.                                                                                                              | Known differences from the web, decided                                           | None: only the place differs                            |
| `parity` "a paragraph between two bulleted lists made a bullet joins both"                      | The iPad joins only the list above.                                                                                                                                                | What remains                                                                      | None: the lists look different, the text is kept        |

## Known differences a test states

Ordinary tests: they say what each side does, and turn red when that changes. Each is in the README under "Known differences
from the web".

| Test                                                                    | What happens                                                                                                                                            | README entry                                                                  |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `parity` "known difference ... Backspace" (2)                           | Backspace at the start of a quote's later line, and of the paragraph after a quote, does one thing on the iPad and another on the web. No text is lost. | "Backspace beside a quote": **the owner still has to decide which is wanted** |
| `parity` "known difference ... Divider" (1)                             | Divider on an empty line of a quote goes below the whole quote on the iPad, and in the place of the line on the web. No text is lost.                   | "Divider in the block type menu"                                              |
| `parity` "known difference ... Code" (1)                                | Code of several lines made a line of text keeps newline characters on the web and gets line breaks on the iPad. The two look the same.                  | "Code"                                                                        |
| `together.moves` "known difference" (2, both orders)                    | What the iPad types in a list item the browser swaps with another stands once, at the start of the other item's text.                                   | "Typing in a list item the browser moves"                                     |
| `together.moves` "both sides move the same line" (the browser's first)  | A list item both sides moved is back where it was, with every word there once.                                                                          | "Both sides move the same list item"                                          |
| `online` "known difference" (2: the case, and a list the browser wrote) | The browser writes default attributes that content stored through the API lacks, and the iPad's undo is refused.                                        | "Missing default attributes"                                                  |

## Not yet claimed by any pull request

**No pull request merged up to 25 December 2026 cures any of the faults above:** every pin still fails as it did before.
Of those the table names, 91, 92, 100 and 102 are on `main`; 106 was closed without a merge. Whoever changes the move
tracker or the sender runs `test:mixed`, and a pin that turns red says which fault changed.

| Fault                                                                                                    | Pins                             | Where a cure would have to be                                                                                                                | The nearest pull request, and why it is not this                                                                                                                    |
| -------------------------------------------------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typing in text the other side moved is lost: joins, types, depth, a swap or a move, an atom deleted (iPad's first) | 6                                | iPad: the move tracker, for typing and moves the server already has                                                                          | 102 brings a line back that the iPad joined, unsent, into one a browser deletes. 92 keeps such typing on a page that waits for text. Neither looks at what was sent |
| The iPad's typing alone, against a server without strict updates, in text the browser moved first        | 2                                | iPad: a read before each plain send that types in text the server holds, or an update of the server                                          | None: strict updates are the cure, and the app sends them where the server offers them                                                                              |
| Text both sides moved shows twice; in a list the other item goes (iPad's first)                          | 3                                | iPad: the move tracker, for a move the server already has                                                                                    | 106 shows such a line once when the page is opened again. There the iPad had read the browser's move before its own was sent                                        |
| The iPad's formatting is lost in a line the browser moves                                                | 2                                | iPad: the move tracker, for marks and attributes                                                                                             | 91 and 100 record what an edit wrote, for text alone                                                                                                                |
| The browser's formatting is lost in a line the iPad moves                                                | 4                                | iPad: the same                                                                                                                               | The same                                                                                                                                                            |
| A comment loses its passage when its line is moved                                                       | 4, and 1 for the browser's Enter | Server, iPad and web together: the README entry says what it takes                                                                           | None                                                                                                                                                                |
| A link stored before with fewer attributes cannot be taken off while a browser types in its line         | 2                                | Web: y-tiptap keeps the stored attributes of an unchanged mark. Or the server completes stored links once, which changes pages nobody edited | None                                                                                                                                                                |
| A link's address changed on one side and the link taken off on the other: the rest of the line is linked | 2                                | Yjs, or both editors: each ends a changed link itself                                                                                        | None                                                                                                                                                                |
| A line with a mention or a line break in it that both sides join: the text stays, that unit goes         | None here                        | iPad: the move tracker, which carries text alone                                                                                             | 92 found it, pins it in `known-losses.test.ts` and leaves it uncured                                                                                  |
| An empty line beside text both sides moved                                                               | 2                                | iPad: a settle that takes the empty block along                                                                                              | 92, 100, 102 and 106 change when a copy goes, not the block it was in                                                                                               |
| Today's web deletes content of a newer version                                                           | 1                                | Web                                                                                                                                          | None                                                                                                                                                                |
| A join in one browser loses what another browser typed                                                   | 1                                | Web: it has no move tracker                                                                                                                  | None                                                                                                                                                                |
| A paragraph between two lists made a bullet joins only the list above                                    | 1                                | iPad: the model's `convertToList`                                                                                                            | None                                                                                                                                                                |

The two pins of the browser's Enter before the iPad's unsent typing need no cure: that behaviour is decided.

## What the tests leave open

- The iPad's caret while others type before it: its native view moves it, which `InputQueueTests.swift` holds. The browser's
  cursor is held here, in `cursor.mixed.mjs`, while another browser or the iPad types before it.
- A whole line deleted on one side while the other joins a line to it. The README and pull request 102 have tests of their
  own for it, without a browser.
- The same join on both sides of a line with an inline atom in it: a mention and a line break go, says pull request 92 (the
  list above); the others were not tried.
- Indent and outdent of an item that holds a heading, and a heading in a numbered item or a to-do.
- A swap in the browser by dragging a block, or of several selected blocks at once.
- The same type, list, quote, callout or depth for the same several blocks on both sides at once. For one block it is held
  above, with its faults.
- A code block the iPad moves, or a line it moves past one, while the browser types in either. Without a browser:
  `moves.test.ts`, and the walk of `random.test.ts`, where a second copy of the page types meanwhile.
- The same quote, callout or divider moved by both sides, and one line moved up by one side and down by the other. In the
  model's own tests, without a browser, two copies of a page move the same block the same way.
- Two people online with the iPad's edit arriving inside the one round trip between the browser's read and its send:
  the order is made with a browser that is offline.
- Everything the native view does but its queue of edits (one scenario of `together.ranges`): these tests drive the iPad's
  TypeScript, from the messages the view sends to the database file. Selection, the keyboard, autocorrection and the pasteboard need a device.

## Running

```sh
pnpm --filter @nibloft/mobile test:mixed                        # all of it
pnpm --filter @nibloft/mobile test:mixed together.moves         # one file
NIBLOFT_MIXED_FAMILY=tod,quo pnpm --filter @nibloft/mobile test:mixed together.text   # these families alone
```

The `together.*` scenarios put every family on one page to save time; `NIBLOFT_MIXED_FAMILY` (the names are the keys of
`FAMILIES` in `together.mjs`) runs some alone, to reduce a failure.

Every call of the harness to the browser, the server or the iPad's code has a limit and names itself when it passes
(`wait.mjs`, held by `waits`): "No answer within 60000 ms: the page helper "ready" in the browser". A test that stops
without such a message hangs outside the harness.

The iPad syncs by itself as the app does: at launch, when the connection returns, in the foreground and with a new access
token (`settle` runs what is due). `launched()` waits for the launch's sync alone, for a test that opens a page after it.
When a test moves the clock past the policy's deadline, the pages close as in the app, or, online, the next sync renews it.

The iPad's clock stands still unless a test moves it, with one exception: when the harness waits for a read that the
iPad holds back because its 10 requests a minute are used up, it moves the clock to where the next one is allowed. That
wait never ended before, and was a rare hang of the scenarios with two text nodes in `faults`.
