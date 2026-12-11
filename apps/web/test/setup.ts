import { aroundAll } from "vitest";
import { withTestTempDir } from "../../../scripts/vitest-temp.mts";

aroundAll(withTestTempDir);
