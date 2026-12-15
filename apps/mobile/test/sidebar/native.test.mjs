import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";

// Exercise the actual Swift rules on macOS, without launching a simulator.
it.runIf(process.platform === "darwin")("persists space choices and splits the native sidebar menus", { timeout: 60_000 }, () => {
  const binary = join(tmpdir(), "sidebar-tests");
  execFileSync("xcrun", [
    "swiftc",
    "modules/shell/ios/SidebarPreferences.swift",
    "modules/shell/ios/SidebarActions.swift",
    "test/sidebar/SidebarTests.swift",
    "-o",
    binary,
  ]);
  execFileSync(binary);
});
