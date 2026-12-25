import { expect, it, vi } from "vitest";
import { apiError } from "../../src/connection/errors";
import type { ShareContext, SharingCache } from "../../src/sharing/cache";
import type { SharingClient } from "../../src/sharing/client";
import { createSharingOperation } from "../../src/sharing/operation";
import { parseShareTeam, readTeamDirectory } from "../../src/teams/directory";
import { groups, pageId, shareList } from "./fixtures";

const current = { id: "team", grantsOnly: true };
const directory = { members: [{ id: "member", name: "Team member" }], groups: [{ id: "team-group", name: "Team group" }] };
const signal = new AbortController().signal;

function fixture(hint = current) {
  let context: ShareContext = { role: "full", session: "session", generation: "generation", frame: "page", reset: null, catalogSeq: 1 };
  const read = vi.fn().mockResolvedValue({ ...shareList, team: hint });
  const dir = vi.fn().mockResolvedValue(directory);
  const instance = vi.fn().mockResolvedValue(groups);
  const client = { read, directory: dir, groups: instance } as unknown as SharingClient;
  const cache = { context: async () => context, save: async () => true, clear: async () => {} } as unknown as SharingCache;
  return {
    operation: createSharingOperation(client, cache, pageId, false),
    read,
    dir,
    instance,
    scope: (next: Partial<ShareContext>) => (context = { ...context, ...next }),
  };
}

it("reads only the requested device directory and rejects malformed hints and entries", async () => {
  const request = vi.fn().mockResolvedValueOnce({ status: 200, data: directory, notModified: false });
  expect(await readTeamDirectory(request, { id: "team/one", grantsOnly: true }, signal)).toEqual(directory);
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/mobile/v1/teams/team%2Fone/directory", { signal, retryRead: false });
  expect(() => parseShareTeam({ id: current.id, grantsOnly: "yes" })).toThrow();
  request.mockResolvedValueOnce({ status: 200, data: { ...directory, members: [...directory.members, ...directory.members] }, notModified: false });
  await expect(readTeamDirectory(request, current, signal)).rejects.toMatchObject({ code: "malformed" });
  request.mockResolvedValueOnce({ status: 304, notModified: true });
  await expect(readTeamDirectory(request, current, signal)).rejects.toMatchObject({ code: "malformed" });
});

it("retains instance groups only for an explicitly eligible legacy team space", async () => {
  const f = fixture({ ...current, grantsOnly: false });
  expect(await f.operation.picker(await f.operation.refresh(signal), signal)).toEqual({ members: directory.members, groups: [...groups, ...directory.groups] });
  expect(f.instance).toHaveBeenCalledOnce();
});

it("does not fall back after a directory refusal or a missing current team hint", async () => {
  const f = fixture();
  const snapshot = await f.operation.refresh(signal);
  f.dir.mockRejectedValueOnce(apiError(404, { error: "not_found", message: "" }));
  await expect(f.operation.picker(snapshot, signal)).rejects.toMatchObject({ details: { status: 404 } });
  f.read.mockResolvedValue(shareList);
  await expect(f.operation.refresh(signal)).rejects.toMatchObject({ details: { serverCode: "share_team_changed" } });
  expect(f.instance).not.toHaveBeenCalled();
});

it("discards a directory result superseded by a grant change or a new session", async () => {
  const f = fixture();
  const snapshot = await f.operation.refresh(signal);
  f.dir.mockImplementationOnce(async () => {
    f.scope({ catalogSeq: 2 });
    return directory;
  });
  await expect(f.operation.picker(snapshot, signal)).rejects.toMatchObject({ details: { serverCode: "catalog_changed" } });
  const next = await f.operation.refresh(signal);
  f.dir.mockImplementationOnce(async () => {
    f.scope({ session: "new-session" });
    return directory;
  });
  await expect(f.operation.picker(next, signal)).rejects.toMatchObject({ code: "signed_out" });
  expect(f.instance).not.toHaveBeenCalled();
});
