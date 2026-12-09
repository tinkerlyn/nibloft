import { defineCorpus, fromHex, toHex } from "./suite";

export const engineCorpus = defineCorpus("Engine", (test, fact) => {
  test(
    "TextEncoder and TextDecoder handle Unicode, surrogate replacement and BOM",
    () => {
      const bytes = new TextEncoder().encode("é雪🖋\ud800");
      const bom = fromHex("efbbbf78");
      return [toHex(bytes), new TextDecoder().decode(bytes), new TextDecoder().decode(bom), new TextDecoder("utf-8", { ignoreBOM: true }).decode(bom)];
    },
    ["c3a9e99baaf09f968befbfbd", "é雪🖋�", "x", "\ufeffx"],
  );

  test(
    "TextDecoder rejects invalid UTF-8 in fatal mode",
    () => {
      const bytes = fromHex("c0af");
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return false;
      } catch (error) {
        return error instanceof TypeError;
      }
    },
    true,
  );

  test(
    "Array.at, Object.hasOwn, normalization, Unicode properties and BigInt",
    () => [
      [1, 2, 3].at(-1) ?? null,
      Object.hasOwn(Object.create({ id: 1 }), "id"),
      Object.hasOwn({ id: null }, "id"),
      "e\u0301".normalize("NFC"),
      new RegExp("^[\\p{L}\\p{N}]+$", "u").test("雪é𝟟"),
      new RegExp("^\\p{Script=Greek}+$", "u").test("Ελληνικά"),
      (BigInt("9007199254740993") + 1n).toString(),
    ],
    [3, false, true, "é", true, true, "9007199254740994"],
  );

  test(
    "Array.sort is stable with many items and ties",
    () => {
      const items = Array.from({ length: 60 }, (_, i) => ({ i, key: i % 3 }));
      return items.sort((a, b) => a.key - b.key).map(({ i }) => i);
    },
    [0, 1, 2].flatMap((key) => Array.from({ length: 20 }, (_, i) => key + i * 3)),
  );

  test(
    "API ISO day and offset variants",
    () => [
      ...["2026-03-08", "2026-03-08T12:34:56Z", "2026-03-08T12:34:56.789Z", "2026-03-08T12:34:56+01:30"].map((s) => new Date(s).toISOString()),
      ...["2026-03-08T12:34", "2026-03-08T12:34:56.789"].map((s) => {
        const d = new Date(s);
        return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()];
      }),
    ],
    [
      "2026-03-08T00:00:00.000Z",
      "2026-03-08T12:34:56.000Z",
      "2026-03-08T12:34:56.789Z",
      "2026-03-08T11:04:56.000Z",
      [2026, 3, 8, 12, 34, 0, 0],
      [2026, 3, 8, 12, 34, 56, 789],
    ],
  );

  fact("structuredClone, RelativeTimeFormat, ListFormat and Segmenter availability", () => {
    const clone = typeof structuredClone === "function" ? structuredClone(new Map([["key", new Uint8Array([5])]])) : null;
    return {
      structuredClone: clone?.get("key")?.[0] ?? null,
      relativeTimeFormat: typeof Intl.RelativeTimeFormat,
      listFormat: typeof (Intl as unknown as Record<string, unknown>).ListFormat,
      segmenter: typeof (Intl as unknown as Record<string, unknown>).Segmenter,
    };
  });
});
