#!/usr/bin/env node
/**
 * Reproducible Ireland CSO PxStat (VSA50 & VSA60) dataset builder for Namesis.
 *
 * Thin CSO Ireland source adapter delegating front-coding, NFCB v1 binary encoding,
 * round-trip verification, unisex derivation, Brotli insights compression, and
 * metadata rendering to `scripts/lib/dataset-packager.mjs`.
 *
 * Ingests official Central Statistics Office Ireland PxStat CSV files:
 *   - `VSA50` (Boys Names in Ireland with 3 or More Occurrences, 1964–2025)
 *   - `VSA60` (Girls Names in Ireland with 3 or More Occurrences, 1964–2025)
 * Filters occurrence rows (`STATISTIC` ending with `C01`, ignoring `C02` ranks),
 * excludes deterministic placeholder tokens and non-name entries (such as `A.J.`),
 * preserves UTF-8 NFC canonical display forms including Irish fada vowels, merges
 * diacritic-folded variants under the dominant canonical UTF-8 NFC spelling for
 * deterministic diacritic-insensitive lookup (`Seán`/`Sean`, `Siobhán`/`Siobhan`),
 * and emits:
 *   - `src/data/ie/namesDbData.bin`: NFCB v1 compact binary lookup payload
 *   - `src/data/ie/namesMeta.ts`: counts, attribution, CC-BY 4.0 license, and unisex re-exports
 *   - `src/data/ieUnisexNames.ts`: standalone unisex reference set
 *   - `src/data/ie/nameInsightsData.json.br`: Brotli-compressed demographic insights (7 decades: 1964-1969, 1970s..2020-2025)
 *
 * Source: Central Statistics Office (CSO) Ireland — PxStat VSA50 & VSA60
 *         https://data.cso.ie/table/VSA50
 * License: Creative Commons Attribution 4.0 International (CC-BY 4.0)
 *
 * Usage:
 *   node scripts/build-ie-names.mjs --boys /path/to/VSA50.csv --girls /path/to/VSA60.csv
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  compressInsightsBrotli,
  DEFAULT_UNISEX_MIN_MINORITY_RATIO,
  deriveUnisexNames,
  packageFrontCodedBinary,
  renderNamesMetaTs,
  renderUnisexNamesTs,
  sortLexicographically,
  writeOutputFile,
} from "./lib/dataset-packager.mjs";

export const IE_CSO_SOURCE_NAME = "Central Statistics Office (CSO) Ireland — PxStat VSA50 & VSA60";
export const IE_CSO_SOURCE_LABEL =
  "Central Statistics Office (CSO) Ireland — Irish Babies' Names (PxStat VSA50 Boys & VSA60 Girls, 1964–2025)";
export const IE_CSO_SOURCE_URL = "https://data.cso.ie/table/VSA50";
export const IE_CSO_LICENSE = "Creative Commons Attribution 4.0 International (CC-BY 4.0)";

export const IE_PLACEHOLDER_LIST = Object.freeze([
  "Anon",
  "Baby",
  "Babyboy",
  "Babygirl",
  "Boy",
  "Child",
  "Female",
  "Fnu",
  "Girl",
  "Infant",
  "Male",
  "Newborn",
  "Noname",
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

const IE_PLACEHOLDER_FOLDED_SET = new Set(IE_PLACEHOLDER_LIST.map((name) => foldLatinForKey(name)));

// Ireland has ~3.6M cumulative births across 6,051 names, so use >= 100 births for reference unisex metadata
const IE_UNISEX_MIN_TOTAL = 100;
const IE_UNISEX_MIN_MINORITY_RATIO = DEFAULT_UNISEX_MIN_MINORITY_RATIO;
const IE_DECADE_COUNT = 7; // 1964-1969, 1970s, 1980s, 1990s, 2000s, 2010s, 2020-2025

function titleCaseSegment(segment) {
  if (!segment) return "";
  const chars = Array.from(segment);
  const first = chars[0].toLocaleUpperCase("en-IE");
  const rest = chars.slice(1).join("").toLocaleLowerCase("en-IE");
  return (first + rest).normalize("NFC");
}

/**
 * Canonicalizes a raw CSO Ireland first name (e.g. `Seán`, `Siobhán`, `Ann marie`,
 * `Cathal Óg`) to UTF-8 NFC Title Case per segment. Returns `""` for punctuated
 * initials (`A.J.`), single-letter tokens, or invalid non-name rows.
 */
