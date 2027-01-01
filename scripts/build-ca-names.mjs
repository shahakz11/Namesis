#!/usr/bin/env node
/**
 * Reproducible Canada Statistics Canada Table 17-10-0147-01 dataset builder for Namesis.
 *
 * Thin Statistics Canada source adapter delegating ZIP reading, front-coding, NFCB v1
 * binary encoding, round-trip verification, unisex derivation, Brotli insights
 * compression, and metadata rendering to `scripts/lib/dataset-packager.mjs`.
 *
 * Ingests official Statistics Canada Table 17-10-0147-01 CSV/ZIP files (1991–2025),
 * filters `Indicator === "Frequency"` rows, excludes deterministic English/French
 * placeholder tokens and non-name entries, canonicalizes names to UTF-8 NFC Title Case,
 * merges diacritic-folded variants under the dominant canonical UTF-8 NFC spelling,
 * and emits:
 *   - `src/data/ca/namesDbData.bin`: NFCB v1 compact binary lookup payload
 *   - `src/data/ca/namesMeta.ts`: counts, attribution, Statistics Canada Open Licence, and unisex re-exports
 *   - `src/data/caUnisexNames.ts`: standalone unisex reference set
 *   - `src/data/ca/nameInsightsData.json.br`: Brotli-compressed demographic insights (4 decades: 1991-1999, 2000s, 2010s, 2020-2025)
 *
 * Source: Statistics Canada — Table 17-10-0147-01: First names at birth by sex at birth, selected indicators
 *         https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1710014701
 * License: Statistics Canada Open Licence
 *
 * Usage:
 *   node scripts/build-ca-names.mjs --input /path/to/17100147-eng.zip
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  compressInsightsBrotli,
  DEFAULT_UNISEX_MIN_MINORITY_RATIO,
  DEFAULT_UNISEX_MIN_TOTAL,
  deriveUnisexNames,
  packageFrontCodedBinary,
  readZipEntries,
  renderNamesMetaTs,
  renderUnisexNamesTs,
  sortLexicographically,
  writeOutputFile,
} from "./lib/dataset-packager.mjs";

export const CA_STATCAN_SOURCE_NAME = "Statistics Canada — Table 17-10-0147-01";
export const CA_STATCAN_SOURCE_LABEL =
  "Statistics Canada — Table 17-10-0147-01: First names at birth by sex at birth, selected indicators (1991–2025)";
export const CA_STATCAN_SOURCE_URL =
  "https://www150.statcan.gc.ca/t1/tbl1/en/tv.action?pid=1710014701";
export const CA_STATCAN_LICENSE = "Statistics Canada Open Licence";

export const CA_PLACEHOLDER_LIST = Object.freeze([
  "Anon",
  "Anonyme",
  "Baby",
  "Babyboy",
  "Babygirl",
  "Bébé",
  "Boy",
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
  "Noname",
  "Not Stated",
  "Notnamed",
  "Unborn",
  "Unk",
  "Unknown",
  "Unnamed",
]);

const COMBINING_MARKS_REGEX = /[\u0300-\u036f]/g;
const LATIN_DASH_REGEX = /[־‐‑‒–—―]/g;
const LATIN_APOSTROPHE_REGEX = /[׳‘’‚‛ʼ]/g;
const VALID_FOLDED_NAME_REGEX = /^[A-Za-z]+(?:[ \-'][A-Za-z]+)*$/;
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
});

function foldLatinForKey(input) {
  let preFolded = "";
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    preFolded += NON_NFD_FOLD_MAP[ch] ?? ch;
  }
  return preFolded.normalize("NFD").replace(COMBINING_MARKS_REGEX, "").toLowerCase();
}

const CA_PLACEHOLDER_FOLDED_SET = new Set(CA_PLACEHOLDER_LIST.map((name) => foldLatinForKey(name)));

const CA_UNISEX_MIN_TOTAL = DEFAULT_UNISEX_MIN_TOTAL;
const CA_UNISEX_MIN_MINORITY_RATIO = DEFAULT_UNISEX_MIN_MINORITY_RATIO;
const CA_DECADE_COUNT = 4; // 1991-1999, 2000s, 2010s, 2020-2025

function titleCaseSegment(segment) {
  if (!segment) return "";
  const chars = Array.from(segment);
  const first = chars[0].toLocaleUpperCase("en-CA");
  const rest = chars.slice(1).join("").toLocaleLowerCase("en-CA");
  return (first + rest).normalize("NFC");
}

/**
 * Canonicalizes a raw Statistics Canada first name (typically uppercase, e.g. `CHLOE`,
 * `JEAN-FRANCOIS`, `D'ARCY`) to UTF-8 NFC Title Case per segment. Returns `""` for
 * non-name rows, single-letter initials, or invalid characters.
 */
