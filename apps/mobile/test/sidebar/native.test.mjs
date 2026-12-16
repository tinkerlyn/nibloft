import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";

// Exercise the actual Swift rules on macOS, without launching a simulator.
it.runIf(process.platform === "darwin")("checks local icons, shortcut grids, preferences and native sidebar menus", { timeout: 60_000 }, () => {
  const binary = join(tmpdir(), "sidebar-tests");
  execFileSync("xcrun", [
    "swiftc",
    "modules/shell/ios/SidebarPreferences.swift",
    "modules/shell/ios/SidebarActions.swift",
    "modules/shell/ios/SidebarGrid.swift",
    "modules/shell/ios/SidebarIcon.swift",
    "test/sidebar/SidebarTests.swift",
    "-o",
    binary,
  ]);
  execFileSync(binary);
});
