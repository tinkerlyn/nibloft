// The app speaks the languages of the web app, chosen from the system's language, English otherwise.

export const LANGUAGES = ["en", "fr", "de", "es", "it"] as const;
export type Language = (typeof LANGUAGES)[number];

/** "fr-CA" → "fr", "es-419" → "es", "pt-BR" → "en". */
export function pickLanguage(locale: string | undefined): Language {
  const code = (locale ?? "").toLowerCase().split(/[-_]/)[0];
  return (LANGUAGES as readonly string[]).includes(code) ? (code as Language) : "en";
}

/** Fills `{name}` placeholders. */
export function format(text: string, values: Record<string, string> = {}): string {
  return text.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}
