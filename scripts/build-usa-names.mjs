#!/usr/bin/env node
/**
 * Reproducible SSA U.S. baby names dataset builder for Namesis.
 *
 * Ingests official U.S. Social Security Administration `names.zip`
 * (or a directory containing `yob1880.txt`–`yob2025.txt`), aggregates
 * male + female counts per canonical ASCII name, excludes the 26 unedited
 * SSA placeholder tokens, and emits:
 *   - `src/data/usa/namesDbData.json`: front-coded `{ n, c }` lookup payload
 *   - `src/data/usa/namesMeta.ts`: counts, attribution, and derived unisex set
 *
 * Source: U.S. Social Security Administration (https://www.ssa.gov/oact/babynames/limits.html)
 * License: Public Domain (17 U.S.C. 105)
 *
 * Usage:
 *   node scripts/build-usa-names.mjs --input /path/to/names.zip
 *   node scripts/build-usa-names.mjs --input /path/to/yob-dir
 */

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  gzipSync,
  inflateRawSync,
  constants as zlibConstants,
} from "node:zlib";

export const SSA_PLACEHOLDER_LIST = Object.freeze([
  "Anon",
  "Baby",
  "Babyboy",
  "Babygirl",
  "Boy",
  "Child",
  "Childnotnamed",
  "Female",
  "Fnu",
  "Girl",
  "Infant",
  "Infantboy",
  "Infantfemale",
  "Infantgirl",
  "Infantmale",
  "Infantof",
  "Male",
  "Newborn",
  "Noname",
  "Nonamegiven",
  "Notnamed",
  "Unborn",
  "Unk",
  "Unknown",
  "Unkown",
  "Unnamed",
]);

const SSA_PLACEHOLDER_SET = new Set(SSA_PLACEHOLDER_LIST.map((name) => name.toLowerCase()));
const YOB_FILE_REGEX = /^yob(\d{4})\.txt$/;
const ASCII_NAME_REGEX = /^[A-Za-z]+$/;

// Unisex derivation criteria: >= 1,000 total births and >= 10% share in each sex (1880-2025)
const UNISEX_MIN_TOTAL = 1_000;
const UNISEX_MIN_MINORITY_RATIO = 0.1;

/**
 * Normalizes a raw SSA ASCII name to canonical TitleCase (e.g. "MARY" -> "Mary").
 */
export function canonicalizeSsaName(rawName) {
  const trimmed = String(rawName ?? "").trim();
  if (!ASCII_NAME_REGEX.test(trimmed)) {
    return "";
  }
  return trimmed[0].toUpperCase() + trimmed.slice(1).toLowerCase();
}

/**
 * Reads `yobYYYY.txt` entries from a standard ZIP buffer using Node built-in zlib.
 */
export function readYobFilesFromZipBuffer(zipBuffer) {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the tail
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

    const baseName = fileName.split("/").pop() ?? "";
    const match = YOB_FILE_REGEX.exec(baseName);
    if (!match) {
      continue;
    }

    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for "${fileName}"`);
    }
    const localNameLength = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressedData = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let contentBuffer;
    if (compressionMethod === 0) {
      contentBuffer = compressedData;
    } else if (compressionMethod === 8) {
      contentBuffer = inflateRawSync(compressedData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${fileName}"`);
    }

    entries.push({
      year: Number.parseInt(match[1], 10),
      fileName: baseName,
      content: contentBuffer.toString("utf8"),
    });
  }

  entries.sort((a, b) => a.year - b.year);
  return entries;
}

/**
 * Reads `yobYYYY.txt` entries from either a `.zip` file or an extracted directory.
 */
export function readYobEntriesFromPath(inputPath) {
  const stats = statSync(inputPath);
  if (stats.isDirectory()) {
    const files = readdirSync(inputPath)
      .map((fileName) => {
        const match = YOB_FILE_REGEX.exec(fileName);
        if (!match) return null;
        return {
          year: Number.parseInt(match[1], 10),
          fileName,
          content: readFileSync(join(inputPath, fileName), "utf8"),
        };
      })
      .filter((entry) => entry !== null)
      .sort((a, b) => a.year - b.year);
    return files;
  }

  return readYobFilesFromZipBuffer(readFileSync(inputPath));
}

