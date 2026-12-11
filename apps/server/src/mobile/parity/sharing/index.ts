import type { MobileArea } from "../../index.js";

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { sharing: { grants: true, publicLinks: true, forms: true, writeReceipts: true, expectedRoles: true, emailLookup: true } } }),
  // Sharing uses the existing HTTP handlers. The registry admits their exact methods and paths.
  routes: async () => {},
};
