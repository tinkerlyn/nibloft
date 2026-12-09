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
