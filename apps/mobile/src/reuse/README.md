# Shared code in the iPad app

Import workspace APIs through these entry points. Add a named export when a new native caller needs one. `surface` exposes the package's public API because the package is already the headless Notebook and Whiteboard contract.

| Entry point | Origin and exports | Native callers |
| --- | --- | --- |
| `contracts` | `@nibloft/shared` page types, instance settings and plugin manifest schemas, server discovery, contract negotiation and their types | Server connection, sign-in, replica storage (R01), page shell |
| `database` | `@nibloft/shared` formula parsing, reference discovery, evaluation and result conversion, mobile database projection frames and ordering, view filtering/sorting/grouping, sub-items, calculations, date order and week preferences, recurrence and task repetition | Offline database replica and evaluation (D01/D02), database views, date and task editors |
| `presentation` | `@nibloft/shared/presentation` schema and types of the document that arranges the pages of a database's rows, and `arrangePage` (`@nibloft/shared/page-arrangement`), which evaluates it for a row; the steps of the editor (`@nibloft/shared/arrange-page`) | Database replica and its presentation command, the page of a row, "Customise page" |
| `activity` | `@nibloft/shared/activity` sentences, values and filters of an item's activity list, and the schema of the server's answer | The activity on the page of a row |
| `content` | `@nibloft/shared` annotation input and File quotes, the reader's text anchors (`textAnchorFromSelection`, shared with the browser's `readSelection`), legacy drawing sanitization/geometry, link target rules and video source mapping | Document renderer, File reader and PencilKit conversion (C05) |
| `i18n` | `@nibloft/shared` locale resolver, translation functions and Intl formatters. Loading the shared barrel also installs its localized Zod error map. | App shell, validation and account preferences |
| `personal` | `@nibloft/shared` personal replica and command schemas, comment types and mention text, and the text of a formatted comment (`@nibloft/shared/comment-format`) | Personal replica and page discussion |
| `notices` | `@nibloft/shared` kinds, lists, sentences and state of a notice, the choices of "Remind me later", the notice commands, and who watches a page | The inbox and the bell |
| `rowRights` | `@nibloft/shared` rules for what somebody may do with the rows of a database, for whom a row can say more than the database | Views, item pages and the queue for people with one project of a database (C28.10) |
| `sharing` | `@nibloft/shared` page roles, page and group grant contracts, guest invitation validation | Private page sharing (A05a) |
| `sidebar` | `@nibloft/shared` sidebar keys, space permissions and page-type rules shared with the web | Sidebar layout and row menus (R03), the Document editor's "@" list |
| `fileImport` | `@nibloft/shared` supported document extensions and file-job types | File import (A06a) |
| `storage` | `@nibloft/shared` types of the caller's own part of a team's storage and of storage refusal reasons | Storage figures and refusals in Space settings, imports and file uploads |
| `surface` | `@nibloft/surface` portable codec, geometry, base64, order and request/response contracts | Notebook and Whiteboard sync, storage and PencilKit conversion (C05, R01) |
| `capture` | `@nibloft/shared` capture input validation | Quick capture (R05) |
| `search` | `@nibloft/shared` search result contracts, the search rule shared with `/api/search` (FTS5 query, tokenizer, BM25 weights, extract) the document text it indexes (`prosemirrorToText`) and folded case and accents (`normalizeSearchText`) | Offline search (R05), the Document editor's "@" list |
| `icons` | `@nibloft/shared` emoji groups, search with folded case and accents, random choice, recent icons, custom icon references and the device custom icon library | Icon picker, custom icon cache |
| `pageLinks` | `@nibloft/shared` web links and page links of a page: the answers' schemas, the link commands, limits, and how an address is read and shown | The section "Links" of a page and of an item, "Linked from" |
| `manyRows` | `@nibloft/shared` the command that gives many rows the same values, its limits, and which columns and options it offers | Selecting rows in a table, list or board, and the bar for them |
| `document` | Reserved for `@nibloft/document-model` | Native Document binding (C04) |

When `@nibloft/document-model` lands on `main`, add `"@nibloft/document-model": "workspace:*"` to the mobile dependencies and replace `export {}` in `document.ts` with `export * from "@nibloft/document-model"`. Register the model's portable corpus and run `ios:runtime-tests`. Metro needs the same raw TypeScript `.js` fallback as shared only if that package uses `.js` specifiers in its TypeScript source.

The ESLint config checks direct imports, re-exports, literal dynamic imports, `require()` and import types outside this directory. A package's JSON test fixtures can be shared directly. The embedded bundle checks guard a different boundary. Metro rejects Node built-in requests, including `node:` names that Expo could otherwise shim. The post-build graph rejects both web and server application sources and these package groups.

- `react-native-webview` and `@expo/dom-webview` host web content.
- `react-dom`, `react-native-web`, `prosemirror-view`, `@tiptap/react`, `jsdom`, `happy-dom`, `dompurify`, `pdfjs-dist` and `y-indexeddb` require browser rendering, DOM APIs or browser persistence.
- `better-sqlite3`, `sharp`, `postgres` and `undici` use Node networking, binary bindings or server transports.
- `isomorphic-webcrypto` would bring in lib0's legacy React Native entry. Use the existing Expo Crypto shim.

The graph also checks for one React, React Native and Yjs package root, one Yjs runtime entry and the native lib0 shim. The production entry excludes the portable runtime test graph. [Runtime compatibility and corpus registration](../../docs/runtime-compatibility.md)

The import CSV preview adapts the parser, column matching and type inference from `apps/server/src/import.ts` and `apps/server/src/databases.ts`. The real-server fixtures compare that preview with the browser importer.

The board's default column property in `src/database/model/board.ts` adapts `boardGroupProp` from `apps/web/src/database/BoardView.tsx`. Its card moves, column order and new-card values use the shared `moveInput`, `moveGroup` and `newRowValues`.

The calendar view in `src/database/model/calendar.ts` and `src/database/calendar/` adapts `useDays`, `timeOf`, `placeRow` and `moveDate` from `apps/web/src/database/Calendar.tsx`. It places rows and moves them with the shared `calendarDateProp`, `rowDays`, `shiftDate` and `daysBetween`.

The timeline view in `src/database/timeline/` adapts `TimelineView` and `useDependencyArrows` from `apps/web/src/database/TimelineView.tsx`. Its rules (scales, stepping, the date a moved bar saves, the bar drawn while dragging, the labelled days and the dependency arrows) moved into the shared `packages/shared/src/timeline.ts`, which the web timeline now uses too. Sub-items and dependencies come from the shared `subItemProps`, `subItemsOf` and `dependencyProps`.

The icon picker in `src/icons/` uses the web picker's rules, which moved into the shared `packages/shared/src/emoji.ts`: the groups offered and their order, the search, the random choice and the sixteen recent icons. Both apps load emojibase-data's `compact.json` in the interface language.
