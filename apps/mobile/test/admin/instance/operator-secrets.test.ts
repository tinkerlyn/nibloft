import { afterEach, expect, it, vi } from "vitest";
import { AdminMemory, AdminSession } from "../../../src/admin/session";
import { usePrivateValue, useShowOnceToken } from "../../../src/admin/instance/operator-secrets";

const ui = vi.hoisted(() => ({
  value: "" as string,
  current: "active",
  privateCell: undefined as { current: unknown } | undefined,
  state: undefined as ((state: string) => void) | undefined,
  cleanup: undefined as (() => void) | undefined,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useCallback: (callback: unknown) => callback,
  useRef: (initial: unknown) => (ui.privateCell = { current: initial }),
  useState: () => [
    ui.value,
    (value: string) => {
      ui.value = value;
    },
  ],
  useLayoutEffect: (mount: () => () => void) => {
    ui.cleanup = mount();
  },
}));
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return ui.current;
    },
    addEventListener: (_event: string, callback: (state: string) => void) => {
      ui.state = callback;
      return {
        remove: () => {
          ui.state = undefined;
        },
      };
    },
  },
}));

afterEach(() => {
  ui.cleanup?.();
  ui.value = "";
  ui.current = "active";
  ui.privateCell = undefined;
  ui.cleanup = undefined;
});

function createSession(memory: AdminMemory) {
  return new AdminSession(
    { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId: "a" },
    vi.fn(),
    vi.fn(),
    () => true,
    vi.fn(),
    undefined,
    memory,
  );
}

it("clears typed secrets on background and access loss without copying them into a resource", () => {
  const memory = new AdminMemory();
  const settings = memory.resource("instance:mail");
  settings.snapshot = { value: { provider: "smtp", hasSecret: true }, at: 1 };
  const session = createSession(memory);
  const [, set] = usePrivateValue(session, "");
  const secret = "typed-mail-fixture-password";
  set(secret);
  expect(JSON.stringify(settings)).not.toContain(secret);
  ui.state?.("background");
  expect(ui.value).toBe("");
  set(secret);
  session.accessDenied();
  expect(ui.value).toBe("");
  expect(settings.snapshot).toBeUndefined();
});

function transition(state: string) {
  ui.current = state;
  ui.state?.(state);
}

it("hides the token during inactive interruptions and shows it again in the foreground", () => {
  const token = useShowOnceToken(createSession(new AdminMemory()));
  token.issue("scim_fixture_token");
  expect(ui.value).toBe("scim_fixture_token");
  token.markShown(ui.value);
  transition("inactive");
  expect(ui.value).toBe("");
  transition("active");
  expect(ui.value).toBe("scim_fixture_token");
  transition("background");
  transition("active");
  expect(ui.value).toBe("");
});

it("defers the first reveal of a newly arrived token until the app returns", () => {
  const token = useShowOnceToken(createSession(new AdminMemory()));
  transition("background");
  token.issue("scim_new_token");
  expect(ui.value).toBe("");
  transition("inactive");
  expect(ui.value).toBe("");
  transition("active");
  expect(ui.value).toBe("scim_new_token");
});

it("keeps an issued token if the app leaves before its first display commits", () => {
  const token = useShowOnceToken(createSession(new AdminMemory()));
  token.issue("scim_unrendered_token");
  transition("background");
  expect(ui.value).toBe("");
  transition("active");
  expect(ui.value).toBe("scim_unrendered_token");
});

it("discards a pending token on access loss and ignores a late reply", () => {
  const session = createSession(new AdminMemory());
  const token = useShowOnceToken(session);
  transition("background");
  token.issue("scim_new_token");
  session.accessDenied();
  transition("active");
  expect(ui.value).toBe("");
  token.issue("scim_after_revocation");
  expect(ui.value).toBe("");
  expect(ui.privateCell?.current).toBeNull();
});

it("clears the visible token when administrator access ends", () => {
  const session = createSession(new AdminMemory());
  useShowOnceToken(session).issue("scim_visible_token");
  expect(ui.value).toBe("scim_visible_token");
  session.accessDenied();
  expect(ui.value).toBe("");
  expect(ui.privateCell?.current).toBeNull();
});

it("drops a pending token on sheet close even when it has never been displayed", () => {
  transition("background");
  useShowOnceToken(createSession(new AdminMemory())).issue("scim_unshown_token");
  expect(ui.privateCell?.current).toMatchObject({ shown: false });
  ui.cleanup?.();
  expect(ui.privateCell?.current).toBeNull();
});
