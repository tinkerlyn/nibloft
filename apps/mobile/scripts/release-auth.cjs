/* eslint-disable @typescript-eslint/no-require-imports -- Loaded as CommonJS by Expo. */
const { createRequire } = require("node:module");

const customSchemeSetting = "EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME";

function expoEnv() {
  const expoRequire = createRequire(require.resolve("expo/package.json"));
  const cliRequire = createRequire(expoRequire.resolve("@expo/cli/package.json"));
  return cliRequire("@expo/env");
}

function checkReleaseAuth(env, allowFreeTeam = false) {
  const enabled = env[customSchemeSetting] === "true";
  process.stderr.write(`${customSchemeSetting}=${enabled}\n`);
  if (!enabled) return "false";

  if (allowFreeTeam && !env.NIBLOFT_APP_SOURCE_ARCHIVE_URL && !env.EAS_BUILD && (!env.ACTION || env.ACTION === "build")) {
    const { getOriginalEnvValue } = expoEnv();
    if (getOriginalEnvValue("NIBLOFT_IOS_FREE_TEAM_BUILD", env) === "true" && getOriginalEnvValue(customSchemeSetting, env) === "true") {
      return "true";
    }
  }
  throw new Error(`Set ${customSchemeSetting}=false for Release and distribution builds. See apps/mobile/docs/sign-in.md for a personal free-team install.`);
}

function checkReleaseProjectAuth(projectRoot) {
  const { getOriginalEnv, loadProjectEnv } = expoEnv();
  const env = getOriginalEnv();
  loadProjectEnv(projectRoot, { mode: "production", systemEnv: env });
  return checkReleaseAuth(env);
}

module.exports = { checkReleaseAuth, checkReleaseProjectAuth, customSchemeSetting };
