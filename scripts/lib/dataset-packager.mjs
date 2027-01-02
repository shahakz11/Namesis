/**
 * Shared, country-agnostic dataset packager for Namesis.
 *
 * Provides reusable:
 * - Pure-Node ZIP archive entry extraction (`readZipEntries`)
 * - Front-coded `{ n, c }` encoding (`encodeFrontCoded`)
 * - NFCB v1 compact binary encoding (`encodeFrontCodedBinary`)
 * - Deterministic round-trip binary verification (`verifyFrontCodedBinary`)
 * - Unisex name set derivation (`deriveUnisexNames`)
 * - Brotli insights compression (`compressInsightsBrotli`)
 * - Deterministic TypeScript metadata & unisex set rendering
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { brotliCompressSync, inflateRawSync, constants as zlibConstants } from "node:zlib";

export const BINARY_NAMES_MAGIC = Object.freeze([0x4e, 0x46, 0x43, 0x42]);
export const BINARY_NAMES_VERSION = 1;
export const BINARY_NAMES_HEADER_BYTES = 9;
export const BINARY_NAMES_SEPARATOR = 0x00;

export const DEFAULT_UNISEX_MIN_TOTAL = 1_000;
export const DEFAULT_UNISEX_MIN_MINORITY_RATIO = 0.1;

const COMBINING_MARKS_REGEX = /[\u0300-\u036f]/g;
const NON_NFD_FOLD_MAP = Object.freeze({
  æ: "ae",
  Æ: "AE",
  œ: "oe",
  Œ: "OE",
  ø: "o",
  Ø: "O",
  ł: "l",
  Ł: "L",
  ß: "ss",
  ẞ: "SS",
  ð: "d",
  Ð: "D",
  þ: "th",
  Þ: "TH",
  đ: "d",
  Đ: "D",
  ı: "i",
});

const LATIN_REPEATED_CHAR_REGEX = /(.)\1{3,}/i;
const LATIN_ROMAN_NUMERAL_SET = new Set(["ii", "iii", "iv"]);
const LATIN_SPACED_INITIAL_PAIR_REGEX = /^[a-z] [a-z]$/;
const ASCII_SINGLE_WORD_REGEX = /^[a-z]+$/;

/**
 * Shared bilingual (English + French) clerical placeholder tokens excluded across
 * all Latin-script country datasets. Sorted in strict UTF-16 code-unit order.
 */
export const SHARED_CLERICAL_PLACEHOLDERS = Object.freeze([
  "Anon",
  "Anonyme",
  "Baby",
  "Babyboy",
  "Babygirl",
  "Boy",
  "Bébé",
  "Child",
  "Enfant",
  "Female",
  "Fille",
  "Fnu",
  "Garçon",
  "Girl",
  "Inconnu",
  "Inconnue",
  "Infant",
  "Male",
  "Newborn",
  "Non Renseigné",
  "Noname",
  "Not Stated",
  "Notnamed",
  "Nouveau-Né",
  "Other",
  "Sans Prénom",
  "Twin",
  "Unborn",
  "Unk",
  "Unknown",
  "Unnamed",
]);

/**
 * Folds Latin diacritics and non-NFD ligatures (æ, œ, ø, ł, ß, ð, þ, đ) into
 * lowercase ASCII for deterministic comparison and deduplication keys.
 *
 * @param {string} input
 * @returns {string}
 */
export function foldLatinForKey(input) {
  const str = String(input ?? "");
  let preFolded = "";
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    preFolded += NON_NFD_FOLD_MAP[ch] ?? ch;
  }
  return preFolded.normalize("NFD").replace(COMBINING_MARKS_REGEX, "").toLowerCase();
}

const SHARED_PLACEHOLDER_FOLDED_SET = new Set(
  SHARED_CLERICAL_PLACEHOLDERS.map((name) => foldLatinForKey(name)),
);

