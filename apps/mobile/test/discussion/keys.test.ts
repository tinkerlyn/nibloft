import { expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";

/** Which item a key in a comment names: the server says, else what this iPad has. */

const server = vi.hoisted(() => ({ online: true, itemKeys: true, request: vi.fn() }));
const identity = { issuer: "https://notes.example", instanceId: "c".repeat(32), userId: "ada" };
vi.mock("../../src/connection", () => ({
  connection: {
    getSnapshot: () => ({
      accounts: [{ identity, state: server.online ? "online" : "offline" }],
      profiles: [{ profile: { ...identity, descriptor: { operations: { database: { itemKeys: server.itemKeys } } } } }],
    }),
    forAccount: () => ({ request: server.request }),
  },
}));
vi.mock("../../src/discussion/writing/CommentField", () => ({ CommentField: () => null }));
vi.mock("../../src/discussion/writing/files", () => ({}));
vi.mock("../../src/document/edit/items", () => ({ itemSearch: vi.fn() }));
vi.mock("../../src/ink/sync/uuid", () => ({ newUuid: vi.fn() }));
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: vi.fn() }));
const { pageOfKey } = await import("../../src/discussion/writing");

const item = (id: string) => ({ id, databaseId: "db", databaseTitle: "Work", workspaceId: "space", title: "Fix login", icon: null, path: [], key: "WEB-12", shown: "WEB-12", current: true });
const asked = async (copies: string[], answer?: () => unknown) => {
  server.request.mockReset().mockImplementation(async () => answer?.());
  const engine = { itemsByKey: async () => copies.map((id) => ({ ...item(id), key: "WEB-12" })) };
  return pageOfKey(engine as never, identity, "WEB-12");
};
const matches =
  (...ids: string[]) =>
  () => ({ status: 200, data: { matches: ids.map(item) } });

it("is the item the server names, and none when it knows none or several", async () => {
  server.online = server.itemKeys = true;
  expect(await asked([], matches("a"))).toBe("a");
  expect(server.request.mock.lastCall![0]).toBe("/api/items/by-key/WEB-12");
  // It has the last word: the copy here may be of an item that is gone, or not be the only one.
  expect(await asked(["a"], matches())).toBeNull();
  expect(await asked(["a"], matches("a", "b"))).toBeNull();
  expect(
    await asked(["a"], () => {
      throw new ConnectionError("api_error", { status: 404 });
    }),
  ).toBeNull();
});

it("is the one this iPad has without a connection, and is asked for again when it has none", async () => {
  for (const [online, itemKeys] of [
    [false, true],
    [true, false],
  ] as const) {
    Object.assign(server, { online, itemKeys });
    expect(await asked(["a"])).toBe("a");
    expect(await asked(["a", "b"])).toBeNull();
    expect(await asked([])).toBeUndefined();
    expect(server.request).not.toHaveBeenCalled();
  }
  Object.assign(server, { online: true, itemKeys: true });
  const lost = () => {
    throw new ConnectionError("offline");
  };
  expect(await asked(["a"], lost)).toBe("a");
  expect(await asked([], lost)).toBeUndefined();
});
