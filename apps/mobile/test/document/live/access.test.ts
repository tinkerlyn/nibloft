import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { readLiveAccess } from "../../../src/document/live/access";
import { documentDeadlineGuard, holdDocumentEdits, releaseDocumentEdits } from "../../../src/policy/document-access";
import { generation, page } from "../../downloads/fixtures";
import { device, RESTORED } from "../edit/access-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.mock("../../../src/policy/document-access", async (original) => {
  const actual = await original<typeof import("../../../src/policy/document-access")>();
  return { ...actual, documentDeadlineGuard: vi.fn(actual.documentDeadlineGuard) };
});
vi.setConfig({ testTimeout: 20_000 });

it("lets a live room open only for a Document this iPad may show, with nothing locked or being checked", async () => {
  const d = await device([page("p"), { ...page("canvas"), pageType: "canvas" } as never, { ...page("table"), kind: "database" } as never]);
  const access = (id = "p") => d.replica.readSnapshot((tx) => readLiveAccess(tx, d.replica, id));
  expect(await access()).toEqual({ generation });
  expect([await access("canvas"), await access("table"), await access("unknown")]).toEqual([undefined, undefined, undefined]);

  // The page's edits are held while its access is checked again.
  await d.replica.write(function* (tx) {
    yield* holdDocumentEdits(tx, { pageId: "p" } as never, generation);
  });
  expect(await access()).toBeUndefined();
  await d.replica.write(function* (tx) {
    yield* releaseDocumentEdits(tx, "p");
  });
  expect(await access()).toEqual({ generation });

  // The time it may be shown without the server ran out.
  vi.mocked(documentDeadlineGuard).mockImplementationOnce(function* () {
    yield* [];
    return () => false;
  });
  expect(await access()).toBeUndefined();

  // The account's catalog is being read anew.
  await d.replica.write((tx) => tx.run({ table: "sync_catalog", key: "1" }, "UPDATE sync_catalog SET reset = 1"));
  expect(await access()).toBeUndefined();
  await d.publish([page("p")], { generation: RESTORED });
  expect(await access()).toEqual({ generation: RESTORED });

  // The page left the catalog: moved away, or taken from this person.
  await d.publish([]);
  expect(await access()).toBeUndefined();
});
