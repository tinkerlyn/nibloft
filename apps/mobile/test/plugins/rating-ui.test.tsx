import { expect, it, vi } from "vitest";
import { RatingCell } from "../../src/plugins/rating/RatingCell";
import { RatingConflict } from "../../src/plugins/rating/conflict";
import { ratingEdits, saveRating } from "../../src/plugins/rating/save";
import { tIn } from "../../src/reuse/i18n";

let measuredWidth = 100;
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useRef: () => ({ current: undefined }),
  useState: (initial: unknown) => [initial === 0 ? measuredWidth : typeof initial === "function" ? initial() : initial, vi.fn()],
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Alert: { alert: vi.fn() },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  useWindowDimensions: () => ({ fontScale: 1 }),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", t: (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => tIn("en", key, values) }),
}));

const label = "Rating, Observation";
const point = (locationX: number) => ({ nativeEvent: { locationX, pageX: locationX + 200 } });

it("announces the range, handles supported VoiceOver actions and makes read-only cells inert", async () => {
  const commit = vi.fn(async () => {});
  const editable = RatingCell({ label, value: "3", commit }).props;
  expect(editable.accessibilityRole).toBe("adjustable");
  expect(editable.accessibilityValue.text).toBe("3 of 5");
  for (const actionName of ["increment", "decrement", "unknown"]) editable.onAccessibilityAction({ nativeEvent: { actionName } });
  await vi.waitFor(() =>
    expect(commit.mock.calls).toEqual([
      ["4", "3"],
      ["3", "4"],
    ]),
  );
  expect(RatingCell({ label, value: null, commit }).props.accessibilityValue.text).toBe("0 of 5, minimum");
  expect(RatingCell({ label, value: "5", commit }).props.accessibilityValue.text).toBe("5 of 5, maximum");
  const readOnly = RatingCell({ label, value: "3", hint: "Read-only" }).props;
  expect(readOnly.accessibilityRole).toBe("text");
  expect(readOnly.accessibilityHint).toBe("Read-only");
  expect(readOnly.onAccessibilityAction).toBeUndefined();
  expect(readOnly.onResponderRelease).toBeUndefined();
});

it("clears on a tap of the current star, saves once after a drag and ignores a cancelled gesture", async () => {
  const commit = vi.fn(async () => {});
  const props = RatingCell({ label, value: "3", commit }).props;
  props.onResponderRelease(point(50));
  expect(commit).not.toHaveBeenCalled();
  props.onResponderGrant(point(50));
  props.onResponderTerminate();
  props.onResponderRelease(point(50));
  expect(commit).not.toHaveBeenCalled();
  props.onResponderGrant(point(50));
  props.onResponderRelease(point(50));
  expect(commit.mock.calls).toEqual([[null, "3"]]);
  props.onResponderGrant(point(50));
  props.onResponderRelease(point(50));
  expect(commit.mock.calls).toHaveLength(1);
  props.onResponderGrant(point(15));
  props.onResponderMove(point(40));
  props.onResponderMove(point(85));
  expect(commit).toHaveBeenCalledTimes(1);
  props.onResponderRelease(point(85));
  await vi.waitFor(() =>
    expect(commit.mock.calls).toEqual([
      [null, "3"],
      ["5", null],
    ]),
  );
});

it("shows stars before layout and only cycles compact taps, regardless of tap position", async () => {
  const commit = vi.fn(async () => {});
  try {
    measuredWidth = 0;
    const first = RatingCell({ label, value: "3", commit }).props;
    expect(first.children.props.children).toHaveLength(5);
    expect(first.onStartShouldSetResponder()).toBe(false);
    measuredWidth = 60;
    for (const x of [1, 59]) {
      const compact = RatingCell({ label, value: "3", commit }).props;
      expect(compact.accessibilityHint).toBe("Tap to cycle through ratings.");
      compact.onResponderGrant(point(x));
      compact.onResponderRelease(point(x));
      compact.onResponderGrant(point(60 - x));
      compact.onResponderRelease(point(60 - x));
    }
    const compact = RatingCell({ label, value: "5", commit }).props;
    compact.onResponderGrant(point(2));
    compact.onResponderRelease(point(2));
    const dragged = RatingCell({ label, value: "2", commit }).props;
    dragged.onResponderGrant(point(2));
    dragged.onResponderRelease(point(55));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(commit.mock.calls).toEqual([
      ["4", "3"],
      ["4", "3"],
      [null, "5"],
    ]);
  } finally {
    measuredWidth = 100;
  }
});

it("uses the first local write as the base for a second quick tap, and retains real conflicts", async () => {
  const { Alert } = await import("react-native");
  vi.mocked(Alert.alert).mockClear();
  const t = (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => tIn("en", key, values);
  let actual = "3";
  const commit = vi.fn(async (value: string | null, base: unknown) => {
    if (actual !== base) throw new RatingConflict(actual);
    actual = value!;
  });
  const edit = ratingEdits();
  await Promise.all([edit("3", { tap: 4 }, commit, t), edit("3", { tap: 5 }, commit, t)]);
  expect(commit.mock.calls).toEqual([
    ["4", "3"],
    ["5", "4"],
  ]);
  expect(Alert.alert).not.toHaveBeenCalled();
  actual = "2";
  await edit("5", { tap: 1 }, commit, t);
  expect(Alert.alert).toHaveBeenCalledOnce();
});

it("does not queue a follow-up tap based on a rejected first local edit", async () => {
  const { Alert } = await import("react-native");
  vi.mocked(Alert.alert).mockClear();
  const t = (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => tIn("en", key, values);
  const commit = vi.fn(async () => {
    throw new RatingConflict("2");
  });
  const edit = ratingEdits();
  expect(await Promise.all([edit("3", { tap: 4 }, commit, t), edit("3", { tap: 5 }, commit, t)])).toEqual([false, false]);
  expect(commit).toHaveBeenCalledExactlyOnceWith("4", "3");
  expect(Alert.alert).toHaveBeenCalledOnce();
});

it("offers Keep Theirs and applies Replace with the refreshed value as its base", async () => {
  const { Alert } = await import("react-native");
  vi.mocked(Alert.alert).mockClear();
  const t = (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => tIn("en", key, values);
  const commit = vi.fn().mockRejectedValueOnce(new RatingConflict("2")).mockResolvedValue(undefined);
  await saveRating("3", "4", commit, t);
  const buttons = vi.mocked(Alert.alert).mock.calls[0]?.[2];
  expect(buttons?.map((button) => button.text)).toEqual([t("mobileDiscussion.keepServer"), t("mobileDatabase.replaceValue")]);
  expect(commit.mock.calls).toEqual([["4", "3"]]);
  buttons?.[1]?.onPress?.();
  expect(commit.mock.calls).toEqual([
    ["4", "3"],
    ["4", "2"],
  ]);

  vi.mocked(Alert.alert).mockClear();
  commit.mockRejectedValueOnce(new RatingConflict("4"));
  await saveRating("3", "4", commit, t);
  expect(Alert.alert).not.toHaveBeenCalled();
});
