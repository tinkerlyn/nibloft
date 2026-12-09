import { describe, expect, it } from "vitest";
import { returnAfterLogin } from "../src/lib/login-return";

describe("where a visitor goes after signing in", () => {
  it("returns to the page they were headed to, with its query", () => {
    const from = "/oauth/authorize?client_id=nibloft-ipad&state=abc";
    expect(returnAfterLogin({ from })).toBe(from);
    expect(returnAfterLogin({ from: "/s/shared-link" })).toBe("/s/shared-link");
  });

  it("goes home when there is nowhere to return to", () => {
    expect(returnAfterLogin(null)).toBe("/");
    expect(returnAfterLogin(undefined)).toBe("/");
    expect(returnAfterLogin({})).toBe("/");
    expect(returnAfterLogin({ from: "/login" })).toBe("/");
    expect(returnAfterLogin({ from: 42 })).toBe("/");
  });

  it("never leaves this app", () => {
    expect(returnAfterLogin({ from: "//example.com/path" })).toBe("/");
    expect(returnAfterLogin({ from: "/\\example.com" })).toBe("/");
    expect(returnAfterLogin({ from: "https://example.com/" })).toBe("/");
    expect(returnAfterLogin({ from: "oauth/authorize" })).toBe("/");
  });
});
