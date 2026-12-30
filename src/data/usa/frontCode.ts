/**
 * Compact O(N) front-code codec for alphabetically sorted ASCII name frequency datasets.
 *
 * Wire format (`FrontCodedNamesPayload`):
 * - `n`: newline-delimited string where each entry is `<prefixLen><suffix>`
 *        relative to the immediately preceding decoded name.
 * - `c`: parallel array of positive integer cumulative birth counts.
 */

export interface FrontCodedNamesPayload {
  readonly n: string;
  readonly c: readonly number[];
}

export interface SortedNamesTable {
  readonly names: readonly string[];
  readonly counts: Uint32Array;
}

/**
 * Encodes a name->count map into a deterministic alphabetically sorted
 * front-coded `{ n, c }` payload.
 */
export function encodeFrontCodedNames(
  entries: Readonly<Record<string, number>>,
): FrontCodedNamesPayload {
  const names = Object.keys(entries).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lines = new Array<string>(names.length);
  const counts = new Array<number>(names.length);
  let prev = "";

  let i = 0;
  for (const name of names) {
    const count = entries[name];
    if (count === undefined || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid count for name "${name}": ${String(count)}`);
    }
    const maxPrefix = Math.min(prev.length, name.length);
    let prefixLen = 0;
    while (prefixLen < maxPrefix && prev.charCodeAt(prefixLen) === name.charCodeAt(prefixLen)) {
      prefixLen += 1;
    }
    lines[i] = `${prefixLen}${name.slice(prefixLen)}`;
    counts[i] = count;
    prev = name;
    i += 1;
  }

  return {
    n: lines.join("\n"),
    c: counts,
  };
}

/**
 * Decodes a front-coded `{ n, c }` payload in a single O(N) linear scan into a
 * frozen `Readonly<Record<string, number>>` lookup map.
 */
export function decodeFrontCodedNames(
  payload: FrontCodedNamesPayload,
): Readonly<Record<string, number>> {
  const encodedNames = payload.n;
  const counts = payload.c;
  const result: Record<string, number> = {};

  if (encodedNames.length === 0) {
    if (counts.length !== 0) {
      throw new Error(`Front-coded payload mismatch: 0 names vs ${counts.length} counts`);
    }
    return Object.freeze(result);
  }

  const totalLen = encodedNames.length;
  let pos = 0;
  let index = 0;
  let prev = "";

  while (pos < totalLen) {
    // Parse leading decimal prefix length without regex overhead
    let prefixLen = 0;
    let digits = 0;
    while (pos < totalLen) {
      const code = encodedNames.charCodeAt(pos);
      if (code < 48 || code > 57) break;
      prefixLen = prefixLen * 10 + (code - 48);
      digits += 1;
      pos += 1;
    }

    if (digits === 0 || prefixLen > prev.length) {
      throw new Error(
        `Malformed front-coded entry at index ${index}: invalid prefix length ${prefixLen}`,
      );
    }

    const suffixStart = pos;
    let newlinePos = encodedNames.indexOf("\n", pos);
    if (newlinePos === -1) {
      newlinePos = totalLen;
    }

    const suffix = encodedNames.slice(suffixStart, newlinePos);
    const name = prefixLen === 0 ? suffix : prev.slice(0, prefixLen) + suffix;
    const count = counts[index];
    if (count === undefined || !Number.isInteger(count) || count < 1) {
      throw new Error(`Missing or invalid count at index ${index} for name "${name}"`);
    }

    result[name] = count;
    prev = name;
    index += 1;
    pos = newlinePos + 1;
  }

  if (index !== counts.length) {
    throw new Error(`Front-coded payload mismatch: ${index} names vs ${counts.length} counts`);
  }

  return Object.freeze(result);
}

/**
 * Decodes a front-coded `{ n, c }` payload in a single O(N) linear scan into
 * parallel arrays (`{ names: readonly string[], counts: Uint32Array }`),
 * freezing `names` and validating strict lexicographical sort order.
 */
export function decodeFrontCodedNamesTable(payload: FrontCodedNamesPayload): SortedNamesTable {
  const encodedNames = payload.n;
  const counts = payload.c;
  const expectedLen = counts.length;

  if (encodedNames.length === 0) {
    if (expectedLen !== 0) {
      throw new Error(`Front-coded payload mismatch: 0 names vs ${expectedLen} counts`);
    }
    return Object.freeze({
      names: Object.freeze([] as string[]),
      counts: new Uint32Array(0),
    });
  }

  const names = new Array<string>(expectedLen);
  const countArray = new Uint32Array(expectedLen);
  const totalLen = encodedNames.length;
  let pos = 0;
  let index = 0;
  let prev = "";

  while (pos < totalLen) {
    // Parse leading decimal prefix length without regex overhead
    let prefixLen = 0;
    let digits = 0;
    while (pos < totalLen) {
      const code = encodedNames.charCodeAt(pos);
      if (code < 48 || code > 57) break;
      prefixLen = prefixLen * 10 + (code - 48);
      digits += 1;
      pos += 1;
    }

    if (digits === 0 || prefixLen > prev.length) {
      throw new Error(
        `Malformed front-coded entry at index ${index}: invalid prefix length ${prefixLen}`,
      );
    }

    const suffixStart = pos;
    let newlinePos = encodedNames.indexOf("\n", pos);
    if (newlinePos === -1) {
      newlinePos = totalLen;
    }

    const suffix = encodedNames.slice(suffixStart, newlinePos);
    const name = prefixLen === 0 ? suffix : prev.slice(0, prefixLen) + suffix;

    if (index > 0 && name <= prev) {
      throw new Error(
        `Front-coded payload out of strict lexicographical order at index ${index}: "${name}" after "${prev}"`,
      );
    }

    const count = counts[index];
    if (count === undefined || !Number.isInteger(count) || count < 1 || count > 0xffffffff) {
      throw new Error(`Missing or invalid count at index ${index} for name "${name}"`);
    }

    names[index] = name;
    countArray[index] = count;
    prev = name;
    index += 1;
    pos = newlinePos + 1;
  }

  if (index !== expectedLen) {
    throw new Error(`Front-coded payload mismatch: ${index} names vs ${expectedLen} counts`);
  }

  return Object.freeze({
    names: Object.freeze(names),
    counts: countArray,
  });
}
