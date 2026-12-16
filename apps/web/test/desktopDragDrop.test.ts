import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// A synthetic DOM drop would bypass the WebView2 handler that intercepted the drag.
// Check the desktop window setup here and exercise real drags on Windows (docs/DESKTOP.md).
it("leaves HTML drag and drop to WebView2 on Windows only", () => {
  const desktop = new URL("../../desktop/src-tauri/", import.meta.url);
  const config = JSON.parse(readFileSync(new URL("tauri.conf.json", desktop), "utf8"));
  const rust = readFileSync(new URL("src/lib.rs", desktop), "utf8");

  // The launcher and every server use the same Rust-created window.
  expect(config.app.windows).toEqual([]);
  expect(rust.match(/WebviewWindowBuilder::new\(/g)).toHaveLength(1);
  expect(rust).toMatch(/#\[cfg\(windows\)\]\s+let (\w+) = \1\.disable_drag_drop_handler\(\);/);
});
