import { describe, expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../../src/connection/errors";
import type { MobileCommandRevisionsBatch } from "../../src/reuse/contracts";
import { batchedRevisions } from "../../src/sync/revisionBatch";
import type { SyncTransport } from "../../src/sync/types";

const incarnation = "a".repeat(32);
const target = (id: string) => ({ id, revision: "0.1." + "a".repeat(64) + "." + "b".repeat(64), fields: {} });
const missing = { status: 404, error: "not_found", message: "Not found" };

function transport(answer: (ids: string[]) => MobileCommandRevisionsBatch | Promise<MobileCommandRevisionsBatch>, announced = true) {
  const revisionsBatch = vi.fn(async (ids: string[], _session: string) => answer(ids));
  const revisions = vi.fn(async (id: string) => ({ incarnation, ...target(id) }));
  return { revisionsBatch, revisions, supportsRevisionsBatch: () => announced } as unknown as SyncTransport & {
    revisionsBatch: typeof revisionsBatch;
    revisions: typeof revisions;
  };
}

const found = (ids: string[]): MobileCommandRevisionsBatch => ({ incarnation, results: ids.map((id) => ({ target: target(id) })) });

describe("batched revisions reader", () => {
  it("reads one row alone when the server does not announce the route", async () => {
    const wire = transport(found, false);
    const reader = batchedRevisions(wire, "s", ["r1", "r2"]);
    expect(await reader.revisions("r1", "s")).toEqual({ incarnation, ...target("r1") });
    expect(wire.revisionsBatch).not.toHaveBeenCalled();
    expect(wire.revisions).toHaveBeenCalledWith("r1", "s", undefined);
  });

  it("reads a row and the next rows of the pass in one request, and answers them from it", async () => {
    const wire = transport(found);
    const candidates = Array.from({ length: 80 }, (_, index) => "r" + index);
    const reader = batchedRevisions(wire, "s", candidates);
    expect(await reader.revisions("r3", "s")).toEqual({ incarnation, ...target("r3") });
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(1);
    // At most one command batch of rows, starting at the row asked for.
    expect(wire.revisionsBatch.mock.calls[0]![0]).toEqual(candidates.slice(3, 53));
    expect(await reader.revisions("r52", "s")).toEqual({ incarnation, ...target("r52") });
    expect(await reader.revisions("r3", "s")).toEqual({ incarnation, ...target("r3") });
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(1);
    await reader.revisions("r53", "s");
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(2);
    expect(wire.revisionsBatch.mock.calls[1]![0]).toEqual(candidates.slice(53, 80));
    expect(wire.revisions).not.toHaveBeenCalled();
  });

  it("throws for a refused row the same error the single request throws, and answers the other rows", async () => {
    const wire = transport((ids) => ({ incarnation, results: ids.map((id) => (id === "gone" ? missing : { target: target(id) })) }));
    const reader = batchedRevisions(wire, "s", ["kept", "gone", "trashed"]);
    expect(await reader.revisions("kept", "s")).toEqual({ incarnation, ...target("kept") });
    const error = await reader.revisions("gone", "s").catch((value: unknown) => value);
    expect(error).toEqual(apiError(404, { error: "not_found", message: "Not found" }));
    expect((error as ConnectionError).details).toEqual(apiError(404, { error: "not_found", message: "Not found" }).details);
    expect(await reader.revisions("trashed", "s")).toEqual({ incarnation, ...target("trashed") });
  });

  it("reads alone a single field, another session or a row asked for outside the pass", async () => {
    const wire = transport(found);
    const reader = batchedRevisions(wire, "s", ["r1"]);
    await reader.revisions("r1", "s", "icon");
    await reader.revisions("r1", "other");
    expect(wire.revisionsBatch).not.toHaveBeenCalled();
    expect(await reader.revisions("elsewhere", "s")).toEqual({ incarnation, ...target("elsewhere") });
    expect(wire.revisionsBatch.mock.calls[0]![0]).toEqual(["elsewhere", "r1"]);
  });

  it.each([
    ["a missing result", (ids: string[]) => ({ incarnation, results: found(ids).results.slice(1) })],
    ["a result for another row", (ids: string[]) => ({ incarnation, results: ids.map(() => ({ target: target("other") })) })],
    ["a throttled row", (ids: string[]) => ({ incarnation, results: ids.map(() => ({ status: 429, error: "too_many_requests", message: "Wait" })) })],
    ["an unauthorized row", (ids: string[]) => ({ incarnation, results: ids.map(() => ({ status: 401, error: "bad_token", message: "No" })) })],
  ])("treats %s as a malformed answer", async (_name, answer) => {
    const reader = batchedRevisions(transport(answer), "s", ["r1", "r2"]);
    await expect(reader.revisions("r1", "s")).rejects.toMatchObject({ code: "malformed" });
  });

  it.each([
    [403, "mobile_route_not_allowed"],
    [404, "not_found"],
    [400, "batch_too_large"],
    [400, "invalid_input"],
  ])("goes back to one request per row for the rest of the pass when the route answers %i %s", async (status, error) => {
    const wire = transport(() => {
      throw apiError(status, { error, message: "No" });
    });
    const reader = batchedRevisions(wire, "s", ["r1", "r2"]);
    expect(await reader.revisions("r1", "s")).toEqual({ incarnation, ...target("r1") });
    expect(await reader.revisions("r2", "s")).toEqual({ incarnation, ...target("r2") });
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(1);
    expect(wire.revisions).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["throttling", apiError(429, { error: "too_many_requests" }, 30_000)],
    ["an outage", apiError(503, { error: "busy" })],
    ["an expired session", apiError(401, { error: "session_expired" })],
    ["no network", new ConnectionError("offline")],
  ])("stops on %s as a single request would, without asking row by row", async (_name, failure) => {
    const wire = transport(() => {
      throw failure;
    });
    const reader = batchedRevisions(wire, "s", ["r1", "r2"]);
    await expect(reader.revisions("r1", "s")).rejects.toBe(failure);
    expect(wire.revisions).not.toHaveBeenCalled();
    // The failed request is not remembered: the next read asks again.
    await expect(reader.revisions("r2", "s")).rejects.toBe(failure);
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(2);
  });
});
