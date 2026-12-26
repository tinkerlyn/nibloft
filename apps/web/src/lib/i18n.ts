import { CATALOGUES, isLocale, matchLocale, setLocaleResolver, type Catalogue, type Locale } from "@nibloft/shared";

// The interface language: the signed-in user's choice, otherwise the browser's.
// The last one used is remembered so the loading screen already speaks it.
const STORAGE_KEY = "nibloft-locale";

function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    // Storage blocked: fall back to the browser's language.
  }
  return matchLocale(navigator.languages);
}

let locale: Locale = initialLocale();
setLocaleResolver(() => locale);
document.documentElement.lang = locale;

// English comes with the app, the others as files of their own (vite.languages.ts leaves them out of the app's code).
const FILES: Record<Exclude<Locale, "en">, () => Promise<Catalogue>> = {
  fr: () => import("../../../../packages/shared/src/i18n/fr").then((m) => m.fr),
  de: () => import("../../../../packages/shared/src/i18n/de").then((m) => m.de),
  es: () => import("../../../../packages/shared/src/i18n/es").then((m) => m.es),
  it: () => import("../../../../packages/shared/src/i18n/it").then((m) => m.it),
};
const loads = new Map<Locale, Promise<void>>();

/** A file that doesn't come must not keep anyone from signing in or starting the app. */
const LONGEST_WAIT_MS = 5_000;

/**
 * Gets a language's texts, to be waited for before anything is drawn in it. Never fails, nor waits for long: without
 * them the texts are shown in English until they come, and after a failure the next call tries again (each reading of
 * the session is one).
 */
export function loadLocale(next: Locale): Promise<void> {
  if (next === "en") return Promise.resolve();
  let load = loads.get(next);
  if (!load) {
    const texts = FILES[next]().then(
      (texts) => void (CATALOGUES[next] = texts),
      () => void loads.delete(next),
    );
    load = Promise.race([texts, new Promise<void>((resolve) => setTimeout(resolve, LONGEST_WAIT_MS))]);
    loads.set(next, load);
  }
  return load;
}

/** The texts of the language the app starts in: nothing is drawn before (main.tsx). */
export const startLocale = loadLocale(locale);

/** Switches to a language whose texts are there (loadLocale). */
export function applyLocale(next: Locale) {
  locale = next;
  document.documentElement.lang = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Not remembered: the next visit uses the browser's language until the user is known.
  }
}

let latest = 0;

/**
 * Switches the language of everything rendered from now on, once its texts are there (components must re-render to show
 * it). Of several choices in a row, the last one counts.
 */
export async function setLocale(next: Locale) {
  const mine = ++latest;
  await loadLocale(next);
  if (mine === latest) applyLocale(next);
}
