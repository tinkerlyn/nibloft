import { LOCALES, tIn } from "../../src/reuse/i18n";
import { expect, it } from "vitest";

/** What Discard's question must say, in every language, when the iPad's stored copy of the page goes with the edits. */
const OFFLINE = { en: "Offline", de: "Offline", es: "Sin conexión", fr: "Hors ligne", it: "Offline" };
const SENDING_BACK = { en: "sending back", de: "zurücksendet", es: "reenviando", fr: "renvoyer", it: "reinviando" };

it.each(LOCALES)("says that the page cannot be read offline, and not that only text on its way back goes (%s)", (locale) => {
  const sentence = tIn(locale, "mobileDocumentEditor.confirmDiscardServer");
  expect(sentence).toContain(OFFLINE[locale as keyof typeof OFFLINE]);
  expect(sentence).not.toContain(SENDING_BACK[locale as keyof typeof SENDING_BACK]);
});
