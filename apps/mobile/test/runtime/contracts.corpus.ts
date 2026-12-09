import { displayHref, linkHref, normalizeHref, safeHref, videoSource } from "../../src/reuse/content";
import { instanceSettingsInput, mobileIssuerSchema, pluginManifestSchema } from "../../src/reuse/contracts";
import { LOCALES, setLocaleResolver } from "../../src/reuse/i18n";
import { defineCorpus } from "./suite";

const plugin = { id: "sample", name: "Sample", version: "1" };
const originCases = [
  "https://EXAMPLE.com:443",
  "http://example.com",
  "wss://example.com",
  "HTTPS://example.org:8443/",
  "https://bücher.example",
  "https://xn--bcher-kva.example",
  "https://%65xample.com",
  "https://[::1]:443",
  "https://example.com%2Fpath",
  "https://example.com%5Cpath",
  "https://example.com%3A443",
  "https://example.com%40elsewhere.test",
  "https://name:pass@example.com",
  "https://example.com/path",
  "https://example.com:99999",
  "https://[::z]",
  "https://",
  "https://not a host",
  "javascript:alert(1)",
  "mailto:me@example.com",
  "ftp://example.com",
  "//example.com",
];

const hrefCases = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  " javascript:alert(1) ",
  "java\tscript:alert(1)",
  "java\nscript:alert(1)",
  "java\u0000script:alert(1)",
  "\u0000javascript:alert(1)",
  "data:text/html,test",
  "vbscript:msgbox(1)",
  "javascript%3aalert(1)",
  "javascript%3Aalert(1)",
  "%6Aavascript:alert(1)",
  "https%3A%2F%2Fexample.com",
  "//host",
  "///host",
  "/\\host",
  "\\\\host",
  "/%2Fhost",
  "/%5chost",
  "/%252fhost",
  "/api/page?x=1",
  "#anchor",
  "/local\npath",
  "https://exa\tmple.com",
  " https://example.com ",
  "hTtPs://bücher.example/p?q=a",
  "https://[::1]:443/foo",
  "https://user:pass@example.com\\@elsewhere.test",
  "https://%65xample.com",
  "https://a%2fb.test",
  "https://a%5cb.test",
  "https://a%3Ab.test",
  "https://",
  "example.com:8080/a",
  "mailto:a@example.com",
  "tel:+123",
  "me@example.com",
];

export const contractsCorpus = defineCorpus("URL and Zod", (test) => {
  for (const input of originCases) {
    test(`origins and homepage ${JSON.stringify(input)}`, () => {
      const settings = instanceSettingsInput.safeParse({ peertubeOrigins: [input] });
      const manifest = pluginManifestSchema.safeParse({ ...plugin, connectOrigins: [input] });
      const homepage = pluginManifestSchema.safeParse({ ...plugin, homepage: input });
      return {
        peertube: settings.data?.peertubeOrigins[0] ?? null,
        connect: manifest.data?.connectOrigins[0] ?? null,
        homepage: homepage.success,
        issuer: mobileIssuerSchema.safeParse(input).success,
      };
    });
  }

  for (const href of hrefCases) {
    test(`link target ${JSON.stringify(href)}`, () => [safeHref(href) ?? null, normalizeHref(href), linkHref(href), displayHref(href)]);
  }

  test(
    "URLSearchParams has live mutations, repeated values and form encoding",
    () => {
      const url = new URL("../video?k=1&k=2&v=a+b", "https://example.com/dir/page");
      const { searchParams } = url;
      const before = searchParams.getAll("k");
      searchParams.append("v", "é +");
      searchParams.set("k", "3");
      return [before, searchParams.getAll("v"), url.href, new URLSearchParams({ name: "a b+" }).toString()];
    },
    [["1", "2"], ["a b", "é +"], "https://example.com/video?k=3&v=a+b&v=%C3%A9+%2B", "name=a+b%2B"],
  );

  test("video provider query mapping", () => {
    const source = videoSource("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m5s");
    return source?.kind === "player" ? source.embedUrl : null;
  });

  for (const locale of LOCALES) {
    test(`localized Zod built-in and custom errors (${locale})`, () => {
      setLocaleResolver(() => locale);
      try {
        const result = pluginManifestSchema.safeParse({ ...plugin, id: "!", homepage: "not a URL", version: "" });
        if (result.success) throw new Error("Expected invalid manifest.");
        return result.error.issues.map(({ message }) => message);
      } finally {
        setLocaleResolver(() => "en");
      }
    });
  }
});
