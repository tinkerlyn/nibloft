import { readFileSync } from "node:fs";

const team = process.env.NIBLOFT_APPLE_TEAM_ID;
const bundle = process.env.NIBLOFT_IOS_BUNDLE_ID;

if (!team || !/^[A-Z0-9]{10}$/.test(team) || !bundle || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundle)) {
  throw new Error("Set NIBLOFT_APPLE_TEAM_ID and NIBLOFT_IOS_BUNDLE_ID to the signed app’s identifiers.");
}

const template = readFileSync(new URL("./apple-app-site-association.template", import.meta.url), "utf8");
process.stdout.write(template.replaceAll("__APP_ID__", `${team}.${bundle}`));
