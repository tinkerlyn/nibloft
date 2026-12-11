import { appendFile, stat } from "node:fs/promises";
import { catalog, fixture, page, space } from "./fixtures";
import { nodeFiles } from "../storage/node-driver";

async function main() {
  const [root, point] = process.argv.slice(2);
  if (!root || !point) throw new Error("Provide fixture root and crash point.");
  const files = nodeFiles(root);
  const f = await fixture(root, { files });
  await catalog(f.replica, [space(), page("file")]);
  const kill = () => process.kill(process.pid, "SIGKILL");

  const create = files.create;
  files.create = async (path, exclude) => {
    if (point === "before-write" && path.includes("/staging/")) kill();
    await create(path, exclude);
  };
  const append = files.append;
  files.append = async (path, bytes) => {
    if (point === "mid-file" && (await stat(path)).size === 0) {
      await appendFile(path, bytes.subarray(0, 237));
      kill();
    }
    await append(path, bytes);
  };
  const move = files.move;
  files.move = async (from, to) => {
    await move(from, to);
    if (point === "before-commit" && to.includes("/originals/")) kill();
  };
  const remove = files.remove;
  files.remove = async (path) => {
    if (point === "after-commit" && /\/staging\/[a-f0-9]{32}$/.test(path)) {
      const saved = await f.replica.read("SELECT verified FROM download_assets WHERE verified = 1");
      if (saved.length) kill();
    }
    await remove(path);
  };
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  await f.close();
  process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
