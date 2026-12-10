# Release Hermes runtime compatibility

The F02 gate runs the portable corpus under Node and in embedded Release Hermes bytecode on the iPad Air 11-inch (M4) simulator. The recorded run used iPadOS 26.5, Xcode 26.5 (17F42), Expo 58.1.2, React Native 0.88.2 and Hermes 260318099.0.5 (bytecode 99). The local comparison used Node 24.14.0 with ICU 78.2. The recorded run passed 128 parity cases and reported two facts. Node 22.23.5 (ICU 78.3) matched the same 128 Hermes values. The report keeps both observed values for each case.

| Area | Node | Release Hermes | Adapter or boundary |
| --- | --- | --- | --- |
| Links, URL-based Zod and URLSearchParams | Reference values for every input | Matched exactly for safe targets, normalized/parsed/display URLs, settings and plugin origins, homepage and issuer rules, and query handling. | Expo SDK 58's existing WHATWG URL and URLSearchParams. Keep the Expo runtime startup import before shared code. |
| Localized Zod errors | Built-in and catalogue errors in en, fr, de, es and it | Matched all five locale results. | Shared Zod error map. |
| Collation | Accent, case and numeric ordering | Matched in all five locales. | Native `Intl.Collator`. |
| Number formatting | Decimal ties round away from zero. Currency and percent use the requested locale. | Native decimal formatting rounded `12345.625` to `12345.62` at two fraction digits. The installed formatter matches the tested decimals, percentages and currencies, including negative ties. | FormatJS `NumberFormat` with locale data for the five app languages and British English. |
| Plural rules | Five locale cardinal categories and catalogue output | Native `Intl.PluralRules` was absent. The installed formatter matches including French, Spanish and Italian million categories. | FormatJS `PluralRules`, with `Locale` and `getCanonicalLocales` for locale negotiation. |
| Zoned dates and recurrence | Reference wall-clock parts, DST and month-end dates | Numeric parts and recurrence instants matched in Budapest and New York. Spanish date/time formatting displayed `8:13:59` where Node displayed `08:13:59`. | Native `DateTimeFormat`. Recurrence reads numerical parts. Display uses the platform's locale data. |
| Week start and task repetition | Instance week preference, locale/account date order, leap days and clamping | Matched the shared task and calendar behavior. | Week start follows the instance setting. Date order follows locale and account preference. |
| Formula and database views | Server formula goldens and view results | Matched formula parsing, evaluation, dates, text order, localized formatting, filtering, sorting, grouping and aggregation. | Shared implementation through `reuse/database`. |
| Annotation, drawing and surface | Shared shapes and seven stroke fixtures | Matched annotation validation, drawing sanitization and geometry, exact ink bytes, strict base64/UTF-8, fractional order keys and request validation. | Shared schemas and surface package. The ink fixture file also supplies the published `INK_FORMAT.md` vectors. |
| Yjs bytes and entropy | Web Crypto available, deterministic fixture bytes | Updates, state vectors and relative positions matched. Yjs document IDs and global `getRandomValues` work with `Math.random` disabled. | Existing Metro lib0 alias and startup `crypto.getRandomValues` use Expo Crypto's `SecRandomCopyBytes` path. |
| Language and encoding | Engine corpus passes | Matched UTF-8 round trips, surrogate replacement, decoder fatal/BOM behavior, `Array.at`, `Object.hasOwn`, NFC normalization, Unicode property escapes, `BigInt`, stable sorting and API ISO date parsing. | Hermes built-ins. The surface codec retains its own UTF-8 validation. |
| Structured cloning | `structuredClone` preserves the tested Map and typed array. | Matched the tested values. | Expo installs `@ungap/structured-clone`. Expo documents that transfer is unavailable. [Expo structuredClone](https://docs.expo.dev/versions/latest/sdk/expo/#structuredclone) |
| Other Intl constructors | `RelativeTimeFormat`, `ListFormat` and `Segmenter` available | All three absent. | The reused packages have no call sites for these constructors. |

Number output comparisons allow narrow/nonbreaking spaces to differ from ordinary spaces. The link, Zod, wire-byte and numeric wall-clock checks retain exact comparisons. The DST cases fix the current shared algorithm's results in both runtimes, including its zone-dependent choice at overlaps. Hardware still needs to confirm the same behavior in a signed embedded build on the minimum supported iPadOS, locale and time zone changes at the app's account boundary, and any PencilKit round trip against the canonical ink bytes when its Swift encoder lands. The simulator tests do not establish device file protection across locking or reboot.

Runtime references include React Native's [Hermes guide](https://reactnative.dev/docs/hermes), Hermes' [feature notes](https://github.com/meta/hermes/blob/static_h/doc/Features.md), Expo's [runtime globals](https://docs.expo.dev/versions/latest/sdk/expo/#wintercg-apis) and [Crypto API](https://docs.expo.dev/versions/latest/sdk/crypto/#cryptogetrandomvaluestypedarray), and the [FormatJS React Native guide](https://formatjs.github.io/docs/guides/react-native-hermes/).

## Document model

Release Hermes 260318099.0.5 on the iPad Air 11-inch (M4) simulator with
iPadOS 26.5 matched Node 26.14.0 on all 391 document model cases and completed
534,647 protected-item checks. The merged runtime report covered 541 cases,
including 20 replica storage cases. It recorded 537 passes, four informational
facts and no failures. The earlier document model run also matched Node 22.23.5.

The corpus opens the web fixtures and projects them again during and after
remote delivery. Each read checks the encoded update, state vector and
transaction count. The edit matrix exercises every intent around protected
inline content and at list and quote depth. Three clients contribute the
model edit, collaborator typing and a delete-only update. Each of the six
merge orders checks full update bytes and protected item IDs and content.

Separate known text runs before and after an unknown-marked run stay editable.
The corpus checks where typing lands and that deletion across the mark refuses.
An unknown attribute makes a list, list item or quote opaque and hides its
descendant refs. The ancestor cases check editing on the clean replica and then
merging the attribute from a peer. They also check in-place edits when a
transaction listener adds the attribute after preflight. For an ambiguous
structural refusal, the matrix records the outcome of the same edit on a clean
fixture.

The scaled cases run 200 steps for each of 300 seeds (`3 + 7919 * i`, with
`i` from 0 to 299). Each seed chooses the inline content, list and quote depth,
opaque block placement and ancestor attributes separately, producing 226
distinct layouts in the recorded run. The cases check
the original client, clock and wire bytes of every protected item after each
step. A replica receives the updates every ten steps. The report includes
layout signatures, digests of the scaled updates and complete bytes for the
individual cases.

Text offsets count UTF-16 code units. Local offsets inside a surrogate pair
refuse with `invalid-range`. Offsets between a base character and combining
mark are valid and preserve the original code units. A raw remote Yjs edit
that splits a surrogate pair replaces the broken units with U+FFFD. The
corpus checks the resulting text, local relative selections and anchors.

Yjs assigns a random client ID if a remote update advances the receiver's
own client state. Reusing the fixture author's ID caused a byte mismatch in
the first parity run because the next edit was encoded with that random ID.
The corpus uses distinct deterministic IDs and checks them when every
document closes. The mixed-client case includes IDs below and at 2³¹ and
near 2³².

The model uses Hermes' `Object.hasOwn`, `Array.prototype.at` and standard
iterators. Yjs uses the existing UTF-8 and Expo entropy support. The model
requires no new startup polyfill. Both Metro graphs include the ProseMirror
model and portable lib0 SHA-256. The app graph reaches the model through the
read-only Document projection prototype, whose route and home row are
available in debug builds.

### Incremental projection and typing cost

The follow-up run matched Node 26.14.0 and embedded Release Hermes
260318099.0.5 on all 917 Document-model cases and 605,092 protected-item
checks per runtime. The portable incremental tests compare with a fresh
projection after 1,440 generated steps, check object identity and replay
list change sets. The focused cases cover web-kept atom and text identities, later headings in
list items, observer writes queued during
transaction cleanup, stale edit plans, subscriber exceptions, and sibling
permission and text protection changes.

The benchmark times a single-character insertion in the middle of a
5,000-paragraph Yjs document through `apply()` and the following `project()`.
Each run uses 15 warmup keystrokes and 40 measured keystrokes. The comparison
uses the original model measured from `49c5836` and the final incremental
model measured on the iPad Air 11-inch (M4) simulator.

| Runtime | Before p50 | After p50 | Before p95 | After p95 |
| --- | ---: | ---: | ---: | ---: |
| Node 26.14.0 | 46.14 ms | 1.55 ms | 55.37 ms | 4.60 ms |
| Release Hermes | 247.47 ms | 3.44 ms | 261.53 ms | 5.73 ms |

The [subscriber workloads](../../../packages/document-model/README.md#projection-cost)
also cover Enter at three root locations, an atom-free list-item split
inside a 5,000-root document, a keystroke in one 5,000-item list, and a
peer update touching 500 paragraphs.

## Run the corpus

```sh
pnpm --filter @nibloft/mobile test
pnpm --filter @nibloft/mobile ios:runtime-tests
```

Run `ios:prebuild` first on a clean checkout. Set `NIBLOFT_SIMULATOR_UDID` to select a specific iPad simulator. The second command runs the same cases in Vitest for its Node baseline, embeds a dedicated test entry in a Release simulator build, and launches with `--nibloft-smoke`. It reads the native result, compares it with Node and writes `.ios-build/runtime-result.json`. The iPad workflow uploads it with the smoke report. `ios:smoke` builds and launches the normal app with its own assertions. Metro verifies that the normal app has no portable test modules in its graph.

### Register a portable corpus

1. Add a `*.corpus.ts` in `test/runtime/` or export a portable corpus from the package that owns it. Import mobile workspace APIs through `src/reuse/`. Use deterministic data or reduce random observations to invariants. Avoid imports of Vitest, React Native and Node APIs in the corpus itself.
2. Call `defineCorpus("Package or area", (test, fact) => { … })`. `test(name, sample, expected)` checks a JSON-compatible sample against a golden value in both runtimes. Omit `expected` when comparing directly to the running Node baseline. Use `fact(name, sample)` for an intentional, documented difference. A thrown error always fails the case.
3. Spread the exported cases into `test/runtime/corpora.ts`. Both entry points consume that registry. Use the same fixtures as the owning package, as the surface corpus does.
