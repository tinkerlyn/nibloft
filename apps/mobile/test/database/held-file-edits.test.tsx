import { createRequire } from "node:module";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { AccountIdentity } from "../../src/connection/types";
import type { FileCellRuntime } from "../../src/database/files/native";
import type { KeptFile } from "../../src/database/files/uploads";
import { withoutHeldFileEdits, writesFileCell } from "../../src/database/files/refusals";

const fake = vi.hoisted(() => ({
  open: undefined as undefined | ((replica: unknown) => void),
  fail: undefined as undefined | ((error: Error) => void),
  listener: undefined as undefined | ((commit: { changes: { table: string }[] }) => void),
  held: [] as unknown[] | Error,
  addAgain: vi.fn(async () => true),
  discard: vi.fn(async () => true),
  check: vi.fn(async (_connection: unknown, _identity: unknown, _workspaceId: string | undefined) => {}),
}));

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("../../src/storage/expo", () => ({
  replicaStorage: {
    open: () =>
      new Promise((resolve, reject) => {
        fake.open = resolve;
        fake.fail = reject;
      }),
  },
}));
vi.mock("../../src/connection/runtime", () => ({ connection: { getSnapshot: () => ({ profiles: [] }), subscribe: () => () => {} } }));
vi.mock("../../src/policy/member-storage", () => ({ checkStorageRetry: fake.check }));
vi.mock("../../src/database/files/native", () => ({ openFileCellUploads: vi.fn() }));
vi.mock("../../src/database/files/uploads", () => ({
  readHeldFiles: async () => {
    if (fake.held instanceof Error) throw fake.held;
    return fake.held;
  },
  addHeldFileAgain: fake.addAgain,
  discardHeldFile: fake.discard,
}));

const { useHeldFileEdits } = await import("../../src/database/files/useFileCells");
const { createRoot } = createRequire(new URL("../../../web/package.json", import.meta.url))("react-dom/client") as {
  createRoot: (container: unknown) => { render: (node: ReactNode) => void; unmount: () => void };
};

const identity = { issuer: "https://nibloft.test", instanceId: "instance", userId: "user" } as AccountIdentity;
const heldFile = { id: "kept", commandId: "file edit", state: "held", queued: true, heldReason: "conflicted" } as KeptFile;
const records = [{ command: { id: "file edit", type: "row.setCells" } }, { command: { id: "rename", type: "page.update" } }];
const replica = {
  readSnapshot: async () => "space",
  subscribe(listener: typeof fake.listener) {
    fake.listener = listener;
    return () => {
      fake.listener = undefined;
    };
  },
};

let root: ReturnType<typeof createRoot>;
let latest: ReturnType<typeof useHeldFileEdits>;
function Probe({ runtime }: { runtime?: FileCellRuntime }) {
  latest = useHeldFileEdits(identity, runtime);
  return null;
}

beforeEach(() => {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fake.open = undefined;
  fake.held = [heldFile];
  fake.addAgain.mockClear();
  fake.discard.mockClear();
  fake.check.mockReset();
  root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener() {},
    textContent: "",
  });
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("keeps every cell edit out of the list that offers Replace until the held files are read from the replica", async () => {
  await act(async () => root.render(<Probe />));
  expect(latest.loaded).toBe(false);
  expect(withoutHeldFileEdits(records, latest)).toEqual([records[1]]);

  await act(async () => fake.open!(replica));
  expect(latest.loaded).toBe(true);
  expect(latest.files).toEqual([heldFile]);
  expect(withoutHeldFileEdits(records, latest)).toEqual([records[1]]);
});

it("reads held files and offers Add again and Discard without the upload runtime, as on a server without resumable uploads", async () => {
  await act(async () => root.render(<Probe />));
  await act(async () => fake.open!(replica));
  expect(latest.files).toEqual([heldFile]);

  await act(() => latest.addAgain("kept"));
  expect(fake.addAgain).toHaveBeenCalledWith(replica, "kept");
  await act(() => latest.discard("kept"));
  expect(fake.discard).toHaveBeenCalledWith(replica, "kept");

  fake.held = [];
  await act(async () => fake.listener!({ changes: [{ table: "sync_outbox" }] }));
  expect(latest.files).toEqual([]);
  expect(withoutHeldFileEdits(records, latest)).toEqual(records);
});

it("starts the upload runtime's next pass after Add again when the runtime is open", async () => {
  const run = vi.fn();
  await act(async () => root.render(<Probe runtime={{ run } as unknown as FileCellRuntime} />));
  await act(async () => fake.open!(replica));
  await act(() => latest.addAgain("kept"));
  expect(run).toHaveBeenCalledOnce();
  // This edit was in conflict: storage has nothing to do with it.
  expect(fake.check).not.toHaveBeenCalled();
});

it("asks the server about the space before it adds a file again that a storage limit refused", async () => {
  fake.held = [{ ...heldFile, databaseId: "database", heldReason: "storage_limit" }];
  const run = vi.fn();
  await act(async () => root.render(<Probe runtime={{ run } as unknown as FileCellRuntime} />));
  await act(async () => fake.open!(replica));
  fake.check.mockRejectedValueOnce(new ConnectionError("offline"));
  await expect(latest.addAgain("kept")).rejects.toMatchObject({ code: "offline" });
  expect(fake.addAgain).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();

  await act(() => latest.addAgain("kept"));
  expect(fake.check).toHaveBeenLastCalledWith(expect.anything(), identity, "space");
  expect(fake.addAgain).toHaveBeenCalledExactlyOnceWith(replica, "kept");
  expect(run).toHaveBeenCalledOnce();
});

it.each([
  ["the replica cannot be opened", async () => fake.fail!(new Error("disk full"))],
  [
    "the held files cannot be read",
    async () => {
      fake.held = new Error("database is locked");
      fake.open!(replica);
    },
  ],
])("lists other held edits when %s, and offers no Replace for a cell edit that writes files", async (_case, failure) => {
  const fileEdit = { command: { id: "file edit", type: "row.setCells", payload: { values: { "p:files": [{ id: "a", name: "a.txt" }] } } } };
  const textEdit = { command: { id: "text edit", type: "row.setCells", payload: { values: { "p:notes": "Field notes" } } } };
  const rename = { command: { id: "rename", type: "page.update", payload: {} } };
  await act(async () => root.render(<Probe />));
  await act(failure);
  expect(latest).toMatchObject({ loaded: true, failed: true, files: [] });
  // Every held edit is listed again, so none disappears while the failed count still counts it ...
  expect(withoutHeldFileEdits([fileEdit, textEdit, rename], latest)).toEqual([fileEdit, textEdit, rename]);
  // ... and Changes not sent leaves out the action button (Replace) where the edit may add a kept file.
  expect([fileEdit, textEdit, rename].map(({ command }) => writesFileCell(command))).toEqual([true, false, false]);
});
