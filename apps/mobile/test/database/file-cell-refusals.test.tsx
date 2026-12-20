import { expect, it, vi } from "vitest";
import type { FileCellRuntime } from "../../src/database/files/native";
import type { KeptFile } from "../../src/database/files/uploads";

vi.mock("react-native", () => ({ Text: "Text", View: "View" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({ locale: "en" }) }));

const { FileCellRefusals } = await import("../../src/database/files/FileCellRefusals");

const kept = (id: string, extra: Partial<KeptFile>): KeptFile => ({
  id,
  databaseId: "database",
  rowId: "row",
  propertyId: "property",
  rowTitle: "Morning log",
  propertyName: "Evidence",
  filename: id + ".txt",
  size: 12,
  mediaType: "text/plain",
  hash: "0".repeat(64),
  queued: false,
  state: "failed",
  ...extra,
});

function entries(files: KeptFile[], heldFiles: KeptFile[], withRuntime = true) {
  const uploads = { retry: vi.fn(async () => {}), discard: vi.fn(async () => {}) };
  const held = { files: heldFiles, addAgain: vi.fn(async () => {}), discard: vi.fn(async () => {}) };
  const buttons: { label: string; press: () => void }[] = [];
  FileCellRefusals({
    files,
    held,
    runtime: withRuntime ? ({ uploads } as unknown as FileCellRuntime) : undefined,
    t: (key) => key,
    button: (label, press) => {
      buttons.push({ label, press });
      return null;
    },
    style: undefined,
    titleStyle: undefined,
    textStyle: undefined,
    failed: () => {},
  });
  return { uploads, held, buttons };
}

it.each([
  ["with the upload runtime", true],
  ["before the upload runtime opens, or on a server without resumable uploads", false],
])("offers Add again and Discard for a file whose cell edit was refused, and never Replace, %s", (_, withRuntime) => {
  const { held, buttons } = entries([], [kept("held", { state: "held", queued: true, commandId: "edit", heldReason: "conflicted" })], withRuntime);
  expect(buttons.map(({ label }) => label)).toEqual(["mobileDatabase.addAgain", "mobileSidebar.discard"]);
  buttons[0].press();
  expect(held.addAgain).toHaveBeenCalledWith("held");
  buttons[1].press();
  expect(held.discard).toHaveBeenCalledWith("held");
});

it("offers Discard only for a refused file that trying again cannot help", () => {
  const { buttons } = entries([kept("full", { failure: { reason: "too_many_files" } }), kept("hidden", { failure: { reason: "no_permission" } })], []);
  expect(buttons.map(({ label }) => label)).toEqual(["mobileSidebar.discard", "surfaceSync.retry", "mobileSidebar.discard"]);
});