export function canonicalizeIeName(rawName) {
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

/**
 * Parses a CSO Ireland PxStat CSV (`VSA50` boys or `VSA60` girls) into normalized
 * annual `{ name, sex, year, count }` records, keeping only `C01` occurrence rows.
 */
export function parseCsoPxStatCsv(csvText, sex) {
  const normalizedSex = String(sex ?? "")
    .trim()
    .toUpperCase();
  if (normalizedSex !== "M" && normalizedSex !== "F") {
    throw new Error(`Invalid sex parameter for CSO PxStat CSV: "${sex}"`);
  }

  const text = String(csvText ?? "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error("CSO Ireland PxStat CSV input is empty or missing data rows");
  }

  const cols = parseCsvLine(lines[0].trim()).map((col) => col.trim().toLowerCase());
  const statIdx = cols.indexOf("statistic");
  const yearIdx = cols.indexOf("year");
  const valueIdx = cols.indexOf("value");
  const nameIdx =
    cols.indexOf("boys names") !== -1
      ? cols.indexOf("boys names")
      : cols.indexOf("girls names") !== -1
        ? cols.indexOf("girls names")
        : cols.indexOf("name");

  if (statIdx === -1 || yearIdx === -1 || valueIdx === -1 || nameIdx === -1) {
    throw new Error(`Unrecognized CSO Ireland PxStat CSV header: "${lines[0].trim()}"`);
  }

  const records = [];
  const maxIdx = Math.max(statIdx, yearIdx, valueIdx, nameIdx);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    // Fast skip rank rows (C02)
    if (line.includes("C02")) continue;

    const parts = parseCsvLine(line);
    if (parts.length <= maxIdx) continue;

    const statCode = parts[statIdx].trim().toUpperCase();
    if (!statCode.endsWith("C01")) continue;

    const rawValue = parts[valueIdx].trim();
    if (!rawValue) continue;
    const count = Number.parseInt(rawValue, 10);
    if (!Number.isInteger(count) || count < 1) continue;

    const rawName = parts[nameIdx].trim();
    if (!rawName) continue;

    const rawYear = parts[yearIdx].trim();
    const year = /^\d{4}$/.test(rawYear) ? Number.parseInt(rawYear, 10) : null;
    records.push({ name: rawName, sex: normalizedSex, year, count });
  }

  return records;
}

function getIeDecadeIndex(year) {
  return Math.min(IE_DECADE_COUNT - 1, Math.max(0, Math.floor((year - 1960) / 10)));
}

function hasNonAscii(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 128) return true;
  }
  return false;
}

/**
 * Aggregates CSO Ireland VSA50 + VSA60 records across years (1964–2025) and sexes,
 * filters deterministic placeholders and non-names, merges diacritic-folded variants
 * under the dominant canonical UTF-8 NFC spelling, and builds packed 11-integer
 * insights tuples:
 * `[male, female, peakYear, peakCount, ...7 decades (1964-1969, 1970s..2020-2025)]`.
 */
export function aggregateIeRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("No CSO Ireland records provided");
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

    const canonical = canonicalizeIeName(rawName);
    if (!canonical) {
      if (rawName) excludedNonNames.add(rawName);
      continue;
    }

    const key = foldLatinForKey(canonical);
    if (IE_PLACEHOLDER_FOLDED_SET.has(key)) {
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
        decades: new Array(IE_DECADE_COUNT).fill(0),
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
      group.decades[getIeDecadeIndex(year)] += count;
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
    minTotal: IE_UNISEX_MIN_TOTAL,
    minMinorityRatio: IE_UNISEX_MIN_MINORITY_RATIO,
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
      minYear: Number.isFinite(minYear) ? minYear : 1964,
      maxYear: Number.isFinite(maxYear) ? maxYear : 2025,
    },
  };
}

