import { expect, it, vi } from "vitest";
import { decodeCatalog } from "../../src/connection/catalog";
import { ConnectionError } from "../../src/connection/errors";
import type { WireResponse } from "../../src/connection/http";
import { discoverPlugins, pluginsForProfile, readPluginCatalog } from "../../src/plugins/fallback/catalog";
import { fallbackPageType } from "../../src/plugins/fallback/page";
import { canWritePluginCell, nativePlugin, plainPluginValue, propertyPlugin } from "../../src/plugins/registry";
import type { DatabaseProperty } from "../../src/reuse/database";

const rating: DatabaseProperty = { id: "rating", name: "Rating", type: "plugin", config: { plugin: { id: "rating", type: "stars" } }, position: 0 };
const map = { id: "map", name: "Map", enabled: true, blocks: [{ id: "map", defaultData: { private: "excluded" } }] };
const enabled = { id: "rating", name: "Ratings", enabled: true, blocks: [] };
const catalog = readPluginCatalog([map, enabled]);

it("routes registered types only and denies a native write unless the plugin is confirmed enabled", () => {
  expect(nativePlugin("timer")).toEqual({});
  expect(nativePlugin("map")).toBeUndefined();
  expect(propertyPlugin({ ...rating, type: "text" }, catalog)).toBeUndefined();
  const unsupported = { ...rating, config: { plugin: { id: "rating", type: "new_format" } } };
  expect(propertyPlugin(unsupported, catalog)?.cell).toBeUndefined();
  expect(canWritePluginCell(unsupported, "3", catalog)).toBe(false);
  expect(canWritePluginCell(rating, "3", catalog)).toBe(true);
  expect(canWritePluginCell(rating, "6", catalog)).toBe(false);
  expect(canWritePluginCell(rating, "3", undefined)).toBe(false);
  expect(
    canWritePluginCell(
      rating,
      "3",
      catalog?.filter(({ id }) => id !== "rating"),
    ),
  ).toBe(false);
  expect(canWritePluginCell(rating, "3", [{ ...enabled, enabled: false }])).toBe(false);
  expect(propertyPlugin({ ...rating, config: { plugin: { id: "map", type: "place" } } }, catalog)).toEqual({
    name: "Map",
    enabled: true,
    cell: undefined,
  });
  expect(propertyPlugin({ ...rating, config: { plugin: { id: "map", type: "place" } } }, undefined)?.name).toBe("map");
});

it("only previews bounded, plain text without modifying the stored value", () => {
  expect(plainPluginValue("  <script> raw data")).toBe("  <script> raw data");
  expect(plainPluginValue("⭐".repeat(161))).toBe("⭐".repeat(160) + "…");
  expect(plainPluginValue("😀".repeat(161))).toBe("😀".repeat(160) + "…");
  for (const value of [null, 3, { text: "private" }, ["private"], "", " ", "line\nfeed", "mis\u202eleading"]) expect(plainPluginValue(value)).toBeUndefined();
});

it("chooses the fallback in both page and row panes only for explicit unknown body types", () => {
  for (const kind of ["page", "row"]) {
    expect(fallbackPageType({ kind, pageType: "future_calendar" })).toBe("future_calendar");
    for (const pageType of ["document", "file", "notebook", "whiteboard", "", null, undefined]) expect(fallbackPageType({ kind, pageType })).toBeUndefined();
  }
  expect(fallbackPageType({ kind: "database", pageType: "future_calendar" })).toBeUndefined();
});

it.each([
  null,
  {},
  [{ ...enabled, id: "RATING" }],
  [{ ...enabled, enabled: "true" }],
  [{ ...enabled, name: null }],
  [{ ...enabled, name: "x".repeat(101) }],
  [{ ...map, blocks: null }],
  [{ ...map, blocks: [{ id: "/map" }] }],
  [enabled, { ...enabled, enabled: false }],
])("treats a malformed plugin listing as unavailable (%j)", (listing) => {
  expect(readPluginCatalog(listing)).toBeUndefined();
});

it("fetches metadata from the pinned issuer without cookies or credentials and honours a cancellation", async () => {
  const endpoint = "https://nibloft.example/prefix";
  const respond = vi.fn(async (): Promise<WireResponse> => ({ status: 200, headers: {}, body: JSON.stringify({ plugins: [map, enabled] }) }));
  expect(await discoverPlugins(respond, endpoint)).toEqual(catalog);
  expect(respond).toHaveBeenCalledWith(expect.objectContaining({ url: endpoint + "/api/plugins", method: "GET", headers: { accept: "application/json" } }));
  const responses: WireResponse[] = [
    { status: 404, headers: {}, body: JSON.stringify({ plugins: [enabled] }) },
    { status: 302, headers: { location: "https://other.example" }, body: "" },
    { status: 200, headers: {}, body: "not JSON" },
    { status: 200, headers: {}, body: "a".repeat(300_000) },
  ];
  for (const response of responses) {
    expect(await discoverPlugins(async () => response, endpoint)).toBeUndefined();
  }
  const controller = new AbortController();
  const operation = discoverPlugins(
    async () => {
      controller.abort();
      throw new ConnectionError("cancelled");
    },
    endpoint,
    controller.signal,
  );
  await expect(operation).rejects.toMatchObject({ code: "cancelled" });
});

it("restores plugin status and names with an instance profile on a cold offline launch", () => {
  const issuer = "https://nibloft.example";
  const instanceId = "a".repeat(32);
  const descriptor = {
    issuer,
    instanceId,
    contractVersion: 1,
    minContractVersion: 1,
    version: "1",
    oauthMetadataUrl: issuer + "/oauth",
    sourceCodeUrl: issuer + "/source",
    branding: { name: "Nibloft", logoUrl: null },
    operations: {},
    pageTypes: { supported: ["document"], creatable: ["document"] },
  };
  const decode = (plugins: unknown) =>
    decodeCatalog(JSON.stringify({ profiles: [{ retired: false, profile: { issuer, instanceId, contractVersion: 1, descriptor, plugins } }], accounts: [] }))
      .profiles[0].profile;
  const profile = decode(catalog);
  expect(pluginsForProfile({ profile, state: "offline" })).toEqual(catalog);
  expect(pluginsForProfile({ profile, state: "server_identity_changed" })).toBeUndefined();
  expect(decode([{ ...enabled, enabled: "true" }]).plugins).toBeUndefined();
});