/**
 * Aggregates SSA `yobYYYY.txt` records across all years and sexes, excluding the
 * 26 placeholder tokens while preserving all rare names (down to count 5).
 */
export function aggregateSsaRecords(yobEntries) {
  if (!Array.isArray(yobEntries) || yobEntries.length === 0) {
    throw new Error("No yobYYYY.txt files found in SSA input");
  }

  const rawTotals = new Map();
  const maleCounts = new Map();
  const femaleCounts = new Map();
  let minYear = Infinity;
  let maxYear = -Infinity;
  let totalRawBirths = 0;

  for (const entry of yobEntries) {
    if (entry.year < minYear) minYear = entry.year;
    if (entry.year > maxYear) maxYear = entry.year;

    const lines = entry.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;

      const parts = line.split(",");
      if (parts.length !== 3) {
        throw new Error(`Malformed SSA record in ${entry.fileName}:${i + 1}: "${line}"`);
      }

      const canonical = canonicalizeSsaName(parts[0]);
      const sex = parts[1].trim().toUpperCase();
      const count = Number.parseInt(parts[2].trim(), 10);

      if (!canonical || (sex !== "M" && sex !== "F") || !Number.isInteger(count) || count < 1) {
        throw new Error(`Invalid SSA record in ${entry.fileName}:${i + 1}: "${line}"`);
      }

      totalRawBirths += count;
      rawTotals.set(canonical, (rawTotals.get(canonical) ?? 0) + count);
      if (sex === "M") {
        maleCounts.set(canonical, (maleCounts.get(canonical) ?? 0) + count);
      } else {
        femaleCounts.set(canonical, (femaleCounts.get(canonical) ?? 0) + count);
      }
    }
  }

  const filteredCounts = new Map();
  const excludedPlaceholders = [];
  let minCount = Infinity;
  let maxCount = 0;
  let totalBirths = 0;

  for (const [name, count] of rawTotals.entries()) {
    if (SSA_PLACEHOLDER_SET.has(name.toLowerCase())) {
      excludedPlaceholders.push(name);
      continue;
    }
    filteredCounts.set(name, count);
    totalBirths += count;
    if (count < minCount) minCount = count;
    if (count > maxCount) maxCount = count;
  }

  excludedPlaceholders.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const sortedNames = Array.from(filteredCounts.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const unisexNames = sortedNames
    .filter((name) => {
      const total = filteredCounts.get(name) ?? 0;
      if (total < UNISEX_MIN_TOTAL) return false;
      const m = maleCounts.get(name) ?? 0;
      const f = femaleCounts.get(name) ?? 0;
      if (m <= 0 || f <= 0) return false;
      return Math.min(m, f) / total >= UNISEX_MIN_MINORITY_RATIO;
    })
    .sort((a, b) => {
      const diff = (filteredCounts.get(b) ?? 0) - (filteredCounts.get(a) ?? 0);
      if (diff !== 0) return diff;
      return a < b ? -1 : a > b ? 1 : 0;
    });

  return {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders,
    stats: {
      rawNameCount: rawTotals.size,
      count: sortedNames.length,
      unisexCount: unisexNames.length,
      minCount: sortedNames.length > 0 ? minCount : 0,
      maxCount: sortedNames.length > 0 ? maxCount : 0,
      totalBirths,
      totalRawBirths,
      minYear,
      maxYear,
      fileCount: yobEntries.length,
    },
  };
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

export const BINARY_NAMES_MAGIC = Object.freeze([0x4e, 0x46, 0x43, 0x42]);
export const BINARY_NAMES_VERSION = 1;
export const BINARY_NAMES_HEADER_BYTES = 9;
export const BINARY_NAMES_SEPARATOR = 0x00;

/**
 * Encodes a front-coded `{ n, c }` payload into the versioned compact binary format:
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
 * Deterministically verifies a compact binary payload by decoding it back and
 * asserting exact equivalence with `sortedNames` and `countsMap`.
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

  const encodedNames = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + BINARY_NAMES_HEADER_BYTES,
    separatorIndex - BINARY_NAMES_HEADER_BYTES,
  ).toString("utf8");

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
 * Generates deterministic TypeScript source for `src/data/usaUnisexNames.ts`.
 * Kept outside `src/data/usa/` so constraints can evaluate US unisex rules
 * synchronously without pulling the lazy `names-db-us` chunk into the entry bundle.
 */
export function renderUsaUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  const packedUnisex = JSON.stringify(unisexNames.join(","));

  return `/**
 * Auto-generated by \`scripts/build-usa-names.mjs\` — do not edit manually.
 *
 * Official U.S. Social Security Administration (SSA) unisex first-names set
 * (${yearRange}, >= ${UNISEX_MIN_TOTAL.toLocaleString("en-US")} births and >= ${Math.round(UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex,
 * excluding the 26 SSA placeholder tokens).
 *
 * Source: U.S. Social Security Administration — National Data
 * (\`https://www.ssa.gov/oact/babynames/limits.html\`).
 * License: Public Domain (17 U.S.C. 105).
 */

export const USA_UNISEX_NAMES: ReadonlySet<string> = new Set<string>(
  ${packedUnisex}.split(","),
);

export const USA_UNISEX_NAMES_COUNT = ${stats.unisexCount} as const;
`;
}