export function renderIeUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderUnisexNamesTs({
    scriptName: "scripts/build-ie-names.mjs",
    description: `Official CSO Ireland unisex first-names set (${yearRange}, >= ${IE_UNISEX_MIN_TOTAL.toLocaleString("en-US")} births and >= ${Math.round(IE_UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex).`,
    sourceLabel: IE_CSO_SOURCE_LABEL,
    sourceUrl: IE_CSO_SOURCE_URL,
    license: IE_CSO_LICENSE,
    exportName: "IE_UNISEX_NAMES",
    countExportName: "IE_UNISEX_NAMES_COUNT",
    unisexNames,
  });
}

export function renderIeNamesMetaTs(stats) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderNamesMetaTs({
    scriptName: "scripts/build-ie-names.mjs",
    description: `Official CSO Ireland PxStat VSA50 & VSA60 metadata (${yearRange}) and deterministically derived unisex reference set.`,
    sourceLabel: IE_CSO_SOURCE_LABEL,
    sourceName: IE_CSO_SOURCE_NAME,
    sourceUrl: IE_CSO_SOURCE_URL,
    license: IE_CSO_LICENSE,
    yearRange,
    unisexImportPath: "../ieUnisexNames",
    unisexExportName: "IE_UNISEX_NAMES",
    unisexCountExportName: "IE_UNISEX_NAMES_COUNT",
    placeholderExportName: "IE_PLACEHOLDER_NAMES",
    placeholders: IE_PLACEHOLDER_LIST,
    countExportName: "IE_NAMES_DB_COUNT",
    metaExportName: "IE_NAMES_DB_META",
    stats,
  });
}

function parseCliArgs(argv) {
  let boysPath = "";
  let girlsPath = "";
  let outDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--boys" || arg === "-b") {
      boysPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--girls" || arg === "-g") {
      girlsPath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--out-dir" || arg === "-o") {
      outDir = argv[i + 1] ?? "";
      i += 1;
    }
  }
  return { boysPath, girlsPath, outDir };
}

function runCli() {
  const { boysPath, girlsPath, outDir } = parseCliArgs(process.argv.slice(2));
  if (!boysPath || !girlsPath) {
    console.error(
      "Usage: node scripts/build-ie-names.mjs --boys <path/to/VSA50.csv> --girls <path/to/VSA60.csv>",
    );
    process.exit(1);
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const targetDir = outDir ? resolve(outDir) : resolve(repoRoot, "src/data/ie");

  const boysCsv = readFileSync(resolve(boysPath), "utf8");
  const girlsCsv = readFileSync(resolve(girlsPath), "utf8");
  const records = [...parseCsoPxStatCsv(boysCsv, "M"), ...parseCsoPxStatCsv(girlsCsv, "F")];

  const {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders,
    excludedNonNames,
    insights,
    stats,
  } = aggregateIeRecords(records);

  const { binary: binaryPayload } = packageFrontCodedBinary(sortedNames, filteredCounts);
  const unisexTs = renderIeUnisexNamesTs(stats, unisexNames);
  const metaTs = renderIeNamesMetaTs(stats);
  const insightsBrotli = compressInsightsBrotli(insights);

  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "ieUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");

  writeOutputFile(binPath, binaryPayload);
  writeOutputFile(unisexPath, unisexTs, "utf8");
  writeOutputFile(metaPath, metaTs, "utf8");
  writeOutputFile(insightsPath, insightsBrotli);

  const binGzipBytes = gzipSync(binaryPayload, { level: 6 }).byteLength;
  console.log(
    [
      `Ireland CSO PxStat ${stats.minYear}-${stats.maxYear}:`,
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
