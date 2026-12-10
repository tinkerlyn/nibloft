import type { MobileArea } from "../../index.js";
import { historyRoutes } from "./history.js";
import { templateRoutes } from "./templates.js";

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { contentAdmin: { history: true, templates: true, import: true, export: true } } }),
  routes: async (app) => {
    historyRoutes(app);
    templateRoutes(app);
  },
};
