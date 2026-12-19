import assert from "node:assert/strict";
import { test } from "node:test";
import { navigationPane, otherPane, parsePanePin, swapPanePin, togglePanePin, type PanePin } from "../src/panes.js";

// The same table is written as tests in the iPad app (apps/mobile/src/tabs/model.test.ts) and the web app's pane tests.
test("with no pin, a navigation changes the pane it wanted", () => {
  assert.equal(navigationPane(null, "main"), "main");
  assert.equal(navigationPane(null, "side"), "side");
});

test("a pinned pane is never the one changed: the other one is", () => {
  assert.equal(navigationPane("main", "main"), "side");
  assert.equal(navigationPane("side", "side"), "main");
});

test("a pin on one pane leaves navigation of the other pane alone", () => {
  assert.equal(navigationPane("main", "side"), "side");
  assert.equal(navigationPane("side", "main"), "main");
});

test("moving inside the place a pinned pane shows is not leaving it", () => {
  assert.equal(navigationPane("main", "main", true), "main");
  assert.equal(navigationPane("side", "side", true), "side");
});

test("pinning releases the other pane, and the same button releases its own", () => {
  const cases: [PanePin, "main" | "side", PanePin][] = [
    [null, "main", "main"],
    [null, "side", "side"],
    ["main", "side", "side"],
    ["side", "main", "main"],
    ["main", "main", null],
    ["side", "side", null],
  ];
  for (const [pin, pane, expected] of cases) assert.equal(togglePanePin(pin, pane), expected, `${pin} + ${pane}`);
});

test("the pin goes with its content when the panes trade places", () => {
  assert.equal(swapPanePin(null), null);
  assert.equal(swapPanePin("main"), "side");
  assert.equal(swapPanePin("side"), "main");
  assert.equal(swapPanePin(swapPanePin("main")), "main");
});

test("a remembered pin is read back, or dropped", () => {
  assert.equal(parsePanePin("main"), "main");
  assert.equal(parsePanePin("side"), "side");
  for (const value of [undefined, null, "", "left", 1, {}, true]) assert.equal(parsePanePin(value), null);
  assert.equal(otherPane("main"), "side");
  assert.equal(otherPane("side"), "main");
});
