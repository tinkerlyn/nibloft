# Old queue fixture

An iPad replica with four unsent commands and the server it was talking to, both saved by the app from before due
dates and assignees could be set from the iPad's Tasks screen. The commit it was made from is in `COMMIT`.

Offline, that app queued, in this order: a completion, a comment reply, an inbox action (marking a mention read) and
the completion of a repeating task. `old-queue.real-server.test.mjs` opens the replica with the current app and
checks that the queue is unchanged, then sends it to the saved server and checks that each command goes out once,
exactly as written and in order.

- `server.sqlite.gz`: the server database (test accounts only, made with the server test helpers' secret).
- `replica/`: the replica directory; `*.sqlite.gz` files are unpacked by the test.
- `fixture.json`: the time it was made, the device's sign-in token for that server, and the queued rows.

To make it again from another commit: check that commit out somewhere, install its dependencies
(`pnpm install --frozen-lockfile`), then run `./make.sh <that checkout>` from this directory.
