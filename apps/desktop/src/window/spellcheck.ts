// macOS checks spelling with the system's own checker, in the system's languages. On Windows and Linux Chromium's
// checker starts with one language only, so the app gives it the person's preferred languages it has dictionaries for.

/** `preferred`: the system's languages ("fr-FR", "en-US"); `available`: Chromium's dictionaries ("fr", "en-US", "en-GB"). */
export function spellCheckerLanguages(preferred: readonly string[], available: readonly string[]): string[] {
  const picked: string[] = [];
  const baseOf = (tag: string) => tag.split("-")[0].toLowerCase();
  for (const language of preferred) {
    const exact = available.find((a) => a.toLowerCase() === language.toLowerCase());
    const base = baseOf(language);
    // "en" after "en-US" asks for English, which is there already.
    if (!exact && picked.some((p) => baseOf(p) === base)) continue;
    const match = exact ?? available.find((a) => a.toLowerCase() === base) ?? available.find((a) => a.toLowerCase().startsWith(`${base}-`));
    if (match && !picked.includes(match)) picked.push(match);
  }
  return picked;
}
