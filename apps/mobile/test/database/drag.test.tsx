// Touch and hold while others change the same board: what is lifted can go before the finger moves.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Lifted, useDrag } from "../../src/database/drag/useDrag";
import { HoldLive } from "../../src/database/HoldLive";
import { LiveCopies, liveTiming } from "../../src/database/model/live";
import { nativeRoot } from "./native-tree";

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  class ValueXY {
    setValue() {}
  }
  return { Animated: { ValueXY }, View: native("View"), Pressable: native("Pressable") };
});
const { View, Pressable } = await import("react-native");

const { interval, spacing } = liveTiming;
let frames: (() => void)[] = [];
let root: ReturnType<typeof nativeRoot>;
let asks = 0;
const drops: [string, string][] = [];
beforeEach(() => {
  frames = [];
  asks = drops.length = 0;
  Object.assign(liveTiming, { interval: 5, spacing: 5 });
  root = nativeRoot();
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => (frames[id - 1] = () => {}));
  const live = new LiveCopies({ ready: () => true, ask: async () => (asks++, "current") });
  stop = live.watch({ databaseId: "board" }, { allowed: () => true, lost: () => {} });
});
let stop = () => {};
afterEach(async () => {
  stop();
  Object.assign(liveTiming, { interval, spacing });
  await root.unmount();
  vi.unstubAllGlobals();
});
const frame = () => act(async () => frames.splice(0).forEach((run) => run()));
/** Whether what others change is asked for. */
const follows = async () => {
  await new Promise((done) => setTimeout(done, 20));
  const before = asks;
  await new Promise((done) => setTimeout(done, 40));
  return asks > before;
};

/** Cards that stand 100 points below each other in the order they have now. */
function Board({ cards }: { cards: readonly string[] }) {
  const { drag, over, lift, release, handlers } = useDrag<string, string>({
    spotAt: (_x, y) => cards[Math.floor(y / 100)],
    sameSpot: (a, b) => a === b,
    drop: (card, spot) => void drops.push([card, spot]),
  });
  return (
    <View {...handlers} testID={[drag ?? "-", over ?? "-"].join()}>
      {cards.map((card) => (
        <Pressable key={card} testID={card} onLongPress={(event) => lift(card, event, 100)} onPressOut={release}>
          {drag === card && <Lifted release={release} />}
        </Pressable>
      ))}
    </View>
  );
}
const board = () => root.container.all().find(({ props }) => props.onResponderMove)!.props;
const touch = (pageY: number) => ({ nativeEvent: { pageX: 10, pageY, locationX: 10, locationY: 10 }, target: null });
const lift = (card: string, y: number) =>
  act(async () =>
    root.container
      .all()
      .find(({ props }) => props.testID === card)!
      .props.onLongPress(touch(y)),
  );
const move = (y: number) =>
  act(async () => {
    board().onResponderGrant();
    board().onResponderMove(touch(y));
  });

it("ends the drag when the lifted card goes before the finger moves, sends nothing and follows again", async () => {
  await root.render(<Board cards={["a", "b", "c"]} />);
  await lift("b", 150);
  expect(board().testID).toBe("b,b");
  expect(await follows()).toBe(false);
  await root.render(<Board cards={["a", "c"]} />);
  await frame();
  expect(board().testID).toBe("-,-");
  expect(await follows()).toBe(true);
  // The finger is still down, and then lifts.
  await move(50);
  expect(board().testID).toBe("-,-");
  await act(async () => board().onResponderRelease());
  expect(drops).toEqual([]);
});

it("drops a card on what is under the finger when it lifts, not on what was there when it last moved", async () => {
  await root.render(<Board cards={["a", "b", "c"]} />);
  await lift("a", 50);
  await move(150);
  expect(board().testID).toBe("a,b");
  // The board scrolled the lifted card away, or it went: the board has the touch by now.
  await root.render(<Board cards={["b", "c"]} />);
  await frame();
  expect(board().testID).toBe("a,b");
  await act(async () => board().onResponderRelease());
  expect(drops).toEqual([["a", "c"]]);
  expect(board().testID).toBe("-,-");
  expect(await follows()).toBe(true);
});

it("moves nothing when a held card is let go where it is, or the touch is taken away", async () => {
  await root.render(<Board cards={["a", "b"]} />);
  await lift("a", 50);
  await act(async () =>
    root.container
      .all()
      .find(({ props }) => props.testID === "a")!
      .props.onPressOut(),
  );
  await frame();
  expect(board().testID).toBe("-,-");
  await lift("a", 50);
  await move(150);
  await act(async () => board().onResponderTerminate());
  expect([board().testID, drops]).toEqual(["-,-", []]);
  expect(await follows()).toBe(true);
});

it("keeps what is on screen while an editor is open beside it", async () => {
  await root.render(<HoldLive />);
  expect(await follows()).toBe(false);
  await root.render(null);
  expect(await follows()).toBe(true);
});
