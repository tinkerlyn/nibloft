// Run with the isolated local backend and the ordinary Vite dev server listening.
import assert from "node:assert/strict";

const app = "http://localhost:5173";
const backend = "http://localhost:3000";
const landing = "http://localhost:3323";
const disallowed = "http://localhost:4545";
const vote = `/api/feedback/v1/posts/post_${"a".repeat(26)}/vote`;

function preflight(base, path, origin, method, headers = "x-feedback-session,x-nibloft-feedback") {
  return fetch(base + path, { method: "OPTIONS", headers: {
    Origin: origin,
    "Access-Control-Request-Method": method,
    "Access-Control-Request-Headers": headers,
  } });
}

for (const base of [app, backend]) {
  const allowed = await preflight(base, vote, landing, "PUT");
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("access-control-allow-origin"), landing);
  assert.equal(allowed.headers.get("access-control-allow-credentials"), "true");
  assert.match(allowed.headers.get("access-control-allow-headers") ?? "", /x-feedback-session/i);

  const refused = await preflight(base, vote, disallowed, "PUT");
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.get("access-control-allow-origin"), null);
  assert.equal(refused.headers.get("access-control-allow-credentials"), null);
}

const other = await preflight(app, "/api/setup", landing, "POST", "content-type");
assert.equal(other.status, 204);
assert.equal(other.headers.get("access-control-allow-origin"), landing);
assert.equal(other.headers.get("access-control-allow-credentials"), null);
console.log("Native feedback preflights match Fastify through Vite. Ordinary Vite CORS remains active.");