/**
 * Generates deterministic TypeScript source for `src/data/usa/namesMeta.ts`.
 */
export function renderUsaNamesMetaTs(stats, _unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  const placeholderLiteral = SSA_PLACEHOLDER_LIST.map((name) => `  ${JSON.stringify(name)},`).join(
    "\n",
  );

  return `/**
 * Auto-generated by \`scripts/build-usa-names.mjs\` — do not edit manually.
 *
 * Official U.S. Social Security Administration (SSA) baby first-names metadata
 * (${yearRange}) and deterministically derived unisex reference set.
 *
 * Source: U.S. Social Security Administration — National Data
 * (\`https://www.ssa.gov/oact/babynames/limits.html\`), cumulative ${yearRange}
 * births across male and female records.
 * License: Public Domain (17 U.S.C. 105).
 */

export { USA_UNISEX_NAMES, USA_UNISEX_NAMES_COUNT } from "../usaUnisexNames";

export const SSA_PLACEHOLDER_NAMES: ReadonlySet<string> = new Set<string>([
${placeholderLiteral}
]);

export const USA_NAMES_DB_COUNT = ${stats.count} as const;

export const USA_NAMES_DB_META = Object.freeze({
  count: ${stats.count},
  unisexCount: ${stats.unisexCount},
  minCount: ${stats.minCount},
  maxCount: ${stats.maxCount},
  totalBirths: ${stats.totalBirths},
  yearRange: ${JSON.stringify(yearRange)},
  source: "U.S. Social Security Administration (SSA)",
  sourceUrl: "https://www.ssa.gov/oact/babynames/limits.html",
  license: "Public Domain (17 U.S.C. 105)",
});
`;
}

/**
 * Builds packed 19-integer SSA insights tuples for every valid US name:
 * [0] male, [1] female, [2] peakYear, [3] peakCount, [4..18] 15 decades (1880s..2020s).
 */
export function buildUsaNameInsights(yobEntries) {
  if (!Array.isArray(yobEntries) || yobEntries.length === 0) {
    throw new Error("No yobYYYY.txt files found in SSA input");
  }

  const byName = new Map();

  for (const entry of yobEntries) {
    const year = entry.year;
    const decadeIdx = Math.min(14, Math.max(0, Math.floor((year - 1880) / 10)));
    const yearTotals = new Map();
    const lines = entry.content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;

      const parts = line.split(",");
      if (parts.length !== 3) {
        throw new Error(`Malformed SSA record in ${entry.fileName}:${i + 1}: "${line}"`);
      }

      const canonical = canonicalizeSsaName(parts[0]);
      const sex = parts[1].trim().toUpperCase();
      const count = Number.parseInt(parts[2].trim(), 10);

      if (!canonical || (sex !== "M" && sex !== "F") || !Number.isInteger(count) || count < 1) {
        throw new Error(`Invalid SSA record in ${entry.fileName}:${i + 1}: "${line}"`);
      }

      if (SSA_PLACEHOLDER_SET.has(canonical.toLowerCase())) {
        continue;
      }

      let tuple = byName.get(canonical);
      if (!tuple) {
        tuple = new Array(19).fill(0);
        byName.set(canonical, tuple);
      }

      if (sex === "M") {
        tuple[0] += count;
      } else {
        tuple[1] += count;
      }
      tuple[4 + decadeIdx] += count;
      yearTotals.set(canonical, (yearTotals.get(canonical) ?? 0) + count);
    }

    for (const [canonical, yTotal] of yearTotals.entries()) {
      const tuple = byName.get(canonical);
      if (tuple && (yTotal > tuple[3] || (yTotal === tuple[3] && year > tuple[2]))) {
        tuple[2] = year;
        tuple[3] = yTotal;
      }
    }
  }

  const sortedNames = Array.from(byName.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const packed = {};
  for (const name of sortedNames) {
    packed[name] = byName.get(name);
  }
  return packed;
}

