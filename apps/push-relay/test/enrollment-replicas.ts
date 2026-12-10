import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { whenFree } from "./enrollment-contention.js";
import type { EnrollmentHarness, relayRequest } from "./enrollment-support.js";

export async function startAdmissionReplicas(relay: EnrollmentHarness, children: ChildProcess[]) {
  const configPath = join(relay.dir, "admission-config.json");
  const { collapseKey, budgetKey, nonceKey, ...config } = relay.config;
  writeFileSync(
    configPath,
    JSON.stringify({
      ...config,
      routes: config.routes.map((route) => ({ ...route, keyPath: join(relay.dir, "deliberately-absent.p8") })),
      collapseKey: Buffer.from(collapseKey).toString("base64url"),
      budgetKey: Buffer.from(budgetKey).toString("base64url"),
      nonceKey: Buffer.from(nonceKey!).toString("base64url"),
    }),
    { mode: 0o600 },
  );

  async function start() {
    const child = fork(fileURLToPath(new URL("./enrollment-admission-child.ts", import.meta.url)), [configPath, String(relay.now())], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    children.push(child);
    const [message] = await Promise.race([
      once(child, "message"),
      once(child, "exit").then(([code]) => {
        throw new Error(`Admission replica exited during startup (${code})`);
      }),
    ]);
    return message.origin as string;
  }

  // Serial startup keeps DDL outside the admission race being tested.
  return [await start(), await start()] as const;
}

export async function advanceAdmissions(children: ChildProcess[], relay: EnrollmentHarness, seconds: number) {
  const steps = children.map((child) => {
    const advanced = once(child, "message");
    child.send(seconds);
    return advanced;
  });
  relay.advance(seconds);
  await Promise.all(steps);
}

export async function stopAdmissionReplicas(children: ChildProcess[]) {
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      if (child.connected) child.disconnect();
      else child.kill();
      await exited;
    }),
  );
}

export function retryContention(call: () => ReturnType<typeof relayRequest>) {
  // The test clocks are fixed and these requests are within all quota windows.
  return whenFree(call, (result) => result.code === 429 && result.headers.get("retry-after") === "1" && result.data.status === "rate_limited", 8);
}
