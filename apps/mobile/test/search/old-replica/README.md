# A replica written by older code

`upgrade.test.ts` opens a replica that the app's code wrote before the search index followed the web's search rule
(migration 402), and checks the upgrade: no table outside search changes, titles are found straight after opening
and bodies after the background rebuild.

The `.gz` files are that replica's account folder, one file each (`__` stands for a folder separator). They were
written by `write-old-replica.test.ts` with the code at commit `9ea5239945ee2459b02f806f00d2b69603a2a500` of `main`,
the last one before 402. Should migrations be released between that commit and 402, the test applies them first, then
402, and compares the tables before and after 402. The replica holds 25 pages, 18 downloaded Documents (one linking to a readable page, one to
a page the account cannot read), a queued command in the outbox, an unsent Document edit (its journal row in
`document_edits` and its bytes in `document_updates`), a held-back page in `document_heads` and an unsent capture.

To write it again, in a checkout of that commit with this folder copied in, from `apps/mobile`:

```sh
NIBLOFT_WRITE_OLD_REPLICA="$(mktemp -d)" npx vitest run test/search/old-replica/write-old-replica.test.ts
```

then copy the `.gz` files from that folder over the ones here. The writer is skipped unless that variable is set, and
it calls the indexing function with its signature at that commit.
