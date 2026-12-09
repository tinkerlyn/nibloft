import { LOCALES, collator, dateTimeFormat, intlLocale, numberFormat, tIn } from "../../src/reuse/i18n";
import { defineCorpus } from "./suite";

export const presentationSpaces = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");

export const intlCorpus = defineCorpus("Intl", (test, fact) => {
  for (const locale of LOCALES) {
    const tag = intlLocale(locale);
    test(
      `${locale} collation (accent, case, numeric)`,
      () => {
        const base = collator({ numeric: true, sensitivity: "base" }, tag);
        const variant = collator({ sensitivity: "variant", caseFirst: "upper" }, tag);
        return [["é2", "e10", "a5", "É1", "e2"].sort(base.compare), Math.sign(variant.compare("E", "e")), Math.sign(variant.compare("e", "é"))];
      },
      [["a5", "É1", "é2", "e2", "e10"], -1, -1],
    );

    test(`${locale} decimal, percent and currency`, () =>
      [
        numberFormat({ maximumFractionDigits: 2 }, tag).format(12345.625),
        numberFormat({ style: "percent", maximumFractionDigits: 1 }, tag).format(0.127),
        numberFormat({ style: "currency", currency: "EUR" }, tag).format(9876.5),
        numberFormat({ style: "decimal", useGrouping: false, maximumFractionDigits: 2 }, tag).format(-123.5),
      ].map(presentationSpaces));

    test(
      `${locale} time zone and date part values`,
      () => {
        const at = new Date("2026-03-08T07:13:59Z");
        return ["Europe/Budapest", "America/New_York"].map((timeZone) => {
          const format = dateTimeFormat(
            { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" },
            tag,
          );
          const parts = format.formatToParts(at).filter(({ type }) => type !== "literal");
          return Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
        });
      },
      [
        { year: 2026, month: 3, day: 8, hour: 8, minute: 13, second: 59 },
        { year: 2026, month: 3, day: 8, hour: 3, minute: 13, second: 59 },
      ],
    );

    test(`${locale} cardinal plural rules and catalogue interpolation`, () => {
      const rules = new Intl.PluralRules(tag);
      return [
        [0, 1, 2, 1.2, 1000000].map((n) => rules.select(n)),
        [0, 1, 2, 1234].map((count) => presentationSpaces(tIn(locale, "backlinks.title", { count }))),
      ];
    });
  }

  test(
    "ties round away from zero in decimal, percentage and currency",
    () => [
      new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(-1.125),
      new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 0 }).format(0.125),
      new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(1.125),
    ],
    ["-1.13", "13%", "$1.13"],
  );

  fact("Spanish formatted date/time hour padding", () => {
    const format = dateTimeFormat(
      {
        timeZone: "Europe/Budapest",
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      },
      "es-ES",
    );
    return format.format(new Date("2026-03-08T07:13:59Z"));
  });
});
