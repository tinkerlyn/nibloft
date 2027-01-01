import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { isPlacePath } from "../src/lib/panes";
import { placeRoutes } from "../src/routes";

vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/i18n", () => ({}));
vi.mock("../src/lib/theme", () => ({}));

/** The paths of the routes, each with an example for its parameters. */
const paths = (routes: ReactNode): string[] =>
  Children.toArray(routes).flatMap((route) => {
    if (!isValidElement<{ path?: string; index?: boolean; children?: ReactNode }>(route)) return [];
    const { path, index, children } = route.props;
    return [...(index ? ["/"] : path ? [path.replace(/:\w+/g, "example")] : []), ...paths(children)];
  });

it("lets tabs and panes show every place of the app, its settings sections included", () => {
  const places = paths(placeRoutes({ role: "admin" }));
  expect(places).toEqual(expect.arrayContaining(["/", "/page/example", "/account/example", "/admin/example"]));
  // "/*" is what an address with nothing there says, not a place.
  expect(places.filter((path) => !isPlacePath(path) && !path.endsWith("/*"))).toEqual([]);
  expect(isPlacePath("/admin/sso?from=menu#groups")).toBe(true);
});

it("leaves out what is not in the app's frame", () => {
  for (const path of ["/admin/setup", "/admin/setup/", "/login", "/p/token", "/f/token", "/sync", "/api/pages", "/admin/a/b"])
    expect(isPlacePath(path), path).toBe(false);
});
