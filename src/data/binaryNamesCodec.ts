/**
 * Shared, country-agnostic NFCB v1 binary & front-coded codec for alphabetically
 * sorted ASCII/UTF-8 name frequency datasets.
 *
 * JSON wire format (`FrontCodedNamesPayload`):
 * - `n`: newline-delimited string where each entry is `<prefixLen><suffix>`
 *        relative to the immediately preceding decoded name.
 * - `c`: parallel array of positive integer cumulative counts.
 *
 * Compact binary format (NFCB v1):
 * - Bytes 0..3:  Magic bytes `"NFCB"` (`0x4e, 0x46, 0x43, 0x42`)
 * - Byte  4:     Format version (`0x01`)
 * - Bytes 5..8:  Unsigned 32-bit little-endian entry count
 * - Names:       Raw UTF-8 bytes of the newline-delimited front-coded names string (empty if count === 0)
 * - Separator:   Single `0x00` byte
 * - Counts:      `entryCount` unsigned LEB128 varints (each `1..0xffffffff`)
 */

interface FrontCodedNamesPayload {
  readonly n: string;
  readonly c: readonly number[];
}

export interface SortedNamesTable {
  readonly names: readonly string[];
  readonly counts: Uint32Array;
}

export const BINARY_NAMES_MAGIC = Object.freeze([0x4e, 0x46, 0x43, 0x42] as const);
export const BINARY_NAMES_VERSION = 1;
export const BINARY_NAMES_HEADER_BYTES = 9;
const BINARY_NAMES_SEPARATOR = 0x00;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface ParsedBinarySections {
  readonly entryCount: number;
  readonly encodedNames: string;
  readonly countsOffset: number;
}