/**
 * Merges `SHARED_CLERICAL_PLACEHOLDERS` with optional source-specific placeholder
 * tokens into a frozen, deduplicated, lexicographically sorted array.
 *
 * When `options.asciiOnly` is `true` (e.g. for ASCII-only datasets like US SSA),
 * each token is folded to ASCII, non-word tokens (spaces/hyphens) are omitted,
 * and remaining tokens are TitleCased (`"Bébé"` -> `"Bebe"`).
 *
 * @param {Iterable<string>} [extraPlaceholders]
 * @param {{ asciiOnly?: boolean }} [options]
 * @returns {readonly string[]}
 */
export function mergeClericalPlaceholders(extraPlaceholders = [], options = {}) {
  const asciiOnly = options.asciiOnly === true;
  const merged = new Set();

  for (const token of [...SHARED_CLERICAL_PLACEHOLDERS, ...extraPlaceholders]) {
    if (asciiOnly) {
      const folded = foldLatinForKey(token);
      if (!ASCII_SINGLE_WORD_REGEX.test(folded)) continue;
      merged.add(folded[0].toUpperCase() + folded.slice(1));
    } else {
      merged.add(token);
    }
  }

  return Object.freeze(sortLexicographically(merged));
}

/**
 * Creates a reusable Latin-script name hygiene validator with precomputed
 * placeholder and allowlist sets (avoiding per-row Set allocations during
 * large dataset builds).
 *
 * Rejects:
 * - 4+ consecutive repeated characters (`/(.)\1{3,}/i`, e.g. `Olivierxxxxxxxxxxxxx`)
 * - Standalone Roman numerals (`ii`, `iii`, `iv`)
 * - Spaced single-letter initial pairs (`/^[a-z] [a-z]$/`, e.g. `A J`, `C J`)
 * - Clerical placeholders (merged shared + `extraPlaceholders`, respecting `allowlist`)
 *
 * @param {{
 *   extraPlaceholders?: Iterable<string>;
 *   includeSharedPlaceholders?: boolean;
 *   allowlist?: Iterable<string>;
 *   checkPlaceholders?: boolean;
 * }} [options]
 */
export function createLatinHygieneValidator(options = {}) {
  const includeShared = options.includeSharedPlaceholders !== false;
  const checkPlaceholders = options.checkPlaceholders !== false;

  const placeholderFoldedSet = new Set(includeShared ? SHARED_PLACEHOLDER_FOLDED_SET : []);
  if (options.extraPlaceholders) {
    for (const token of options.extraPlaceholders) {
      placeholderFoldedSet.add(foldLatinForKey(token));
    }
  }

  const allowlistFoldedSet = new Set();
  if (options.allowlist) {
    for (const token of options.allowlist) {
      allowlistFoldedSet.add(foldLatinForKey(token));
    }
  }

  return function validateToken(name) {
    const normalized = String(name ?? "")
      .trim()
      .replace(/\s+/g, " ");
    const folded = foldLatinForKey(normalized);

    if (LATIN_REPEATED_CHAR_REGEX.test(folded)) {
      return { valid: false, reason: "repeated_chars", folded };
    }
    if (LATIN_ROMAN_NUMERAL_SET.has(folded)) {
      return { valid: false, reason: "roman_numeral", folded };
    }
    if (LATIN_SPACED_INITIAL_PAIR_REGEX.test(folded)) {
      return { valid: false, reason: "spaced_initial_pair", folded };
    }
    if (checkPlaceholders && !allowlistFoldedSet.has(folded) && placeholderFoldedSet.has(folded)) {
      return { valid: false, reason: "placeholder", folded };
    }

    return { valid: true, folded };
  };
}

const DEFAULT_LATIN_HYGIENE_VALIDATOR = createLatinHygieneValidator();
const STRUCTURAL_ONLY_HYGIENE_VALIDATOR = createLatinHygieneValidator({
  checkPlaceholders: false,
});

/**
 * Validates a single Latin-script name token against shared hygiene rules.
 *
 * @param {string} name
 * @param {{
 *   extraPlaceholders?: Iterable<string>;
 *   includeSharedPlaceholders?: boolean;
 *   allowlist?: Iterable<string>;
 *   checkPlaceholders?: boolean;
 * }} [options]
 */
