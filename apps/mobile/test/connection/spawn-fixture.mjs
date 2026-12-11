import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { makeTestTempDir, removeTestTempDir, removeTestTempDirSync } from "../../../../scripts/test-temp.mjs";

const loader = fileURLToPath(new URL("../../../server/node_modules/tsx/dist/loader.mjs", import.meta.url));
const script = fileURLToPath(new URL("./real-server.mjs", import.meta.url));

export async function spawnConnectionFixture(...args) {
  const directory = makeTestTempDir("nibloft-connection-child-");
  let child;
  try {
    child = spawn(process.execPath, ["--import", loader, script, ...args], {
      env: { ...process.env, TMPDIR: directory },
      stdio: ["ignore", "pipe", "inherit"],
    });
  } catch (error) {
    await removeTestTempDir(directory);
    throw error;
  }

  const reader = createInterface({ input: child.stdout });
  const exited = once(child, "exit");
  const onExit = () => {
    child.kill("SIGKILL");
    removeTestTempDirSync(directory);
  };
  const onSignal = (signal) => {
    void close().then(() => process.kill(process.pid, signal), () => process.exit(1));
  };
  async function close() {
    reader.close();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    try {
      child.kill();
      await exited;
    } finally {
      clearTimeout(timer);
      process.removeListener("exit", onExit);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      await removeTestTempDir(directory);
    }
  }
  process.once("exit", onExit);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const [line] = await Promise.race([
      once(reader, "line", { signal: AbortSignal.timeout(45_000) }),
      exited.then(([status, signal]) => {
        throw new Error(`The HTTPS fixture exited with ${signal ?? status}`);
      }),
    ]);
    return { ...JSON.parse(line), close };
  } catch (error) {
    await close();
    throw error;
  }
}
