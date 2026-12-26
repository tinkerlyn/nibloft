import type { Plugin } from "vite";
import { completion, LOCALES } from "../../packages/shared/src/i18n/index.ts";

/**
 * Leaves every catalogue except English (the fallback) out of the app's code: a browser downloads its own language
 * only, as a file of its own (src/lib/i18n.ts). packages/shared imports them all, as the server and the iPad app need.
 * How much of each is translated, shown in the language menus, is counted here, since the menus no longer have the texts.
 */
export function oneLanguage(): Plugin {
  return {
    name: "nibloft-one-language",
    enforce: "pre",
    // Tests read all the catalogues at once.
    apply: (_config, { mode }) => mode !== "test",
    transform(code, id) {
      if (!id.split("?")[0]!.endsWith("/packages/shared/src/i18n/index.ts")) return;
      const others = LOCALES.filter((locale) => locale !== "en");
      for (const locale of others) {
        const line = `import { ${locale} } from "./${locale}.js";`;
        if (!code.includes(line)) this.error(`vite.languages.ts doesn't find the import of the catalogue "${locale}"`);
        code = code.replace(line, `const ${locale}: Catalogue = {};`);
      }
      const known = JSON.stringify(others.map((locale) => [locale, completion(locale)]));
      const counted = "const completions = new Map<Locale, number>(";
      if (!code.includes(counted)) this.error("vite.languages.ts doesn't find where the progress of the languages is kept");
      return { code: code.replace(counted, counted + known), map: null };
    },
  };
}
