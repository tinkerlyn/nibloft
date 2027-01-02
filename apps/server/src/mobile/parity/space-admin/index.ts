import { browserNeedsSetup, deviceNeedsSetup } from "../../../first-run.js";
import type { MobileArea } from "../../index.js";
import { deviceBootstrapAvailable } from "./bootstrap.js";

export const mobileArea: MobileArea = {
  describe: (app) => ({
    operations: {
      spaceAdmin: {
        spaces: true,
        membership: true,
        memberLookup: true,
        tour: true,
        setupAssistant: true,
        bootstrap: deviceBootstrapAvailable(app.config) && deviceNeedsSetup(app.db) && browserNeedsSetup(app.db),
        writeReceipts: true,
        expectedRoles: true,
        features: true,
      },
    },
  }),
  routes: async () => {},
};
