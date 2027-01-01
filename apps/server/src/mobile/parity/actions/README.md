# iPad actions

Use a device access token. Discovery advertises this contract under `operations.actions`. Submit actions to `POST /api/mobile/v1/commands` and use the [command core](../../commands/README.md) rules for IDs, dependencies, receipts and restore resets.

## Load a definition

Call `GET /api/mobile/v1/actions/revisions` with these query parameters.

| Kind | Other query parameters |
| --- | --- |
| `column` | `databaseId`, `propertyId`, `rowId` |
| `block` | `pageId`, `blockId` |
| `automation` | `databaseId`, `automationId` |

The response contains `incarnation`, `definition`, an opaque `revision` and `availability`. Keep the definition and revision together when displaying a button or form. The revision is tied to the source, device lineage and restore generation. Unrelated document edits preserve a block revision. Editing and then reverting a definition invalidates an earlier revision. An automation's revision covers its name, trigger and steps. Its enabled switch and the account assigned on resume can change without invalidating the revision. An account that is sent the button of a column without its steps gets a revision without them; an earlier form is accepted too.

`availability` describes the steps and destination automations at the time of the read. Property-change conditions that depend on the submitted values are treated as candidates. Steps run by an automation do not trigger another automation. The server checks the automations that actually match when applying the command. A destination automation changed after the read can cause an `online_only` refusal. Pause and resume are queueable regardless of step availability.

## Queue an action

Send an empty `base` object and put the observed revision in `payload.definitionRevision`. An applied outcome has an empty `target.fields` object and the action's result in `action`. Use `action.open` for an optional navigation destination and `action.created` for the pages and rows created by the action's steps. Pause and resume also return the new `target.revision` and `action.enabled`.

| Command | Other payload fields | Queueing |
| --- | --- | --- |
| `button.press` | `source` with the column or block query fields, press time in `now`, optional `form` answers by field ID | Queueable when its steps support it. |
| `form.submit` | Same payload as `button.press`. The source must have a form. | Queueable when its steps support it. Runs as the signed-in user. |
| `automation.run` | `databaseId`, `automationId`, optional `rowId` for a row trigger and optional press time in `now` | Queueable when its steps support it. The user who requested the run supplies its permissions and account variables. A manual run can run a paused automation. |
| `automation.pause` | `databaseId`, `automationId` | Queueable. Preserves the account used for future automatic runs. |
| `automation.resume` | `databaseId`, `automationId` | Queueable. A resume that enables the automation uses the caller for future automatic runs. |

Template copies run online through the web action. Copying a template can involve files outside the SQLite transaction. This applies to an explicit page template and to an add-row step with a default row template. A step after a webhook also runs online when it needs the webhook to succeed first. A series of webhooks at the end of the action can be queued. Delivery stops within that series if one fails.

Set `now` when the user presses the button, submits the form or requests the run. Buttons and forms require ISO 8601 with an explicit offset between `-14:00` and `+14:00`, including `Z` for UTC. A manual run also accepts a minute-only value in the server's time zone. The server accepts an instant from one minute before the command ID's UUIDv7 timestamp through its own application time. A missing or out-of-range instant uses the command ID's timestamp, capped at application time.

As on the web, buttons and forms use the device's wall clock for templates and relative dates, while formulas evaluate the bounded instant in the server's time zone. A fallback instant is rendered at the original device offset. Manual runs and triggered automations use the server's local time at the bounded instant.

The server resolves inputs, formulas, generated IDs, row subscriptions and outbound webhook bodies during the first transaction. A successful retry returns the saved result. Later steps see the writes made by earlier steps and their triggered automations. The device returns the row title after those automations run. The web normally returns the same title. If the browser's two-second automation wait expires before a rename, its reply can still contain the earlier title.

## Refusals

| Reason | Meaning |
| --- | --- |
| `definition_edited` | The definition changed since the device loaded it. |
| `definition_deleted` | The source is still visible, but its button, form or automation is gone. |
| `online_only` | The action includes a step that requires the online workflow. |
| `no_permission` | The account needs a current grant to the source and each write destination. This also covers sources the account can no longer resolve. |
| `locked` | A step tries to edit a locked target that the same web step would refuse. |
| `target_trashed` | A visible source or write destination is in the trash. |

An editor grant is required to manage or manually run an automation. Buttons and signed-in forms require the same read access to their source and edit access to their write destinations as on the web. The command checks these grants inside the write transaction. A refused command rolls back its changes and delivery intents. Refresh the definition and use a new command ID if the user chooses to try again.

Locks permit pressing buttons and submitting forms on a locked page or row. They also permit pause and resume on a locked database. Triggered automations run on a locked database, so manual runs do too. Each step still uses the web's write rules. A locked row cannot be edited, a locked database accepts new rows, and a child created below a locked page appears without a link in the parent's body.

## Revision writes and batch limits

The collaborative save handler and the stored-content editor in `collab.ts` both use `saveDocumentContent`. This covers live edits, content API writes, imports, history restores and edits made while no editor is connected. Demo page refreshes use the same writer. Home creation, demo seeding and template copies insert new page identities. They have no previous button revision to update. Applying a template to an existing page uses the stored-content editor or the collaborative save handler. A database restore changes the command generation.

The writer saves a compact map of button IDs to configuration hashes in the same transaction as the body. The body update clears the previous index through a keyed lookup. A legacy body without an index is read once to initialize the map. Saves without buttons skip both the comparison and index creation. A button removed and later added under the same ID gets a fresh revision.

Each command request can contain up to 50 commands and 256 KiB. Each button or automation definition has up to 20 steps. A row change may run multiple matching automations, with one level of triggering. Webhook delivery happens after commit. The batch shares one synchronous write transaction and has no separate execution deadline or per-action rate bucket. Device admission defaults to 300 requests per session per minute. The web button route has a limit of 60 requests per minute.

## Delivery and restore

Each action queues one S06 effect containing its pending deliveries. The server claims it once and uses its stable ID and step position for webhook idempotency keys. A terminal receipt confirms the database commit. Webhooks, live notifications, page links and body notifications follow from that commit. An automation's run history records a webhook delivery error.

S06 drops pending effects from generations older than the restored database. A restored row or page may therefore be present without its former webhook, notification or link having been delivered. A claimed effect can also stop partway through if the server exits. Retrying its command does not send those effects again. Refresh the catalog after a reset.