function parseCliArgs(argv) {
  let inputPath = "";
  let outDir = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input" || arg === "-i") {
      inputPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--out-dir" || arg === "-o") {
      outDir = argv[i + 1] ?? "";
      i += 1;
    } else if (!arg.startsWith("-") && !inputPath) {
      inputPath = arg;
    }
  }

  return { inputPath, outDir };
}

function runCli() {
  const { inputPath, outDir } = parseCliArgs(process.argv.slice(2));
  if (!inputPath) {
    console.error("Usage: node scripts/build-usa-names.mjs --input <path/to/names.zip|yob-dir>");
    process.exit(1);
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const targetDir = outDir ? resolve(outDir) : resolve(repoRoot, "src/data/usa");

  const yobEntries = readYobEntriesFromPath(resolve(inputPath));
  const { sortedNames, filteredCounts, unisexNames, excludedPlaceholders, stats } =
    aggregateSsaRecords(yobEntries);
  const payload = encodeFrontCoded(sortedNames, filteredCounts);
  const binaryPayload = encodeFrontCodedBinary(payload);
  verifyFrontCodedBinary(binaryPayload, sortedNames, filteredCounts);
  const jsonText = JSON.stringify(payload);
  const unisexTs = renderUsaUnisexNamesTs(stats, unisexNames);
  const metaTs = renderUsaNamesMetaTs(stats, unisexNames);
  const insightsMap = buildUsaNameInsights(yobEntries);
  const insightsJsonText = JSON.stringify(insightsMap);
  const insightsBrotli = brotliCompressSync(Buffer.from(insightsJsonText, "utf8"), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
  });

  mkdirSync(targetDir, { recursive: true });
  const dataPath = join(targetDir, "namesDbData.json");
  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "usaUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");
  writeFileSync(dataPath, jsonText, "utf8");
  writeFileSync(binPath, binaryPayload);
  writeFileSync(unisexPath, unisexTs, "utf8");
  writeFileSync(metaPath, metaTs, "utf8");
  writeFileSync(insightsPath, insightsBrotli);

  const rawBytes = Buffer.byteLength(jsonText, "utf8");
  const gzipBytes = gzipSync(Buffer.from(jsonText, "utf8"), { level: 9 }).byteLength;
  const binRawBytes = binaryPayload.byteLength;
  const binGzipBytes = gzipSync(binaryPayload, { level: 6 }).byteLength;

  console.log(
    [
      `SSA ${stats.minYear}-${stats.maxYear} (${stats.fileCount} files):`,
      `  Raw unique names:      ${stats.rawNameCount.toLocaleString()}`,
      `  Excluded placeholders: ${excludedPlaceholders.length} (${excludedPlaceholders.join(", ")})`,
      `  Valid unique names:    ${stats.count.toLocaleString()}`,
      `  Derived unisex names:  ${stats.unisexCount.toLocaleString()}`,
      `  Count range:           ${stats.minCount} – ${stats.maxCount.toLocaleString()}`,
      `  Front-coded JSON:      ${(rawBytes / 1024).toFixed(1)} KB raw / ${(gzipBytes / 1024).toFixed(1)} KB gzip`,
      `  Compact binary (.bin): ${(binRawBytes / 1024).toFixed(1)} KB raw / ${(binGzipBytes / 1024).toFixed(1)} KB gzip (L6)`,
      `  Insights Brotli:       ${(insightsBrotli.byteLength / 1024).toFixed(1)} KB (${Object.keys(insightsMap).length.toLocaleString()} names)`,
      `  Wrote: ${dataPath}`,
      `  Wrote: ${binPath}`,
      `  Wrote: ${unisexPath}`,
      `  Wrote: ${metaPath}`,
      `  Wrote: ${insightsPath}`,
    ].join("\n"),
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
