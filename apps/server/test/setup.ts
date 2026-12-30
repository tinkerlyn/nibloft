import { afterAll, afterEach, aroundAll } from "vitest";
import { withTestTempDir } from "../../../scripts/vitest-temp.mts";
import { net } from "../src/row-changes.js";

aroundAll(withTestTempDir);

// The change record of rows: what the server writes says who and by what (`recordChanges`). The net catches the rest, and
// nothing of the server's own may end in it. What a test writes into the table itself may.
const caught = new Set<string>();
const ours = /\/apps\/server\/((?:src|test)\/(?!row-changes\.ts|setup\.ts).+)$/;
net.caught = () => {
  const { prepareStackTrace, stackTraceLimit } = Error;
  Error.stackTraceLimit = 40;
  Error.prepareStackTrace = (_error, sites) => sites;
  const sites = new Error().stack as unknown as NodeJS.CallSite[];
  Object.assign(Error, { prepareStackTrace, stackTraceLimit });
  const from = sites.flatMap((site) => {
    const file = ours.exec(site.getFileName() ?? "")?.[1];
    return file ? [`${site.getFunctionName() ?? "(anonymous)"} (${file})`] : [];
  });
  if (from[0]?.includes("(src/")) caught.add(from.slice(0, 4).join(" < "));
};
const nothingCaught = () => {
  const ways = [...caught];
  caught.clear();
  if (ways.length) throw new Error(`Rows were changed outside recordChanges (docs/TRACKER_CONTRACTS.md, "The change record and events"):\n${ways.join("\n")}`);
};
afterEach(nothingCaught);
afterAll(nothingCaught);
