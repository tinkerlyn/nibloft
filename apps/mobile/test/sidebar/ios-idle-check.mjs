import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";

// Use the device_open command and the installed R03 fixture with Biology expanded and its server offline.
const agentDevice = process.env.NIBLOFT_AGENT_DEVICE;
const udid = process.env.NIBLOFT_SIMULATOR_UDID;
assert(agentDevice && udid, "Set NIBLOFT_AGENT_DEVICE and NIBLOFT_SIMULATOR_UDID for the assigned iPad.");
const bundle = "dev.nibloft.r03";
const output = fileURLToPath(new URL("../../.ios-build/r03/", import.meta.url));
const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8", timeout: 45_000 }).trim();
const container = run("xcrun", "simctl", "get_app_container", udid, bundle, "app");
const executable = resolve(container, "Nibloft");

function processTime(pid) {
  const [minutes, seconds] = run("ps", "-p", pid, "-o", "time=").split(":").map(Number);
  assert(Number.isFinite(minutes) && Number.isFinite(seconds), "Could not read the app's cumulative CPU time.");
  return minutes * 60 + seconds;
}

try {
  // Measure before inspecting the screen so an accessibility timeout in a busy app can't hide its CPU usage.
  run(agentDevice, "open", bundle, "--relaunch", "--no-post-gesture-stabilization", "--launch-args=--nibloft-r03-width=540");
  await setTimeout(10_000);
  const processLine = run("ps", "-axww", "-o", "pid=,command=")
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(.+)/))
    .find((match) => match && (match[2] === executable || match[2].startsWith(executable + " ")));
  assert(processLine, "Could not find the installed Nibloft process on the assigned simulator.");
  const pid = processLine[1];
  const start = performance.now();
  const before = processTime(pid);
  await setTimeout(10_000);
  const after = processTime(pid);
  const elapsed = (performance.now() - start) / 1000;
  const cpu = ((after - before) / elapsed) * 100;
  const result = { udid, pid: Number(pid), idleSeconds: elapsed, cpuPercent: cpu, limitPercent: 5 };
  mkdirSync(output, { recursive: true });
  writeFileSync(resolve(output, "idle-result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(result);
  assert(cpu <= result.limitPercent, `Nibloft used ${cpu.toFixed(2)}% CPU while idle, above the ${result.limitPercent}% limit.`);
  // Capture the same offline sidebar for inspection without walking the 5,000-row accessibility tree.
  run(agentDevice, "screenshot", resolve(output, "idle-after.png"));
} finally {
  console.log(run(agentDevice, "close", bundle));
}
