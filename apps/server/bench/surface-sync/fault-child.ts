import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { create, fixture } from "./common.js";
import { post, revisions } from "./revisions.js";
import { edit, makeDoc, transmit, ysheets } from "./ysheet.js";

const [, , design, phase, file] = process.argv;
assert.ok(file && (phase === "before" || phase === "after"));
const kill = () => process.kill(process.pid, "SIGKILL");
const stroke = fixture(0xa3672b37, 1, 1, 17).next().value![0]!;
const command = create(stroke, 17);

if (design === "A") {
  const server = revisions(file, 1, undefined, phase === "before" ? kill : undefined);
  const res = await post(server, 1, [command]);
  assert.equal(res.status, 200);
} else {
  assert.ok(design === "B/immediate" || design === "B/debounce");
  const debounced = design === "B/debounce";
  const server = ysheets(file, 1, {
    mode: debounced ? "debounce" : "immediate",
    beforeCommit: !debounced && phase === "before" ? kill : undefined,
  });
  const pending = transmit(server, 1, edit(makeDoc(93), [command]));
  if (debounced && phase === "before") {
    assert.ok(pending.applied.length);
    writeSync(1, "applied\n");
    kill();
  }
  await pending.durable;
}
writeSync(1, "durable\n");
kill();
