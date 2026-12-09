// Short identifiers only. Reject unpaired surrogates instead of replacing them.
export function encodeUtf8(value: string): number[] {
  const bytes: number[] = [];
  for (const scalar of value) {
    const code = scalar.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code >= 0xd800 && code <= 0xdfff) throw new RangeError("Ink contains an unpaired surrogate");
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return bytes;
}

export function decodeUtf8(bytes: Uint8Array, start: number, end: number): string | undefined {
  let value = "";
  while (start < end) {
    const first = bytes[start++];
    if (first < 0x80) {
      value += String.fromCharCode(first);
      continue;
    }
    const length = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
    if (length === 0 || start + length - 1 > end) return undefined;
    let code = first & (0x7f >> length);
    for (let index = 1; index < length; index++) {
      const next = bytes[start++];
      if ((next & 0xc0) !== 0x80) return undefined;
      code = code * 64 + (next & 63);
    }
    const minimum = length === 2 ? 0x80 : length === 3 ? 0x800 : 0x10000;
    if (code < minimum || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff) return undefined;
    value += String.fromCodePoint(code);
  }
  return value;
}
