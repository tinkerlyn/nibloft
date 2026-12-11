import { removeTestTempDirSync } from "../../../../scripts/test-temp.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import fileFixture from "../fixtures/page-types/file-annotations.json";
import { AuthButton } from "../../src/auth/SignInScreen";
import type { AccountConnection, ConnectionState } from "../../src/connection/types";
import { FixtureDocument } from "../../src/document/input/fixtureModel";
import { blockText } from "../../src/document/input/protocol";
import { inkAnchorSchema } from "../../src/reuse/content";
import { AccountList } from "../../src/trial/sample/AccountList";
import { createSampleStore, type SampleDatabase } from "../../src/trial/sample/store";

vi.mock("react-native", () => ({ StyleSheet: { create: (styles: object) => styles }, Text: "Text", View: "View" }));
vi.mock("../../src/auth/SignInScreen", () => ({ AuthButton: () => null }));

function mount(path: string) {
  const db = new DatabaseSync(path);
  const store = createSampleStore({
    exec: (sql) => db.exec(sql),
    read: (sql) => db.prepare(sql).get() as ReturnType<SampleDatabase["read"]>,
    write: (sql, value) => db.prepare(sql).run(value),
  });
  return { store, close: () => db.close() };
}

function withFile(test: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "nibloft-owner-sample-"));
  try {
    test(join(directory, "sample.sqlite"));
  } finally {
    removeTestTempDirSync(directory);
  }
}

const stroke = {
  id: "00000000-0000-4000-8000-000000000001",
  color: "blue" as const,
  anchor: inkAnchorSchema.parse(fileFixture.batch.body.operations[0]?.body?.anchor),
};

describe("owner sample storage", () => {
  it("restores TextKit edits after the database has been closed", () =>
    withFile((path) => {
      const first = mount(path);
      const model = new FixtureDocument([{ ref: "body", kind: "paragraph", runs: [{ text: "River" }] }]);
      const ack = model.apply({ revision: 0, sequence: 1, edit: { type: "insert", at: { block: "body", offset: 5 }, text: " 🌿" } });
      expect(ack.status).toBe("applied");
      first.store.saveNote(model.project().blocks);
      first.close();

      const second = mount(path);
      try {
        expect(second.store.read().note?.map(blockText)).toEqual(["River 🌿"]);
      } finally {
        second.close();
      }
    }));

  it("restores original stroke data across a restart", () =>
    withFile((path) => {
      const first = mount(path);
      first.store.saveInk({ id: "gesture", edits: [{ items: [stroke] }] });
      first.close();

      const second = mount(path);
      try {
        expect(second.store.read().ink).toEqual([stroke]);
      } finally {
        second.close();
      }
    }));

  it("persists a reset of both sample objects", () =>
    withFile((path) => {
      const first = mount(path);
      first.store.saveNote([{ ref: "body", kind: "paragraph", runs: [{ text: "Changed" }] }]);
      first.store.saveInk({ id: "gesture", edits: [{ items: [stroke] }] });
      first.store.reset();
      first.close();

      const second = mount(path);
      try {
        expect(second.store.read()).toEqual({ note: null, ink: [] });
      } finally {
        second.close();
      }
    }));
});

function elements(node: ReactNode): ReactNode[] {
  return Children.toArray(node).flatMap((child) => (isValidElement<{ children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : [child]));
}

function account(index: number, state: ConnectionState): AccountConnection {
  return {
    displayName: `Name ${index}`,
    state,
    identity: { issuer: `https://server-${index}.example.test`, instanceId: String(index).repeat(32), userId: "same-user" },
  };
}

function renderAccounts(accounts: AccountConnection[], available?: boolean) {
  const onSignOut = vi.fn();
  const output = elements(AccountList({ accounts, onSignOut, scheme: "light", available }));
  type Button = ReactElement<Parameters<typeof AuthButton>[0], typeof AuthButton>;
  const buttons = output.filter((child): child is Button => isValidElement(child) && child.type === AuthButton);
  return { text: output.filter((child) => typeof child === "string"), buttons, onSignOut };
}

describe("owner sample account list", () => {
  it("renders the empty state and hides signed-out entries", () => {
    expect(renderAccounts([]).text).toEqual(["No accounts on this iPad yet."]);
    expect(renderAccounts([account(1, "signed_out")]).buttons).toHaveLength(0);
  });

  it.each([
    ["online", "Signed in"],
    ["offline", "Offline"],
    ["needs_sign_in", "Needs sign-in"],
  ] as const)("renders one and two %s accounts with separate sign-out actions", (state, label) => {
    for (const count of [1, 2]) {
      const accounts = Array.from({ length: count }, (_, index) => account(index + 1, state));
      const { text, buttons, onSignOut } = renderAccounts(accounts);
      expect(text).toEqual(accounts.flatMap(({ displayName, identity }) => [displayName, identity.issuer, label]));
      expect(buttons).toHaveLength(count);
      buttons.at(-1)?.props.onPress();
      expect(onSignOut).toHaveBeenCalledExactlyOnceWith(accounts.at(-1)?.identity);
    }
  });

  it("uses the last stored name and displays an offline path without hiding accounts that need sign-in", () => {
    const { text } = renderAccounts([account(1, "online"), account(2, "needs_sign_in")], false);
    expect(text).toEqual(["Name 1", "https://server-1.example.test", "Offline", "Name 2", "https://server-2.example.test", "Needs sign-in"]);
  });
});
