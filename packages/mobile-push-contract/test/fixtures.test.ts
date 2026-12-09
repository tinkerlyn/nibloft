import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildFixtures } from "./build-fixtures.js";

const files = { ed25519: "ed25519.json", messages: "messages.json", rejected: "rejected.json" } as const;
const path = (name: string) => new URL(`./fixtures/${name}`, import.meta.url);

describe("fixtures", () => {
  const built = buildFixtures();
  if (process.env.WRITE_FIXTURES) {
    for (const [key, name] of Object.entries(files)) writeFileSync(path(name), JSON.stringify(built[key as keyof typeof files], null, 2) + "\n");
  }

  it.each(Object.entries(files))("%s equals the generator output", (key, name) => {
    expect(JSON.parse(readFileSync(path(name), "utf8"))).toEqual(JSON.parse(JSON.stringify(built[key as keyof typeof files])));
  });
});