export function canonicalizeCaName(rawName) {
  const cleaned = String(rawName ?? "")
    .normalize("NFC")
    .trim()
    .replace(LATIN_DASH_REGEX, "-")
    .replace(LATIN_APOSTROPHE_REGEX, "'")
    .replace(/\s+/g, " ")
    .replace(/\s*-\s*/g, "-");

  if (!cleaned || cleaned.length > 30 || cleaned.includes("_")) {
    return "";
  }

  const folded = foldLatinForKey(cleaned);
  if (!VALID_FOLDED_NAME_REGEX.test(folded)) {
    return "";
  }
  const letters = folded.replace(/[^a-z]/g, "");
  if (letters.length < 2) {
    return "";
  }

  return cleaned
    .split(/([ \-'])/)
    .map((part) => (part === " " || part === "-" || part === "'" ? part : titleCaseSegment(part)))
    .join("")
    .normalize("NFC");
}

/**
 * Parses a single RFC-4180 CSV line into fields (handling quoted commas and escaped quotes).
 */
function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function resolveStatCanColumns(headerLine) {
  const cleanedHeader = headerLine.replace(/^\uFEFF/, "").trim();
  const cols = parseCsvLine(cleanedHeader).map((col) => col.trim().toLowerCase());
  const yearIdx = cols.indexOf("ref_date");
  const sexIdx = cols.indexOf("sex at birth");
  const nameIdx = cols.indexOf("first name at birth");
  const indicatorIdx = cols.indexOf("indicator");
  const valueIdx = cols.indexOf("value");

  if (yearIdx === -1 || sexIdx === -1 || nameIdx === -1 || indicatorIdx === -1 || valueIdx === -1) {
    throw new Error(`Unrecognized Statistics Canada CSV header: "${cleanedHeader}"`);
  }
  return { yearIdx, sexIdx, nameIdx, indicatorIdx, valueIdx };
}

function parseStatCanDataLine(line, cols) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  // Fast skip for non-Frequency rows (Rank / Proportion (%)) before full CSV parsing
  if (!trimmed.includes('"Frequency"') && !trimmed.includes(",Frequency,")) {
    return null;
  }
  const parts = parseCsvLine(trimmed);
  const maxIdx = Math.max(
    cols.yearIdx,
    cols.sexIdx,
    cols.nameIdx,
    cols.indicatorIdx,
    cols.valueIdx,
  );
  if (parts.length <= maxIdx) return null;

  const indicator = parts[cols.indicatorIdx].trim();
  if (indicator !== "Frequency") return null;

  const rawValue = parts[cols.valueIdx].trim();
  if (!rawValue) return null;
  const count = Number.parseInt(rawValue, 10);
  if (!Number.isInteger(count) || count < 1) return null;

  const rawSex = parts[cols.sexIdx].trim().toLowerCase();
  const sex = rawSex === "male" ? "M" : rawSex === "female" ? "F" : "";
  if (!sex) return null;

  const rawName = parts[cols.nameIdx].trim();
  if (!rawName) return null;

  const rawYear = parts[cols.yearIdx].trim();
  const year = /^\d{4}$/.test(rawYear) ? Number.parseInt(rawYear, 10) : null;

  return { name: rawName, sex, year, count };
}

/**
 * Parses a Statistics Canada Table 17-10-0147-01 CSV string into normalized annual
 * `{ name, sex, year, count }` records (keeping only `Indicator === "Frequency"` rows).
 */
export function parseStatCanCsv(csvText) {
  const text = String(csvText ?? "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error("Statistics Canada CSV input is empty or missing data rows");
  }

  const cols = resolveStatCanColumns(lines[0]);
  const records = [];
  for (let i = 1; i < lines.length; i += 1) {
    const rec = parseStatCanDataLine(lines[i], cols);
    if (rec) records.push(rec);
  }
  return records;
}

/**
 * Scans a potentially large (>512 MB) Statistics Canada CSV `Buffer` line-by-line
 * without materializing the full file as a single V8 string.
 */
export function parseStatCanCsvBuffer(csvBuffer) {
  const firstNewline = csvBuffer.indexOf(0x0a);
  if (firstNewline === -1) {
    throw new Error("Statistics Canada CSV buffer is empty or missing data rows");
  }
  const headerLine = csvBuffer.subarray(0, firstNewline).toString("utf8");
  const cols = resolveStatCanColumns(headerLine);

  const records = [];
  let offset = firstNewline + 1;
  const len = csvBuffer.length;
  while (offset < len) {
    let nextNewline = csvBuffer.indexOf(0x0a, offset);
    if (nextNewline === -1) nextNewline = len;
    const end =
      nextNewline > offset && csvBuffer[nextNewline - 1] === 0x0d ? nextNewline - 1 : nextNewline;
    if (end > offset) {
      const line = csvBuffer.subarray(offset, end).toString("utf8");
      const rec = parseStatCanDataLine(line, cols);
      if (rec) records.push(rec);
    }
    offset = nextNewline + 1;
  }
  return records;
}

/**
 * Reads Statistics Canada CSV records from either a `.zip` archive (`17100147-eng.zip`)
 * or a raw `.csv` file.
 */
export function readStatCanRecordsFromPath(inputPath) {
  const buf = readFileSync(inputPath);
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const entries = readZipEntries(
      buf,
      (fileName) =>
        fileName.toLowerCase().endsWith(".csv") && !fileName.toLowerCase().includes("metadata"),
    );
    if (entries.length === 0) {
      throw new Error(`No data .csv file found inside Statistics Canada ZIP archive: ${inputPath}`);
    }
    return parseStatCanCsvBuffer(entries[0].data);
  }
  return parseStatCanCsvBuffer(buf);
}

function getCaDecadeIndex(year) {
  if (year < 2000) return 0; // 1991-1999
  if (year < 2010) return 1; // 2000s
  if (year < 2020) return 2; // 2010s
  return 3; // 2020-2025
}

function hasNonAscii(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 128) return true;
  }
  return false;
}