export function validateLatinNameToken(name, options) {
  if (!options) {
    return DEFAULT_LATIN_HYGIENE_VALIDATOR(name);
  }
  if (
    options.checkPlaceholders === false &&
    !options.extraPlaceholders &&
    !options.allowlist &&
    options.includeSharedPlaceholders !== false
  ) {
    return STRUCTURAL_ONLY_HYGIENE_VALIDATOR(name);
  }
  return createLatinHygieneValidator(options)(name);
}

/**
 * Extracts entries from a standard ZIP archive buffer using Node's built-in `zlib`.
 * Supports stored (method 0) and deflate (method 8) entries.
 *
 * @param {Buffer} zipBuffer
 * @param {(fileName: string) => boolean} [filter]
 * @returns {Array<{ fileName: string; data: Buffer }>}
 */
export function readZipEntries(zipBuffer, filter) {
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory record not found");
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory entry at offset ${cursor}`);
    }
    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const fileNameLength = zipBuffer.readUInt16LE(cursor + 28);
    const extraLength = zipBuffer.readUInt16LE(cursor + 30);
    const commentLength = zipBuffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const fileName = zipBuffer.subarray(cursor + 46, cursor + 46 + fileNameLength).toString("utf8");
    cursor += 46 + fileNameLength + extraLength + commentLength;

    if (filter && !filter(fileName)) {
      continue;
    }

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for "${fileName}"`);
    }
    const localNameLength = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (compressionMethod === 0) {
      data = compressedData;
    } else if (compressionMethod === 8) {
      data = inflateRawSync(compressedData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${fileName}"`);
    }

    entries.push({ fileName, data });
  }

  return entries;
}

/**
 * Sorts strings in strict UTF-16 code-unit lexicographical order matching binary search.
 */
