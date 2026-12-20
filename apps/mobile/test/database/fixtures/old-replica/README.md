# Old replica fixture

An iPad replica with three kinds of unsent work and the server it was talking to, both saved by the app from before
files could be added to a database file cell (migration 503). The commit it was made from is in `COMMIT`.

Offline, that app queued a cell edit (a number in a database row), an edit of a Document and a File page (a PDF).
`../../old-replica.real-server.test.mjs` opens the replica with the current app and checks the upgrade: every table and
row the older app wrote is unchanged, and 503 adds only its empty table, its index and trigger, and its record. Then it
sends the queue to the saved server and checks that the cell edit, the Document update and the File page each go out
once and arrive.

- `server.sqlite.gz`: the server database (test accounts only, made with the server test helpers' secret).
- `replica/`: the replica directory; `*.sqlite.gz` files are unpacked by the test.
- `fixture.json`: the time it was made, the device's sign-in token for that server, the ids involved and the queued rows.
- `inject-connection.mjs`: a stand-in for the app's connection that sends requests to the in-process server with the
  device's token. The maker and the test both use it.

To make it again from another commit: check that commit out somewhere, install its dependencies
(`pnpm install --frozen-lockfile`), then run `./make.sh <that checkout>` from this directory.