/**
 * Aggregates Statistics Canada records across years (1991–2025) and sexes, filters
 * deterministic placeholders and non-names, merges diacritic-folded variants under
 * the dominant canonical UTF-8 NFC spelling, and builds packed 8-integer insights tuples:
 * `[male, female, peakYear, peakCount, ...4 decades (1991-1999, 2000s, 2010s, 2020-2025)]`.
 */
export function aggregateCaRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("No Statistics Canada records provided");
  }

  const groups = new Map();
  const excludedPlaceholders = new Set();
  const excludedNonNames = new Set();
  let minYear = Infinity;
  let maxYear = -Infinity;
  let totalRawBirths = 0;

  for (const rec of records) {
    const rawName = String(rec.name ?? "").trim();
    const sex = String(rec.sex ?? "")
      .trim()
      .toUpperCase();
    const year = rec.year;
    const count = Number(rec.count);

    if ((sex !== "M" && sex !== "F") || !Number.isInteger(count) || count < 1) {
      continue;
    }

    totalRawBirths += count;

    const canonical = canonicalizeCaName(rawName);
    if (!canonical) {
      if (rawName) excludedNonNames.add(rawName);
      continue;
    }

    const key = foldLatinForKey(canonical);
    if (CA_PLACEHOLDER_FOLDED_SET.has(key)) {
      excludedPlaceholders.add(canonical);
      continue;
    }

    if (typeof year === "number" && Number.isInteger(year)) {
      if (year < minYear) minYear = year;
      if (year > maxYear) maxYear = year;
    }

    let group = groups.get(key);
    if (!group) {
      group = {
        variantTotals: new Map(),
        male: 0,
        female: 0,
        total: 0,
        decades: new Array(CA_DECADE_COUNT).fill(0),
        yearTotals: new Map(),
      };
      groups.set(key, group);
    }

    group.variantTotals.set(canonical, (group.variantTotals.get(canonical) ?? 0) + count);
    group.total += count;
    if (sex === "M") {
      group.male += count;
    } else {
      group.female += count;
    }
    if (typeof year === "number" && Number.isInteger(year)) {
      group.decades[getCaDecadeIndex(year)] += count;
      group.yearTotals.set(year, (group.yearTotals.get(year) ?? 0) + count);
    }
  }

  const filteredCounts = new Map();
  const maleCounts = new Map();
  const femaleCounts = new Map();
  const insightsByName = new Map();
  let minCount = Infinity;
  let maxCount = 0;
  let totalBirths = 0;

  for (const group of groups.values()) {
    let bestVariant = "";
    let bestCount = -1;
    for (const [variant, vCount] of group.variantTotals.entries()) {
      if (
        vCount > bestCount ||
        (vCount === bestCount &&
          ((hasNonAscii(variant) && !hasNonAscii(bestVariant)) ||
            (hasNonAscii(variant) === hasNonAscii(bestVariant) &&
              (bestVariant === "" || variant < bestVariant))))
      ) {
        bestVariant = variant;
        bestCount = vCount;
      }
    }

    filteredCounts.set(bestVariant, group.total);
    maleCounts.set(bestVariant, group.male);
    femaleCounts.set(bestVariant, group.female);
    totalBirths += group.total;
    if (group.total < minCount) minCount = group.total;
    if (group.total > maxCount) maxCount = group.total;

    let peakYear = 0;
    let peakCount = 0;
    for (const [yr, yTotal] of group.yearTotals.entries()) {
      if (yTotal > peakCount || (yTotal === peakCount && yr > peakYear)) {
        peakYear = yr;
        peakCount = yTotal;
      }
    }

    insightsByName.set(bestVariant, [
      group.male,
      group.female,
      peakYear,
      peakCount,
      ...group.decades,
    ]);
  }

  const sortedNames = sortLexicographically(filteredCounts.keys());
  const unisexNames = deriveUnisexNames(sortedNames, filteredCounts, maleCounts, femaleCounts, {
    minTotal: CA_UNISEX_MIN_TOTAL,
    minMinorityRatio: CA_UNISEX_MIN_MINORITY_RATIO,
  });

  const insights = {};
  for (const name of sortedNames) {
    insights[name] = insightsByName.get(name);
  }

  return {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders: sortLexicographically(excludedPlaceholders),
    excludedNonNames: sortLexicographically(excludedNonNames),
    insights,
    stats: {
      count: sortedNames.length,
      unisexCount: unisexNames.length,
      minCount: sortedNames.length > 0 ? minCount : 0,
      maxCount: sortedNames.length > 0 ? maxCount : 0,
      totalBirths,
      totalRawBirths,
      minYear: Number.isFinite(minYear) ? minYear : 1991,
      maxYear: Number.isFinite(maxYear) ? maxYear : 2025,
    },
  };
}

