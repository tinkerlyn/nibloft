import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { MOBILE_CATALOG_FINGERPRINT_VERSION, mobileCatalogEntrySchema, mobileCatalogFingerprintInput, type MobileCatalogEntry } from "@nibloft/shared";
import { expect, it } from "vitest";

const { fingerprintVersion, vectors } = JSON.parse(readFileSync(new URL("./fixtures/mobile-changes-fingerprint-v1.json", import.meta.url), "utf8")) as {
  fingerprintVersion: number;
  vectors: { name: string; entry: MobileCatalogEntry; encodedUtf8Hex: string; sha256: string }[];
};

it("matches the language-neutral fingerprint vectors regardless of JSON key order or slash escaping", () => {
  expect(fingerprintVersion).toBe(MOBILE_CATALOG_FINGERPRINT_VERSION);
  for (const { name, entry, encodedUtf8Hex, sha256 } of vectors) {
    const reversedKeys = Object.fromEntries(Object.entries(entry).reverse());
    const fromEscapedJson = JSON.parse(JSON.stringify(reversedKeys).replaceAll("/", "\\/"));
    const encoded = mobileCatalogFingerprintInput(mobileCatalogEntrySchema.parse(fromEscapedJson));
    expect(Buffer.from(encoded).toString("hex"), name).toBe(encodedUtf8Hex);
    expect(hash("sha256", encoded), name).toBe(sha256);
  }
  const page = vectors[0]!.entry as Extract<MobileCatalogEntry, { type: "page" }>;
  expect(mobileCatalogFingerprintInput({ ...page, title: page.title.normalize("NFC") })).not.toBe(mobileCatalogFingerprintInput(page));
});

it("includes every frame field and nested page field in the fingerprint", () => {
  function change(value: unknown): unknown {
    if (value === null) return "";
    if (typeof value === "boolean") return !value;
    if (typeof value === "number") return value + 1;
    if (typeof value === "string") return value + "_";
    if (Array.isArray(value)) return [...value, "tasks"];
    return null;
  }

  // With the field that only the frame of a part of a database has.
  const latest = new Map(vectors.map(({ entry }) => [entry.type, entry.type === "page" ? { ...entry, partial: true as const } : entry]));
  for (const variant of mobileCatalogEntrySchema.options) {
    const entry = latest.get(variant.shape.type.value)!;
    expect(Object.keys(entry).sort()).toEqual(Object.keys(variant.shape).sort());
    const initial = mobileCatalogFingerprintInput(entry);
    for (const [key, value] of Object.entries(entry)) {
      expect(mobileCatalogFingerprintInput({ ...entry, [key]: change(value) } as MobileCatalogEntry), key).not.toBe(initial);
    }
    if ("tree" in variant.shape && entry.type === "page") {
      for (const field of ["tree", "library"] as const) {
        const nested = entry[field]!;
        expect(Object.keys(nested).sort()).toEqual(Object.keys(variant.shape[field].unwrap().shape).sort());
        for (const [key, value] of Object.entries(nested)) {
          const updated = { ...entry, [field]: { ...nested, [key]: change(value) } };
          expect(mobileCatalogFingerprintInput(updated), `${field}.${key}`).not.toBe(initial);
        }
      }
    }
  }
});
