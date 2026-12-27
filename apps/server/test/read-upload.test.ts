import type { FastifyInstance } from "fastify";
import { AVATAR_MAX_BYTES, ICON_MAX_BYTES, LOGO_MAX_BYTES, tIn, type MessageKey } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
});
afterEach(() => app.close());

const upload = (url: string, data: Buffer, disposition = 'name="file"; filename="a.png"') =>
  admin.request(
    "POST",
    url,
    Buffer.concat([Buffer.from(`--b\r\nContent-Disposition: form-data; ${disposition}\r\n\r\n`), data, Buffer.from("\r\n--b--\r\n")]),
    { "content-type": "multipart/form-data; boundary=b" },
  );

it.each<[string, number, MessageKey, MessageKey]>([
  ["/api/admin/branding/logo", LOGO_MAX_BYTES, "error.logoTooLarge", "error.logoFormat"],
  ["/api/icons", ICON_MAX_BYTES, "error.iconTooLarge", "error.imageFormat"],
  ["/api/auth/me/avatar", AVATAR_MAX_BYTES, "error.imageTooLarge", "error.imageFormat"],
])("%s reads up to its limit, and refuses one byte more in its own words", async (url, max, tooLarge, format) => {
  const says = (key: MessageKey) => [tIn("en", key), tIn("fr", key)];
  // Read whole, then refused for what it holds.
  const whole = await upload(url, Buffer.alloc(max, 1));
  expect([whole.statusCode, whole.json().error]).toEqual([400, "bad_image"]);
  expect(says(format)).toContain(whole.json().message);
  const more = await upload(url, Buffer.alloc(max + 1, 1));
  expect([more.statusCode, more.json().error]).toEqual([413, "too_large"]);
  expect(says(tooLarge)).toContain(more.json().message);
  const none = await upload(url, Buffer.from("text"), 'name="note"');
  expect([none.statusCode, none.json().error]).toEqual([400, "no_file"]);
});
