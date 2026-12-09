export type Value = null | boolean | number | string | readonly Value[] | { readonly [key: string]: Value };

type Sample = () => Value | Promise<Value>;

export type RuntimeCase = {
  name: string;
  sample: Sample;
  expected?: Value;
  compare: boolean;
};

export type RuntimeResult = {
  name: string;
  compare: boolean;
  value?: Value;
  error?: string;
};

export function defineCorpus(
  area: string,
  register: (test: (name: string, sample: Sample, expected?: Value) => void, fact: (name: string, sample: Sample) => void) => void,
): RuntimeCase[] {
  const cases: RuntimeCase[] = [];
  register(
    (name, sample, expected) => cases.push({ name: `${area} / ${name}`, sample, expected, compare: true }),
    (name, sample) => cases.push({ name: `${area} / ${name}`, sample, compare: false }),
  );
  return cases;
}

function canonical(value: Value): string {
  return JSON.stringify(value, (_, member: Value) => {
    if (member && typeof member === "object" && !Array.isArray(member)) {
      return Object.fromEntries(Object.entries(member).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return member;
  });
}

export async function runCase(test: RuntimeCase): Promise<RuntimeResult> {
  const result: RuntimeResult = { name: test.name, compare: test.compare };
  try {
    result.value = await test.sample();
    if (result.value === undefined) throw new Error("Return a JSON value from the sample.");
    if (test.expected !== undefined && canonical(result.value) !== canonical(test.expected)) {
      result.error = `Expected ${canonical(test.expected)}, received ${canonical(result.value)}`;
    }
  } catch (error) {
    result.error = String(error);
  }
  return result;
}

export const toHex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
export const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
