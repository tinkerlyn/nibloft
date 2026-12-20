import { describe, expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../../src/connection/errors";
import type { MobileCommandRevisionsBatch } from "../../src/reuse/contracts";
import { batchedRevisions, revisionPass, type RevisionSlots } from "../../src/sync/revisionBatch";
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
const rows = (count: number) => Array.from({ length: count }, (_, index) => "r" + index);
const read = (wire: SyncTransport, slots: RevisionSlots, pass = revisionPass(), limit = 50) => batchedRevisions(wire, "s", slots, pass, limit);

describe("batched revisions reader", () => {
  it("reads one row alone when the server does not announce the route", async () => {
    const wire = transport(found, false);
    expect(await read(wire, ["r1", "r2"]).revisions("r1", "s")).toEqual({ incarnation, ...target("r1") });
    expect(wire.revisionsBatch).not.toHaveBeenCalled();
    expect(wire.revisions).toHaveBeenCalledWith("r1", "s", undefined);
  });

  it("reads a row and the rows of the next commands the batch can hold in one request, and answers them from it", async () => {
    const wire = transport(found);
    const slots = rows(80);
    const reader = read(wire, slots);
    expect(await reader.revisions("r3", "s")).toEqual({ incarnation, ...target("r3") });
    expect(wire.revisionsBatch.mock.calls[0]![0]).toEqual(slots.slice(3, 53));
    expect(await reader.revisions("r52", "s")).toEqual({ incarnation, ...target("r52") });
    expect(await reader.revisions("r3", "s")).toEqual({ incarnation, ...target("r3") });
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(1);
    await reader.revisions("r53", "s");
    expect(wire.revisionsBatch.mock.calls[1]![0]).toEqual(slots.slice(53, 80));
    expect(wire.revisions).not.toHaveBeenCalled();
  });

  it("asks for no more rows than the batch being planned can hold, and reads directly when it holds one command", async () => {
    const wire = transport(found);
    await read(wire, rows(80), revisionPass(), 7).revisions("r0", "s");
    expect(wire.revisionsBatch.mock.calls[0]![0]).toEqual(rows(7));
    // A queued command without a base still takes a place in the batch. A repeated row is asked for once.
    await read(wire, ["a", "", "a", "b", "c", "d"], revisionPass(), 4).revisions("a", "s");
    expect(wire.revisionsBatch.mock.calls[1]![0]).toEqual(["a", "b"]);
    await read(wire, rows(80), revisionPass(), 1).revisions("r0", "s");
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(2);
    expect(wire.revisions).toHaveBeenCalledWith("r0", "s", undefined);
  });

  it("stops collecting rows where the command batch must end", async () => {
    const wire = transport(found);
    await read(wire, ["r0", "r1", null, "r2", "r3"]).revisions("r0", "s");
    expect(wire.revisionsBatch.mock.calls[0]![0]).toEqual(["r0", "r1"]);
    await read(wire, ["r0", "r1", null, "r2", "r3"]).revisions("r2", "s");
    expect(wire.revisionsBatch.mock.calls[1]![0]).toEqual(["r2", "r3"]);
  });

  it("throws for a refused row the same error the single request throws, and answers the other rows", async () => {
    const wire = transport((ids) => ({ incarnation, results: ids.map((id) => (id === "gone" ? missing : { target: target(id) })) }));
    const reader = read(wire, ["kept", "gone", "trashed"]);
    expect(await reader.revisions("kept", "s")).toEqual({ incarnation, ...target("kept") });
    const error = await reader.revisions("gone", "s").catch((value: unknown) => value);
    expect(error).toEqual(apiError(404, { error: "not_found", message: "Not found" }));
    expect((error as ConnectionError).details).toEqual(apiError(404, { error: "not_found", message: "Not found" }).details);
    expect(await reader.revisions("trashed", "s")).toEqual({ incarnation, ...target("trashed") });
  });

  it("reads alone a single field, another session and the account preferences", async () => {
    const wire = transport(found);
    const reader = read(wire, ["r1", "preferences"]);
    await reader.revisions("r1", "s", "icon");
    await reader.revisions("r1", "other");
    await reader.revisions("preferences", "s");
    expect(wire.revisionsBatch).not.toHaveBeenCalled();
    expect(wire.revisions.mock.calls.map(([id]) => id)).toEqual(["r1", "r1", "preferences"]);
    // Nor is it asked for as a page alongside a row.
    await reader.revisions("r1", "s");
    expect(wire.revisionsBatch.mock.calls[0]![0]).toEqual(["r1"]);
  });

  it.each([
    [
      "a reply of the wrong shape",
      (): MobileCommandRevisionsBatch => {
        throw new ConnectionError("malformed");
      },
    ],
    ["too few results", (ids: string[]) => ({ incarnation, results: found(ids).results.slice(1) })],
    ["too many results", (ids: string[]) => ({ incarnation, results: [...found(ids).results, { target: target("extra") }] })],
    ["results in another order", (ids: string[]) => ({ incarnation, results: found(ids).results.reverse() })],
    ["a result for another row", (ids: string[]) => ({ incarnation, results: ids.map(() => ({ target: target("other") })) })],
    ["a throttled row", (ids: string[]) => ({ incarnation, results: ids.map(() => ({ status: 429, error: "too_many_requests", message: "Wait" })) })],
    ["an unauthorized row", (ids: string[]) => ({ incarnation, results: ids.map(() => ({ status: 401, error: "bad_token", message: "No" })) })],
  ])("uses nothing from %s and reads one row at a time for the rest of the pass", async (_name, answer) => {
    const wire = transport(answer);
    // A base from the batched reply would carry this revision; single reads carry the other.
    wire.revisions.mockImplementation(async (id: string) => ({ incarnation, id, revision: "single", fields: {} }));
    const pass = revisionPass();
    const reader = read(wire, ["r1", "r2"], pass);
    expect(await reader.revisions("r1", "s")).toMatchObject({ id: "r1", revision: "single" });
    expect(await reader.revisions("r2", "s")).toMatchObject({ id: "r2", revision: "single" });
    expect(await read(wire, ["r3"], pass).revisions("r3", "s")).toMatchObject({ id: "r3", revision: "single" });
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(1);
    expect(wire.revisions.mock.calls.map(([id]) => id)).toEqual(["r1", "r2", "r3"]);
  });

  it("keeps a malformed single read failing as before", async () => {
    const wire = transport(() => {
      throw new ConnectionError("malformed");
    });
    wire.revisions.mockRejectedValue(new ConnectionError("malformed"));
    await expect(read(wire, ["r1"]).revisions("r1", "s")).rejects.toMatchObject({ code: "malformed" });
  });

  it.each([
    [403, "mobile_route_not_allowed"],
    [404, "not_found"],
    [405, "method_not_allowed"],
    [400, "invalid_input"],
  ])("reads one row at a time for the rest of the pass once the route answers %i %s", async (status, error) => {
    const wire = transport(() => {
      throw apiError(status, { error, message: "No" });
    });
    const pass = revisionPass();
    const reader = read(wire, ["r1", "r2"], pass);
    expect(await reader.revisions("r1", "s")).toEqual({ incarnation, ...target("r1") });
    expect(await reader.revisions("r2", "s")).toEqual({ incarnation, ...target("r2") });
    // The next command batch of the same pass does not ask again.
    expect(await read(wire, ["r3"], pass).revisions("r3", "s")).toEqual({ incarnation, ...target("r3") });
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(1);
    expect(wire.revisions).toHaveBeenCalledTimes(3);
  });

  it("halves its window after a too large answer, keeps the smaller window for the pass, and reads directly once it reaches one", async () => {
    const wire = transport((ids) => {
      if (ids.length > 12) throw apiError(400, { error: "batch_too_large", message: "Too large" });
      return found(ids);
    });
    const pass = revisionPass();
    expect(await read(wire, rows(80), pass).revisions("r0", "s")).toEqual({ incarnation, ...target("r0") });
    expect(wire.revisionsBatch.mock.calls.map(([ids]) => ids.length)).toEqual([50, 25, 12]);
    expect(pass.window).toBe(12);
    await read(wire, rows(80), pass).revisions("r20", "s");
    expect(wire.revisionsBatch.mock.calls.at(-1)![0]).toEqual(rows(32).slice(20));
    const tooLarge = transport(() => {
      throw apiError(400, { error: "batch_too_large", message: "Too large" });
    });
    const small = revisionPass();
    expect(await read(tooLarge, rows(80), small).revisions("r0", "s")).toEqual({ incarnation, ...target("r0") });
    expect(tooLarge.revisionsBatch.mock.calls.map(([ids]) => ids.length)).toEqual([50, 25, 12, 6, 3]);
    expect(small.window).toBe(1);
    expect(tooLarge.revisions).toHaveBeenCalledTimes(1);
    await read(tooLarge, rows(80), small).revisions("r1", "s");
    expect(tooLarge.revisionsBatch).toHaveBeenCalledTimes(5);
  });

  it("reads this batch one row at a time after a server error, and tries the route again for the next batch", async () => {
    let fail = true;
    const wire = transport((ids) => {
      if (fail) throw apiError(500, { error: "internal" });
      return found(ids);
    });
    const pass = revisionPass();
    const reader = read(wire, ["r1", "r2"], pass);
    expect(await reader.revisions("r1", "s")).toEqual({ incarnation, ...target("r1") });
    expect(await reader.revisions("r2", "s")).toEqual({ incarnation, ...target("r2") });
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(1);
    expect(wire.revisions).toHaveBeenCalledTimes(2);
    fail = false;
    await read(wire, ["r1", "r2"], pass).revisions("r1", "s");
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(2);
    expect(pass).toEqual(revisionPass());
  });

  it.each([
    ["throttling", apiError(429, { error: "too_many_requests" }, 30_000)],
    ["an expired session", apiError(401, { error: "session_expired" })],
    ["no network", new ConnectionError("offline")],
  ])("stops on %s as a single request would, without asking row by row", async (_name, failure) => {
    const wire = transport(() => {
      throw failure;
    });
    const reader = read(wire, ["r1", "r2"]);
    await expect(reader.revisions("r1", "s")).rejects.toBe(failure);
    expect(wire.revisions).not.toHaveBeenCalled();
    // The failed request is not remembered: the next read asks again.
    await expect(reader.revisions("r2", "s")).rejects.toBe(failure);
    expect(wire.revisionsBatch).toHaveBeenCalledTimes(2);
  });
});
