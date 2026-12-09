// Install after Expo's runtime and before any module evaluates reused code.
import "expo";
import "@formatjs/intl-getcanonicallocales/polyfill.js";
import "@formatjs/intl-locale/polyfill.js";
import "@formatjs/intl-pluralrules/polyfill.js";
import "@formatjs/intl-pluralrules/locale-data/en.js";
import "@formatjs/intl-pluralrules/locale-data/fr.js";
import "@formatjs/intl-pluralrules/locale-data/de.js";
import "@formatjs/intl-pluralrules/locale-data/es.js";
import "@formatjs/intl-pluralrules/locale-data/it.js";
// iOS Hermes rounds midpoint values to even. FormatJS implements ECMA-402's halfExpand default.
import "@formatjs/intl-numberformat/polyfill.js";
import "@formatjs/intl-numberformat/locale-data/en.js";
import "@formatjs/intl-numberformat/locale-data/en-GB.js";
import "@formatjs/intl-numberformat/locale-data/fr.js";
import "@formatjs/intl-numberformat/locale-data/de.js";
import "@formatjs/intl-numberformat/locale-data/es.js";
import "@formatjs/intl-numberformat/locale-data/it.js";
import { getRandomValues } from "./lib0-webcrypto";

// expo-crypto uses SecRandomCopyBytes on iOS, including in Debug.
if (typeof globalThis.crypto?.getRandomValues !== "function") {
  const crypto = globalThis.crypto ?? {};
  Object.defineProperty(crypto, "getRandomValues", { value: getRandomValues, configurable: true, writable: true });
  if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: crypto, configurable: true, writable: true });
}
