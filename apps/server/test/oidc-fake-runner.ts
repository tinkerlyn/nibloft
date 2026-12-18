// Runs the fake OpenID Connect provider (`oidc-fake.ts`) on its own, for trying single sign-on by hand or end to end
// in a real browser, against a throwaway server (docs/DESKTOP.md, "Trying the sign-in through the browser"). A browser
// opening its sign-in page is signed in at once as the person given here and sent back.
//
//   pnpm --filter @nibloft/server exec tsx test/oidc-fake-runner.ts [--port 4555] [--email someone@example.com] [--sub id]
//
// It prints one line of JSON, `{"issuer":…,"clientId":…,"clientSecret":…}`, for Administration › Single sign-on,
// then serves until stopped. Test values only: never point a real server at it.

import { parseArgs } from "node:util";

import { startFakeOidc } from "./oidc-fake.js";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "0" },
    email: { type: "string", default: "sso.person@example.com" },
    sub: { type: "string", default: "fake-subject-1" },
    name: { type: "string", default: "SSO Person" },
  },
});

const idp = await startFakeOidc({
  port: Number(values.port),
  signIn: { sub: values.sub!, email: values.email!, email_verified: true, name: values.name! },
});
console.log(JSON.stringify({ issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret }));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void idp.close().then(() => process.exit(0)));
