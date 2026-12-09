# Captured page-type wire fixtures

The [server drift test](../../../../server/test/mobile-page-type-fixtures.test.ts) injects requests into Fastify against a fresh in-memory SQLite database and temporary file store. Use the object under each named case as the server response (or the labeled request or response body). Extra wire fields are retained for drift checks.

| File | Cases |
| --- | --- |
| `capabilities.json` | All three optional types enabled and then disabled. Both replies advertise all implemented types and surface incarnation. |
| `records.json` | Same frame and descriptor by role for Document, File, Notebook, Whiteboard, an explicit future type and a known Notebook with schema version 2. Each has a page and a row. Row cases also carry the single-row projection. Structural database/block cases include the fallback descriptor. The guest has individual commenter shares on the page/row records and no ancestor or workspace grant. |
| `admission.json` | Version mismatch, read-only bearer, typed lock and admission errors, and a File that still reads after its creation switch is off. |
| `surfaces.json` | Notebook and board manifests, full and delta item pages including base64 strokes and tombstones, and operations with applied, replayed, conflict, rejected and skipped answers. Includes reset responses for too old, ahead, another epoch and continuation expiry. |
| `offline-creates.json` | An explicit-ID Notebook page and Whiteboard row, with the creation headers, initial answers, retries, manifests and create reservation errors. |
| `file-annotations.json` | The direct-share File row's info and original PDF bytes, a batch with ink and note creation, a revision conflict and deletion, full/delta reads and a stale PUT after tombstone expiry. Decode `original.base64` to reproduce the 652-byte original. |
| `file-creates.json` | Multipart File page/row creation, exact retries, changed-fingerprint and disabled-create refusals. The request object records headers, fields and PDF bytes separately. Send fields before the file part. |

Run these commands from the repository root.

```sh
pnpm --filter @nibloft/server test mobile-page-type-fixtures.test.ts
NIBLOFT_UPDATE_MOBILE_FIXTURES=1 pnpm --filter @nibloft/server test mobile-page-type-fixtures.test.ts
```

Install Poppler (`pdfinfo`) to capture and compare `file-creates.json`. The other cases use the real stored-File creation service with a staged PDF so their reads and annotation mutations run without Poppler. Future and missing-body cases seed storage states that current public creation endpoints cannot produce. Response checks compose the shipped input/field validators with local envelope readers where the packages export TypeScript interfaces only. The sync incarnation and valid timestamps are normalized. Random UUIDs are consistently mapped to placeholder UUIDs across the main capture. The multipart capture starts a separate alias map and instance. The continuation token is opaque and replaced with a fixed token-shaped placeholder after the real server has accepted it. Do not send fixture IDs or the placeholder to a deployed server.

For the Swift codec, use the canonical byte and geometry examples in [INK_FORMAT.md](../../../../../docs/INK_FORMAT.md) and the [golden stroke vectors](../../../../../packages/surface/test/fixtures/strokes.json). The [codec tests](../../../../../packages/surface/test/codec.test.ts) and [adversarial cases](../../../../../packages/surface/test/adversarial.test.ts) describe the encode/decode and invalid-input expectations. Notebook stroke bytes in `surfaces.json` also round-trip through the shipped codec. File ink in `file-annotations.json` uses portable annotation JSON.
