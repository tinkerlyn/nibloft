const prefix = "/api/mobile/v1/push";
export const pushInventory = [
  ["GET", "registration", "Read the device's consent and lease."],
  ["POST", "registration/prepare", "Reserve an enrolment intent for the device."],
  ["POST", "registration/commit", "Redeem the signed grant or recover its receipt."],
  ["PATCH", "registration", "Replace the device's category choices."],
  ["DELETE", "registration", "Remove the device's enrolment."],
  ["POST", "pending", "Read the installation's pending alerts."],
  ["POST", "resolve", "Resolve an event in the installation's pending alerts."],
].map(([method, path, reason]) => ({
  method,
  url: `${prefix}/${path}`,
  key: `${method} ${prefix}/${path}`,
  owner: "Push",
  role: "Device",
  online: "Yes",
  reason,
}));
