import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { refreshCoverManifests } from "../../src/downloads/covers";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { generation, identity } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});

async function device() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-cover-manifests-"));
  roots.push(root);
  // A bare replica: no download queue runs here, so only the function under test marks pages.
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  const f = { replica, close: () => replica.close() };
  /** A downloaded page whose saved cover is `cover`, holding the attachments in `assets`. */
  const page = (id: string, cover: unknown, assets: string[] = [], options: { due?: number; manifest?: number; revisionGeneration?: string } = {}) =>
    f.replica.write(function* (tx) {
      yield* tx.run(
        { table: "download_pages", key: id },
        "INSERT INTO download_pages(page_id, kind, generation, version, body, bytes, manifest, manifest_due) VALUES (?, 'document', ?, '1', x'', 0, ?, ?)",
        [id, generation, options.manifest ?? 1, options.due ?? 0],
      );
      for (const asset of assets) {
        yield* tx.run({ table: "download_assets", key: id }, "INSERT INTO download_assets(page_id, asset_id, size, verified) VALUES (?, ?, 1, 1)", [id, asset]);
      }
      const observation = {
        session: "s",
        generation: options.revisionGeneration ?? generation,
        target: { id, fields: { cover: { value: { cover }, revision: "r" } } },
      };
      yield* tx.run({ table: "sidebar_revisions", key: id }, "INSERT INTO sidebar_revisions(page_id, session, generation, observation) VALUES (?, 's', ?, ?)", [
        id,
        options.revisionGeneration ?? generation,
        JSON.stringify(observation),
      ]);
    });
  const due = async () =>
    (await f.replica.read<{ page_id: string }>("SELECT page_id FROM download_pages WHERE manifest_due = 1 ORDER BY page_id")).map(({ page_id }) => page_id);
  return { f, page, due };
}

it("asks again for the manifest of a downloaded page whose saved cover is an attachment it does not hold", async () => {
  const { f, page, due } = await device();
  await page("new", "/api/attachments/a1");
  await page("absolute", "https://nibloft.example/api/attachments/a2");
  await page("held", "/api/attachments/a3", ["a3"]);
  await page("replaced", "/api/attachments/a4", ["a3"]);
  await page("gradient", "gradient:ocean");
  await page("link", "https://example.org/sea.jpg");
  await page("removed", null);
  await page("older", "/api/attachments/a5", [], { revisionGeneration: "c".repeat(32) });
  const ids = ["new", "absolute", "held", "replaced", "gradient", "link", "removed", "older", "absent"];
  expect((await f.replica.write((tx) => refreshCoverManifests(tx, ids))).sort()).toEqual(["absolute", "new", "replaced"]);
  expect(await due()).toEqual(["absolute", "new", "replaced"]);
  await f.close();
});

it("leaves a page alone whose manifest is already due or was never fetched, and reports nothing to do", async () => {
  const { f, page, due } = await device();
  await page("waiting", "/api/attachments/a1", [], { due: 1 });
  await page("unlisted", "/api/attachments/a2", [], { manifest: 0 });
  expect(await f.replica.write((tx) => refreshCoverManifests(tx, ["waiting", "unlisted"]))).toEqual([]);
  expect(await due()).toEqual(["waiting"]);
  await f.close();
});
