import type { InkPoint, Stroke } from "../src/index.ts";

function makeStroke(points: InkPoint[]): Stroke {
  return { ink: "pen", color: "default", width: 3, blend: "normal", t0: 0, points };
}

function strokeFromTriples(points: readonly [number, number, number][]): Stroke {
  return makeStroke(points.map(([x, y, w], dt) => ({ x: x + 0.031, y: y + 0.043, w, dt })));
}

export function handwriting(count: number, phase = 0): Stroke {
  return makeStroke(
    Array.from({ length: count }, (_, dt) => {
      const t = dt * 0.28 + phase;
      return {
        x: 0.83 * dt + 1.5 * Math.sin(t) + 0.031,
        y: 3 * Math.sin(t) + 1.5 * Math.sin(2.1 * t) + 0.043,
        w: 2.4 + 0.8 * Math.cos(0.7 * t),
        dt,
      };
    }),
  );
}

export function outlineCorpus(): [string, Stroke][] {
  let state = 0x961cc227;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  return [
    ["Dot", strokeFromTriples([[0, 0, 2]])],
    [
      "Two samples",
      strokeFromTriples([
        [-10, 0, 2],
        [10, 0.2, 8],
      ]),
    ],
    [
      "Acute hairpin",
      strokeFromTriples([
        [0, 0, 2],
        [20, 0, 3],
        [0, 0.6, 2],
      ]),
    ],
    [
      "Exact reversal",
      strokeFromTriples([
        [0, 0, 2],
        [20, 0, 3],
        [0, 0, 2],
      ]),
    ],
    [
      "Wide tight turn",
      strokeFromTriples([
        [0, 0, 30],
        [9, 0, 30],
        [9, 4, 30],
        [2, 4, 30],
        [2, 10, 30],
      ]),
    ],
    [
      "Width peak at a bend",
      strokeFromTriples([
        [-12, 0, 2],
        [0, 0, 18],
        [2, 12, 2],
      ]),
    ],
    [
      "Contained width peak",
      strokeFromTriples([
        [-2, 0, 2],
        [0, 0, 18],
        [0, 2, 2],
      ]),
    ],
    [
      "Abrupt width valley",
      strokeFromTriples([
        [-12, 0, 18],
        [0, 0, 2],
        [2, 12, 18],
      ]),
    ],
    [
      "Coincident samples",
      strokeFromTriples([
        [-10, 1, 2],
        [0, 0, 2],
        [0, 0, 7],
        [0, 0, 4],
        [10, 1, 2],
      ]),
    ],
    [
      "All coincident",
      strokeFromTriples([
        [0, 0, 2],
        [0, 0, 6],
        [0, 0, 4],
        [0, 0, 4],
      ]),
    ],
    [
      "Self-crossing",
      strokeFromTriples([
        [-12, 8, 2],
        [12, -8, 4],
        [12, 8, 2],
        [-12, -8, 4],
        [-12, 8, 3],
      ]),
    ],
    ["Loop", strokeFromTriples(Array.from({ length: 19 }, (_, i) => [8 * Math.cos((i * Math.PI) / 9), 8 * Math.sin((i * Math.PI) / 9), 2]))],
    ...Array.from({ length: 5 }, (_, i): [string, Stroke] => [`Handwriting ${i + 1}`, handwriting(30, i * 0.4)]),
    ...Array.from({ length: 12 }, (_, i): [string, Stroke] => {
      let x = 0;
      let y = 0;
      const points = Array.from({ length: 20 + i }, (_, dt) => {
        x += 16 * random() - 8;
        y += 16 * random() - 8;
        return { x, y, w: 0.5 + 15 * random(), dt };
      });
      return [`Seeded random ${i + 1}`, makeStroke(points)];
    }),
  ];
}
