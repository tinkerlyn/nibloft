# Live rooms

While a Document or a database row is on screen, in the native editor or the read view, the iPad is in the page's live
room, the one browsers edit in. It learns there that someone else changed the page and who is there, and tells the others
who is on the iPad and where they type. The server's side is described in
[`apps/server/src/mobile/documents/README.md`](../../../../server/src/mobile/documents/README.md), "Live reads and presence".

**The room brings no text.** Every frame that changes the page only asks for a read (`LiveTarget.read`), and the text comes by
the path every read takes: the session's snapshot difference in the editor, the downloaded body in the read view. That path
keeps what the iPad typed, mends what crosses it and knows a restore; a second one beside it would have to do all of that
again. The cost is the time to the next read, at most about 7 seconds while others type without a pause and a fraction of a
second after a quiet time ([the editor's README](../edit/README.md#the-session-as-built), "Live reads").

## The parts

| File             | What it does                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `rooms.ts`       | One account's rooms, a page each. `DocumentEditing` owns them, so they end with the account's editing sessions.                   |
| `room.ts`        | One room: when it connects, what it sends, and what follows when a connection ends (`closeAction`, the server's table).           |
| `protocol.ts`    | The frames, written and read by hand: the few a device needs, without the provider library.                                       |
| `presence.ts`    | The others in the room, and the colour a person has everywhere.                                                                   |
| `caret.ts`       | The native selection as the position browsers draw a caret at.                                                                    |
| `access.ts`      | Whether the replica lets this iPad be in the room at all.                                                                         |
| `LivePeople.tsx` | The badges above the page, and the room of a page in the read view.                                                               |

The socket is `ConnectionClient.openSocket`, over the native module's
([`modules/connection-keychain`](../../../modules/connection-keychain/README.md), "Sockets").

## When it connects

A room opens a connection while all of this holds, and closes it as soon as one of these ends:

- the server advertises `liveRead` and `livePath`, the account is online, and the app is not in the background;
- the page's text is on screen;
- the replica may show the page: the catalog lists it as readable, no recovery or restore is pending, its edits are not
  locked or held while access is checked, and the time it may be shown without the server has not run out.

Access is read from the replica before every connection, after every commit to a table that can change it, and every 15
seconds. The server allows four rooms a device; a fifth page waits for a free place and is read by polling until then. A page
whose connection is down is read by polling as well, so nothing depends on the room.

A connection that ends is opened again after 1 second, then after twice as long each time, up to a minute, or as the server's
close code says: with a renewed token, after the catalog was read again, after a minute, or not at all until the page is opened
again or the app or the connection returns.

## What others learn

The person's name and the colour the web app gives them, from when the server has admitted the connection and loaded the
room; and, only while the person can edit the page and its text has the keyboard's focus, their caret or selection, at most
five times a second. In the read view there is no caret. The caret follows typing once the server has the text it stands on;
until then it stays where it was, as a position in text a browser lacks shows nothing.

The server drops a device's name and caret with its connection, so both leave the others' screens when the app goes to the
background, the page closes, the person signs out or access ends.

Others' names are kept in memory only, for as long as the connection, and over a reconnect of up to 5 seconds. Nothing they
send is trusted beyond a name, cut to 200 characters, and a plain colour.

## Not here

- Carets of others inside the iPad's text.
- Typing that shows letter by letter: that needs text from the room's frames.

## Tests

- `test/document/live/frames.test.ts`, `room.test.ts`, `access.test.ts`, `reader.test.tsx`: the parts, with stand-in sockets
  and a clock the test moves. `test/document/edit/live-reads.test.ts`: the pace of the reads and the request budget.
- `test/document/live/live.real-server.test.mjs`: the client against the real server over Node's `ws`, with every way the
  server ends a connection that it can be made to use.
- `test/document/mixed/live.mixed.mjs`: with a real browser. `MIXED_LIVE=1 pnpm test:mixed` runs every scenario of the
  harness with live rooms on.