export function sortLexicographically(names) {
  return Array.from(names).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Derives unisex names deterministically from male/female cumulative counts,
 * sorted descending by total births then lexicographically.
 */
export function deriveUnisexNames(
  sortedNames,
  filteredCounts,
  maleCounts,
  femaleCounts,
  options = {},
) {
  const minTotal = options.minTotal ?? DEFAULT_UNISEX_MIN_TOTAL;
  const minMinorityRatio = options.minMinorityRatio ?? DEFAULT_UNISEX_MIN_MINORITY_RATIO;

  return sortedNames
    .filter((name) => {
      const total = filteredCounts.get(name) ?? 0;
      if (total < minTotal) return false;
      const m = maleCounts.get(name) ?? 0;
      const f = femaleCounts.get(name) ?? 0;
      if (m <= 0 || f <= 0) return false;
      return Math.min(m, f) / total >= minMinorityRatio;
    })
    .sort((a, b) => {
      const diff = (filteredCounts.get(b) ?? 0) - (filteredCounts.get(a) ?? 0);
      if (diff !== 0) return diff;
      return a < b ? -1 : a > b ? 1 : 0;
    });
}

/**
 * Encodes sorted names + counts into a compact front-coded `{ n, c }` payload.
 * Each line in `n` is `<commonPrefixLen><suffix>` joined by `\n`.
 */
export function encodeFrontCoded(sortedNames, countsMap) {
  const lines = new Array(sortedNames.length);
  const counts = new Array(sortedNames.length);
  let prev = "";

  for (let i = 0; i < sortedNames.length; i += 1) {
    const name = sortedNames[i];
    if (i > 0 && name <= prev) {
      throw new Error(
        `Names must be in strict lexicographical order: "${name}" after "${prev}" at index ${i}`,
      );
    }
    const maxPrefix = Math.min(prev.length, name.length);
    let prefixLen = 0;
    while (prefixLen < maxPrefix && prev.charCodeAt(prefixLen) === name.charCodeAt(prefixLen)) {
      prefixLen += 1;
    }
    lines[i] = `${prefixLen}${name.slice(prefixLen)}`;
    counts[i] = countsMap.get(name);
    prev = name;
  }

  return {
    n: lines.join("\n"),
    c: counts,
  };
}

/**
 * Encodes a front-coded `{ n, c }` payload into the versioned NFCB v1 compact binary format:
 * - Bytes 0..3: Magic `"NFCB"` (`0x4e, 0x46, 0x43, 0x42`)
 * - Byte  4:    Version (`0x01`)
 * - Bytes 5..8: Unsigned 32-bit little-endian entry count
 * - Names:      Raw UTF-8 front-coded names string
 * - Separator:  Single `0x00` byte
 * - Counts:     Unsigned LEB128 varint counts
 */
export function encodeFrontCodedBinary(payload) {
  const encodedNames = payload.n;
  const counts = payload.c;
  const entryCount = counts.length;

  if (entryCount > 0xffffffff) {
    throw new Error(`Too many entries for binary format: ${entryCount}`);
  }
  if (encodedNames.includes("\0")) {
    throw new Error("Front-coded names payload must not contain NUL bytes");
  }

  const namesBytes = Buffer.from(encodedNames, "utf8");
  const maxByteLength = BINARY_NAMES_HEADER_BYTES + namesBytes.byteLength + 1 + entryCount * 5;
  const output = new Uint8Array(maxByteLength);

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
    if (!Number.isInteger(count) || count < 1 || count > 0xffffffff) {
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
 * Deterministically verifies a compact NFCB v1 binary payload by decoding it back
 * with strict UTF-8 validation and asserting exact equivalence with `sortedNames`
 * and `countsMap`.
 */
export function verifyFrontCodedBinary(bytes, sortedNames, countsMap) {
  if (bytes.byteLength < BINARY_NAMES_HEADER_BYTES + 1) {
    throw new Error("Binary dataset verification failed: truncated header");
  }
  for (let i = 0; i < BINARY_NAMES_MAGIC.length; i += 1) {
    if (bytes[i] !== BINARY_NAMES_MAGIC[i]) {
      throw new Error("Binary dataset verification failed: invalid magic header");
    }
  }
  if (bytes[4] !== BINARY_NAMES_VERSION) {
    throw new Error(`Binary dataset verification failed: unexpected version ${bytes[4]}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entryCount = view.getUint32(5, true);
  if (entryCount !== sortedNames.length) {
    throw new Error(
      `Binary dataset verification failed: entry count ${entryCount} !== ${sortedNames.length}`,
    );
  }
  const separatorIndex = bytes.indexOf(BINARY_NAMES_SEPARATOR, BINARY_NAMES_HEADER_BYTES);
  if (separatorIndex === -1) {
    throw new Error("Binary dataset verification failed: missing separator byte");
  }

  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
  const encodedNames = utf8Decoder.decode(
    bytes.subarray(BINARY_NAMES_HEADER_BYTES, separatorIndex),
  );

  let pos = 0;
  let countPos = separatorIndex + 1;
  let index = 0;
  let prev = "";

  while (pos < encodedNames.length) {
    let prefixLen = 0;
    let digits = 0;
    while (pos < encodedNames.length) {
      const code = encodedNames.charCodeAt(pos);
      if (code < 48 || code > 57) break;
      prefixLen = prefixLen * 10 + (code - 48);
      digits += 1;
      pos += 1;
    }
    if (digits === 0 || prefixLen > prev.length) {
      throw new Error(`Binary dataset verification failed: invalid prefix at index ${index}`);
    }
    let newlinePos = encodedNames.indexOf("\n", pos);
    if (newlinePos === -1) newlinePos = encodedNames.length;
    const suffix = encodedNames.slice(pos, newlinePos);
    const name = prefixLen === 0 ? suffix : prev.slice(0, prefixLen) + suffix;

    if (index > 0 && name <= prev) {
      throw new Error(
        `Binary dataset verification failed: out of strict lexicographical order at index ${index}: "${name}" after "${prev}"`,
      );
    }

    let count = 0;
    let shift = 0;
    while (true) {
      if (countPos >= bytes.byteLength) {
        throw new Error(`Binary dataset verification failed: truncated varint at index ${index}`);
      }
      const byte = bytes[countPos];
      countPos += 1;
      if (shift === 28 && (byte & 0xf0) !== 0) {
        throw new Error(`Binary dataset verification failed: varint overflow at index ${index}`);
      }
      count |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    const unsignedCount = count >>> 0;
    const expectedName = sortedNames[index];
    const expectedCount = countsMap.get(expectedName);
    if (name !== expectedName || unsignedCount !== expectedCount) {
      throw new Error(
        `Binary dataset verification mismatch at index ${index}: got (${name}, ${unsignedCount}) expected (${expectedName}, ${expectedCount})`,
      );
    }
    prev = name;
    index += 1;
    pos = newlinePos + 1;
  }

  if (index !== entryCount || countPos !== bytes.byteLength) {
    throw new Error(
      `Binary dataset verification failed: decoded ${index}/${entryCount} entries, cursor ${countPos}/${bytes.byteLength}`,
    );
  }
}

/**
 * Encodes sorted names + counts to verified NFCB v1 binary bytes and front-coded payload.
 */
export function packageFrontCodedBinary(sortedNames, countsMap) {
  const payload = encodeFrontCoded(sortedNames, countsMap);
  const binary = encodeFrontCodedBinary(payload);
  verifyFrontCodedBinary(binary, sortedNames, countsMap);
  return { payload, binary };
}

/**
 * Compresses a packed insights dictionary to maximum-quality Brotli (level 11).
 */
export function compressInsightsBrotli(insightsMap) {
  const jsonText = JSON.stringify(insightsMap);
  return brotliCompressSync(Buffer.from(jsonText, "utf8"), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  });
}

/**
 * Renders a deterministic TypeScript unisex-names module.
 */
export function renderUnisexNamesTs(config) {
  const {
    scriptName,
    description,
    sourceLabel,
    sourceUrl,
    license,
    exportName,
    countExportName,
    unisexNames,
  } = config;
  const packedUnisex = JSON.stringify(unisexNames.join(","));

  return `/**
 * Auto-generated by \`${scriptName}\` — do not edit manually.
 *
 * ${description}
 *
 * Source: ${sourceLabel}
 * (\`${sourceUrl}\`).
 * License: ${license}.
 */

export const ${exportName}: ReadonlySet<string> = new Set<string>(
  ${packedUnisex}.split(",").filter(Boolean),
);

export const ${countExportName} = ${unisexNames.length} as const;
`;
}

/**
 * Renders a deterministic TypeScript dataset metadata module.
 */
export function renderNamesMetaTs(config) {
  const {
    scriptName,
    description,
    sourceLabel,
    sourceName,
    sourceUrl,
    license,
    yearRange,
    unisexImportPath,
    unisexExportName,
    unisexCountExportName,
    placeholderExportName,
    placeholders,
    countExportName,
    metaExportName,
    stats,
  } = config;

  const placeholderBlock =
    placeholderExportName && Array.isArray(placeholders)
      ? `\nexport const ${placeholderExportName}: ReadonlySet<string> = new Set<string>([\n${placeholders
          .map((name) => `  ${JSON.stringify(name)},`)
          .join("\n")}\n]);\n`
      : "";

  return `/**
 * Auto-generated by \`${scriptName}\` — do not edit manually.
 *
 * ${description}
 *
 * Source: ${sourceLabel}
 * (\`${sourceUrl}\`), cumulative ${yearRange}
 * births across male and female records.
 * License: ${license}.
 */

export { ${unisexExportName}, ${unisexCountExportName} } from ${JSON.stringify(unisexImportPath)};
${placeholderBlock}
export const ${countExportName} = ${stats.count} as const;

export const ${metaExportName} = Object.freeze({
  count: ${stats.count},
  unisexCount: ${stats.unisexCount},
  minCount: ${stats.minCount},
  maxCount: ${stats.maxCount},
  totalBirths: ${stats.totalBirths},
  yearRange: ${JSON.stringify(yearRange)},
  source: ${JSON.stringify(sourceName)},
  sourceUrl: ${JSON.stringify(sourceUrl)},
  license: ${JSON.stringify(license)},
});
`;
}

/**
 * Writes a file, creating parent directories if needed.
 */
export function writeOutputFile(filePath, content, encoding) {
  mkdirSync(dirname(filePath), { recursive: true });
  if (encoding) {
    writeFileSync(filePath, content, encoding);
  } else {
    writeFileSync(filePath, content);
  }
}