function parseBinaryHeaderAndNames(bytes: Uint8Array): ParsedBinarySections {
  if (bytes.byteLength < BINARY_NAMES_HEADER_BYTES + 1) {
    throw new Error(
      `Malformed binary names payload: expected at least ${BINARY_NAMES_HEADER_BYTES + 1} bytes, got ${bytes.byteLength}`,
    );
  }

  for (let i = 0; i < BINARY_NAMES_MAGIC.length; i += 1) {
    if (bytes[i] !== BINARY_NAMES_MAGIC[i]) {
      throw new Error("Malformed binary names payload: invalid magic header");
    }
  }

  const version = bytes[4];
  if (version !== BINARY_NAMES_VERSION) {
    throw new Error(`Unsupported binary names payload version: ${version}`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entryCount = view.getUint32(5, true);

  const separatorIndex = bytes.indexOf(BINARY_NAMES_SEPARATOR, BINARY_NAMES_HEADER_BYTES);
  if (separatorIndex === -1) {
    throw new Error("Malformed binary names payload: missing 0x00 separator byte");
  }

  const namesSlice = bytes.subarray(BINARY_NAMES_HEADER_BYTES, separatorIndex);
  let encodedNames: string;
  try {
    encodedNames = namesSlice.byteLength === 0 ? "" : utf8Decoder.decode(namesSlice);
  } catch {
    // benign-catch: convert TextDecoder TypeError into a consistent payload validation error
    throw new Error("Malformed binary names payload: invalid UTF-8 in names section");
  }

  return {
    entryCount,
    encodedNames,
    countsOffset: separatorIndex + 1,
  };
}

/**
 * Encodes a front-coded `{ n, c }` payload into the versioned NFCB v1 compact binary format.
 */
export function encodeFrontCodedBinary(payload: FrontCodedNamesPayload): Uint8Array {
  const encodedNames = payload.n;
  const counts = payload.c;
  const entryCount = counts.length;

  if (entryCount > 0xffffffff) {
    throw new Error(`Too many entries for binary format: ${entryCount}`);
  }

  if (encodedNames.includes("\0")) {
    throw new Error("Front-coded names payload must not contain NUL bytes");
  }

  const namesBytes =
    encodedNames.length === 0 ? new Uint8Array(0) : utf8Encoder.encode(encodedNames);
  const maxByteLength = BINARY_NAMES_HEADER_BYTES + namesBytes.byteLength + 1 + entryCount * 5;
  const output = new Uint8Array(maxByteLength);

  // Header: magic (4) + version (1) + uint32 LE entryCount (4)
  output[0] = BINARY_NAMES_MAGIC[0];
  output[1] = BINARY_NAMES_MAGIC[1];
  output[2] = BINARY_NAMES_MAGIC[2];
  output[3] = BINARY_NAMES_MAGIC[3];
  output[4] = BINARY_NAMES_VERSION;
  new DataView(output.buffer).setUint32(5, entryCount, true);

  let pos = BINARY_NAMES_HEADER_BYTES;
  output.set(namesBytes, pos);
  pos += namesBytes.byteLength;
  output[pos] = BINARY_NAMES_SEPARATOR;
  pos += 1;

  for (let i = 0; i < entryCount; i += 1) {
    const count = counts[i];
    if (count === undefined || !Number.isInteger(count) || count < 1 || count > 0xffffffff) {
      throw new Error(`Missing or invalid count at index ${i}`);
    }
    let remaining = count >>> 0;
    while (remaining >= 0x80) {
      output[pos] = (remaining & 0x7f) | 0x80;
      pos += 1;
      remaining >>>= 7;
    }
    output[pos] = remaining;
    pos += 1;
  }

  return output.slice(0, pos);
}

/**
 * Decodes a compact NFCB v1 binary front-coded payload in a single O(N) linear scan into
 * parallel arrays (`{ names: readonly string[], counts: Uint32Array }`),
 * freezing `names` and validating strict lexicographical sort order and varint counts.
 */
export function decodeFrontCodedBinaryTable(bytes: Uint8Array): SortedNamesTable {
  const { entryCount, encodedNames, countsOffset } = parseBinaryHeaderAndNames(bytes);

  if (encodedNames.length === 0) {
    if (entryCount !== 0 || countsOffset !== bytes.byteLength) {
      throw new Error(
        `Front-coded binary payload mismatch: 0 names vs ${entryCount} declared counts`,
      );
    }
    return Object.freeze({
      names: Object.freeze([] as string[]),
      counts: new Uint32Array(0),
    });
  }

  const names = new Array<string>(entryCount);
  const countArray = new Uint32Array(entryCount);
  const totalLen = encodedNames.length;
  const bytesLen = bytes.byteLength;
  let pos = 0;
  let countPos = countsOffset;
  let index = 0;
  let prev = "";

  while (pos < totalLen) {
    if (index >= entryCount) {
      throw new Error(`Front-coded binary payload mismatch: more than ${entryCount} names`);
    }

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

    let count = 0;
    let shift = 0;
    while (true) {
      if (countPos >= bytesLen) {
        throw new Error(`Truncated varint count at index ${index} for name "${name}"`);
      }
      const byte = bytes[countPos];
      if (byte === undefined) {
        throw new Error(`Truncated varint count at index ${index} for name "${name}"`);
      }
      countPos += 1;
      if (shift === 28 && (byte & 0xf0) !== 0) {
        throw new Error(`Varint count overflow at index ${index} for name "${name}"`);
      }
      count |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        break;
      }
      shift += 7;
      if (shift > 28) {
        throw new Error(`Varint count overflow at index ${index} for name "${name}"`);
      }
    }

    const unsignedCount = count >>> 0;
    if (unsignedCount < 1) {
      throw new Error(`Missing or invalid count at index ${index} for name "${name}"`);
    }

    names[index] = name;
    countArray[index] = unsignedCount;
    prev = name;
    index += 1;
    pos = newlinePos + 1;
  }

  if (index !== entryCount) {
    throw new Error(`Front-coded binary payload mismatch: ${index} names vs ${entryCount} counts`);
  }

  if (countPos !== bytesLen) {
    throw new Error(
      `Malformed binary names payload: ${bytesLen - countPos} trailing unread bytes after counts`,
    );
  }

  return Object.freeze({
    names: Object.freeze(names),
    counts: countArray,
  });
}

/**
 * Decodes a compact NFCB v1 binary front-coded payload in a single O(N) linear scan into
 * a frozen `Readonly<Record<string, number>>` lookup map with strict order and count validation.
 */
export function decodeFrontCodedBinaryNames(bytes: Uint8Array): Readonly<Record<string, number>> {
  const table = decodeFrontCodedBinaryTable(bytes);
  const result: Record<string, number> = {};
  const { names, counts } = table;
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    const count = counts[i];
    if (name !== undefined && count !== undefined) {
      result[name] = count;
    }
  }
  return Object.freeze(result);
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
