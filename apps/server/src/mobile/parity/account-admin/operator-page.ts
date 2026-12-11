import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { OPERATOR_STEP_UP_PAGE, readOperatorConfirmation } from "./step-up.js";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export const operatorConfirmationPage: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { flow?: string } }>(OPERATOR_STEP_UP_PAGE, { exposeHeadRoute: false }, async (req, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").header("x-frame-options", "DENY");
    const { token, deviceName, effect } = readOperatorConfirmation(req, req.query.flow);
    const nonce = randomBytes(18).toString("base64");
    return reply
      .header(
        "content-security-policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`,
      )
      .type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Confirm administrator request</title>
  <style nonce="${nonce}">
    body { font: 1rem/1.5 system-ui, sans-serif; color-scheme: light dark; margin: 3rem auto; padding: 0 1.25rem; max-width: 33rem; }
    h1 { line-height: 1.2; } p { overflow-wrap: anywhere; } button { font: inherit; margin-right: .5rem; padding: .5rem .85rem; }
  </style>
</head>
<body>
  <main data-flow="${token}">
    <h1>Confirm administrator request</h1>
    <p>Device <strong><bdi>${escapeHtml(deviceName)}</bdi></strong></p>
    <p dir="auto">${escapeHtml(effect)}</p>
    <p>Sign in again to approve this request once.</p>
    <button id="confirm" type="button">Continue to sign in</button>
    <button id="cancel" type="button">Cancel</button>
    <p role="status" id="status"></p>
  </main>
  <script nonce="${nonce}">
    const confirmButton = document.getElementById("confirm");
    const cancelButton = document.getElementById("cancel");
    const status = document.getElementById("status");
    async function decide(action) {
      confirmButton.disabled = cancelButton.disabled = true;
      status.textContent = "";
      try {
        const response = await fetch("/api/mobile/v1/account/step-up/browser", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ flow: document.querySelector("main").dataset.flow, action }),
        });
        if (!response.ok) throw new Error();
        const { redirectUrl } = await response.json();
        window.location.assign(redirectUrl);
      } catch {
        status.textContent = "The request could not continue. Return to the app to start again.";
        confirmButton.disabled = cancelButton.disabled = false;
      }
    }
    confirmButton.addEventListener("click", () => decide("confirm-request"));
    cancelButton.addEventListener("click", () => decide("cancel"));
  </script>
</body>
</html>`);
  });
};