export function renderCaUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderUnisexNamesTs({
    scriptName: "scripts/build-ca-names.mjs",
    description: `Official Canada Statistics Canada unisex first-names set (${yearRange}, >= ${CA_UNISEX_MIN_TOTAL.toLocaleString("en-US")} births and >= ${Math.round(CA_UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex).`,
    sourceLabel: CA_STATCAN_SOURCE_LABEL,
    sourceUrl: CA_STATCAN_SOURCE_URL,
    license: CA_STATCAN_LICENSE,
    exportName: "CA_UNISEX_NAMES",
    countExportName: "CA_UNISEX_NAMES_COUNT",
    unisexNames,
  });
}

export function renderCaNamesMetaTs(stats) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderNamesMetaTs({
    scriptName: "scripts/build-ca-names.mjs",
    description: `Official Canada Statistics Canada Table 17-10-0147-01 metadata (${yearRange}) and deterministically derived unisex reference set.`,
    sourceLabel: CA_STATCAN_SOURCE_LABEL,
    sourceName: CA_STATCAN_SOURCE_NAME,
    sourceUrl: CA_STATCAN_SOURCE_URL,
    license: CA_STATCAN_LICENSE,
    yearRange,
    unisexImportPath: "../caUnisexNames",
    unisexExportName: "CA_UNISEX_NAMES",
    unisexCountExportName: "CA_UNISEX_NAMES_COUNT",
    placeholderExportName: "CA_PLACEHOLDER_NAMES",
    placeholders: CA_PLACEHOLDER_LIST,
    countExportName: "CA_NAMES_DB_COUNT",
    metaExportName: "CA_NAMES_DB_META",
    stats,
  });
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
    console.error("Usage: node scripts/build-ca-names.mjs --input <path/to/17100147-eng.zip|csv>");
    process.exit(1);
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const targetDir = outDir ? resolve(outDir) : resolve(repoRoot, "src/data/ca");

  const records = readStatCanRecordsFromPath(resolve(inputPath));
  const {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders,
    excludedNonNames,
    insights,
    stats,
  } = aggregateCaRecords(records);

  const { binary: binaryPayload } = packageFrontCodedBinary(sortedNames, filteredCounts);
  const unisexTs = renderCaUnisexNamesTs(stats, unisexNames);
  const metaTs = renderCaNamesMetaTs(stats);
  const insightsBrotli = compressInsightsBrotli(insights);

  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "caUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");

  writeOutputFile(binPath, binaryPayload);
  writeOutputFile(unisexPath, unisexTs, "utf8");
  writeOutputFile(metaPath, metaTs, "utf8");
  writeOutputFile(insightsPath, insightsBrotli);

  const binGzipBytes = gzipSync(binaryPayload, { level: 6 }).byteLength;
  console.log(
    [
      `Canada Statistics Canada ${stats.minYear}-${stats.maxYear}:`,
      `  Valid unique names:    ${stats.count.toLocaleString()}`,
      `  Excluded placeholders: ${excludedPlaceholders.length} (${excludedPlaceholders.join(", ")})`,
      `  Excluded non-names:    ${excludedNonNames.length} (${excludedNonNames.slice(0, 15).join(", ")})`,
      `  Derived unisex names:  ${stats.unisexCount.toLocaleString()}`,
      `  Count range:           ${stats.minCount} – ${stats.maxCount.toLocaleString()}`,
      `  Total births:          ${stats.totalBirths.toLocaleString()}`,
      `  Compact binary (.bin): ${(binaryPayload.byteLength / 1024).toFixed(1)} KB raw / ${(binGzipBytes / 1024).toFixed(1)} KB gzip (L6)`,
      `  Insights Brotli:       ${(insightsBrotli.byteLength / 1024).toFixed(1)} KB (${Object.keys(insights).length.toLocaleString()} names)`,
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
