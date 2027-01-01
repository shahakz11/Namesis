#!/usr/bin/env node
/**
 * Reproducible Switzerland BFS (Federal Statistical Office) dataset builder for Namesis.
 *
 * Thin BFS source adapter delegating front-coding, NFCB v1 binary encoding, round-trip
 * verification, unisex derivation, Brotli insights compression, and metadata rendering
 * to `scripts/lib/dataset-packager.mjs`.
 *
 * Ingests official BFS UTF-8 CSVs for male and female first names of the permanent
 * resident population by year of birth (1915–2025), excludes deterministic clerical
 * placeholder tokens and non-name entries, canonicalizes names to UTF-8 NFC Title Case,
 * merges diacritic-folded variants under the dominant canonical UTF-8 NFC spelling,
 * and emits:
 *   - `src/data/ch/namesDbData.bin`: NFCB v1 compact binary lookup payload
 *   - `src/data/ch/namesMeta.ts`: counts, attribution, Swiss OGD terms_by license, and unisex re-exports
 *   - `src/data/chUnisexNames.ts`: standalone unisex reference set
 *   - `src/data/ch/nameInsightsData.json.br`: Brotli-compressed demographic insights (12 decades: 1915-1919, 1920s..2020-2025)
 *
 * Source: Swiss Federal Statistical Office (BFS) — First names of the population by year of birth (1915–2025)
 *         https://opendata.swiss/en/dataset/mannliche-vornamen-der-bevolkerung-nach-jahrgang-schweiz-2025
 * License: Swiss OGD terms_by (Open use. Must provide the source.)
 *
 * Usage:
 *   node scripts/build-ch-names.mjs --male /path/to/ch-male.csv --female /path/to/ch-female.csv
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  compressInsightsBrotli,
  createLatinHygieneValidator,
  DEFAULT_UNISEX_MIN_MINORITY_RATIO,
  DEFAULT_UNISEX_MIN_TOTAL,
  deriveUnisexNames,
  foldLatinForKey,
  mergeClericalPlaceholders,
  packageFrontCodedBinary,
  renderNamesMetaTs,
  renderUnisexNamesTs,
  sortLexicographically,
  validateLatinNameToken,
  writeOutputFile,
} from "./lib/dataset-packager.mjs";

export const CH_BFS_SOURCE_NAME = "Swiss Federal Statistical Office (BFS)";
export const CH_BFS_SOURCE_LABEL =
  "Swiss Federal Statistical Office (BFS) — First names of the population by year of birth, Switzerland (1915–2025)";
export const CH_BFS_SOURCE_URL =
  "https://opendata.swiss/en/dataset/mannliche-vornamen-der-bevolkerung-nach-jahrgang-schweiz-2025";
export const CH_BFS_LICENSE = "Swiss OGD terms_by";

const CH_EXTRA_PLACEHOLDERS = Object.freeze([
  "Kind",
  "Knabe",
  "Mädchen",
  "Neonato",
  "Ohne Vorname",
  "Sconosciuto",
  "Säugling",
  "Unbekannt",
]);

export const CH_PLACEHOLDER_LIST = mergeClericalPlaceholders(CH_EXTRA_PLACEHOLDERS);

const LATIN_DASH_REGEX = /[־‐‑‒–—―]/g;
const LATIN_APOSTROPHE_REGEX = /[׳‘’‚‛ʼ]/g;
const VALID_FOLDED_NAME_REGEX = /^[A-Za-z]+(?:[ \-'][A-Za-z]+)*$/;

const validateChName = createLatinHygieneValidator({
  extraPlaceholders: CH_PLACEHOLDER_LIST,
});

const CH_UNISEX_MIN_TOTAL = DEFAULT_UNISEX_MIN_TOTAL;
const CH_UNISEX_MIN_MINORITY_RATIO = DEFAULT_UNISEX_MIN_MINORITY_RATIO;
const CH_DECADE_COUNT = 12; // 1915-1919, 1920s, ..., 2010s, 2020-2025

function titleCaseSegment(segment) {
  if (!segment) return "";
  const chars = Array.from(segment);
  const first = chars[0].toLocaleUpperCase("de-CH");
  const rest = chars.slice(1).join("").toLocaleLowerCase("de-CH");
  return (first + rest).normalize("NFC");
}

/**
 * Canonicalizes a raw BFS first name to UTF-8 NFC Title Case per segment while
 * preserving German/French/Italian/diaspora accents, `ß`, hyphens, apostrophes,
 * and spaces. Returns `""` for non-name rows, single-letter initials, or invalid characters.
 */
export function canonicalizeChName(rawName) {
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
  if (!validateLatinNameToken(folded, { checkPlaceholders: false }).valid) {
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

function resolveBfsColumns(headerLine) {
  const cleanedHeader = headerLine.replace(/^\uFEFF/, "").trim();
  const cols = parseCsvLine(cleanedHeader).map((col) => col.trim().toLowerCase());
  const nameIdx = cols.indexOf("firstname");
  const yearIdx = cols.indexOf("yearofbirth");
  const valueIdx = cols.indexOf("value");

  if (nameIdx === -1 || yearIdx === -1 || valueIdx === -1) {
    throw new Error(`Unrecognized Switzerland BFS CSV header: "${cleanedHeader}"`);
  }
  return { nameIdx, yearIdx, valueIdx };
}

/**
 * Parses a single BFS UTF-8 CSV string for a given sex (`"M"` or `"F"`) into
 * normalized `{ name, sex, year, count }` records.
 */
export function parseBfsCsv(csvText, sex) {
  const normalizedSex = String(sex ?? "")
    .trim()
    .toUpperCase();
  if (normalizedSex !== "M" && normalizedSex !== "F") {
    throw new Error(`Invalid BFS sex parameter: "${sex}" (expected "M" or "F")`);
  }

  const text = String(csvText ?? "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error("Switzerland BFS CSV input is empty or missing data rows");
  }

  const cols = resolveBfsColumns(lines[0]);
  const maxIdx = Math.max(cols.nameIdx, cols.yearIdx, cols.valueIdx);
  const records = [];

  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const parts = parseCsvLine(trimmed);
    if (parts.length <= maxIdx) continue;

    const rawName = parts[cols.nameIdx].trim();
    if (!rawName) continue;

    const count = Number.parseInt(parts[cols.valueIdx].trim(), 10);
    if (!Number.isInteger(count) || count < 1) continue;

    const rawYear = parts[cols.yearIdx].trim();
    const year = /^\d{4}$/.test(rawYear) ? Number.parseInt(rawYear, 10) : null;

    records.push({ name: rawName, sex: normalizedSex, year, count });
  }

  return records;
}

function getChDecadeIndex(year) {
  if (year < 1920) return 0; // 1915-1919
  const idx = Math.floor((year - 1920) / 10) + 1;
  return Math.max(0, Math.min(CH_DECADE_COUNT - 1, idx));
}

function hasNonAscii(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 128) return true;
  }
  return false;
}

/**
 * Aggregates Switzerland BFS records across birth years (1915–2025) and sexes,
 * filters deterministic placeholders and non-names, merges diacritic-folded variants
 * under the dominant canonical UTF-8 NFC spelling, and builds packed 16-integer
 * insights tuples: `[male, female, peakYear, peakCount, ...12 decades (1915-1919..2020-2025)]`.
 */
export function aggregateChRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("No Switzerland BFS records provided");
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

    const canonical = canonicalizeChName(rawName);
    if (!canonical) {
      if (rawName) excludedNonNames.add(rawName);
      continue;
    }

    const hygiene = validateChName(canonical);
    if (!hygiene.valid) {
      if (hygiene.reason === "placeholder") {
        excludedPlaceholders.add(canonical);
      } else {
        excludedNonNames.add(canonical);
      }
      continue;
    }
    const key = hygiene.folded;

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
        decades: new Array(CH_DECADE_COUNT).fill(0),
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
      group.decades[getChDecadeIndex(year)] += count;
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
    minTotal: CH_UNISEX_MIN_TOTAL,
    minMinorityRatio: CH_UNISEX_MIN_MINORITY_RATIO,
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
      minYear: Number.isFinite(minYear) ? minYear : 1915,
      maxYear: Number.isFinite(maxYear) ? maxYear : 2025,
    },
  };
}

export function renderChUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderUnisexNamesTs({
    scriptName: "scripts/build-ch-names.mjs",
    description: `Official Switzerland BFS unisex first-names set (${yearRange}, >= ${CH_UNISEX_MIN_TOTAL.toLocaleString("en-US")} residents and >= ${Math.round(CH_UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex).`,
    sourceLabel: CH_BFS_SOURCE_LABEL,
    sourceUrl: CH_BFS_SOURCE_URL,
    license: CH_BFS_LICENSE,
    exportName: "CH_UNISEX_NAMES",
    countExportName: "CH_UNISEX_NAMES_COUNT",
    unisexNames,
  });
}

export function renderChNamesMetaTs(stats) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderNamesMetaTs({
    scriptName: "scripts/build-ch-names.mjs",
    description: `Official Switzerland BFS metadata (${yearRange}) and deterministically derived unisex reference set.`,
    sourceLabel: CH_BFS_SOURCE_LABEL,
    sourceName: CH_BFS_SOURCE_NAME,
    sourceUrl: CH_BFS_SOURCE_URL,
    license: CH_BFS_LICENSE,
    yearRange,
    unisexImportPath: "../chUnisexNames",
    unisexExportName: "CH_UNISEX_NAMES",
    unisexCountExportName: "CH_UNISEX_NAMES_COUNT",
    placeholderExportName: "CH_PLACEHOLDER_NAMES",
    placeholders: CH_PLACEHOLDER_LIST,
    countExportName: "CH_NAMES_DB_COUNT",
    metaExportName: "CH_NAMES_DB_META",
    stats,
  });
}

function parseCliArgs(argv) {
  let malePath = "";
  let femalePath = "";
  let outDir = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--male" || arg === "-m") {
      malePath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--female" || arg === "-f") {
      femalePath = argv[i + 1] ?? "";
      i += 1;
    } else if (arg === "--out-dir" || arg === "-o") {
      outDir = argv[i + 1] ?? "";
      i += 1;
    }
  }
  return { malePath, femalePath, outDir };
}

function runCli() {
  const { malePath, femalePath, outDir } = parseCliArgs(process.argv.slice(2));
  if (!malePath || !femalePath) {
    console.error(
      "Usage: node scripts/build-ch-names.mjs --male <path/to/ch-male.csv> --female <path/to/ch-female.csv>",
    );
    process.exit(1);
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const targetDir = outDir ? resolve(outDir) : resolve(repoRoot, "src/data/ch");

  const maleRecords = parseBfsCsv(readFileSync(resolve(malePath), "utf8"), "M");
  const femaleRecords = parseBfsCsv(readFileSync(resolve(femalePath), "utf8"), "F");
  const {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders,
    excludedNonNames,
    insights,
    stats,
  } = aggregateChRecords([...maleRecords, ...femaleRecords]);

  const { binary: binaryPayload } = packageFrontCodedBinary(sortedNames, filteredCounts);
  const unisexTs = renderChUnisexNamesTs(stats, unisexNames);
  const metaTs = renderChNamesMetaTs(stats);
  const insightsBrotli = compressInsightsBrotli(insights);

  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "chUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");

  writeOutputFile(binPath, binaryPayload);
  writeOutputFile(unisexPath, unisexTs, "utf8");
  writeOutputFile(metaPath, metaTs, "utf8");
  writeOutputFile(insightsPath, insightsBrotli);

  const binGzipBytes = gzipSync(binaryPayload, { level: 6 }).byteLength;
  console.log(
    [
      `Switzerland BFS ${stats.minYear}-${stats.maxYear}:`,
      `  Valid unique names:    ${stats.count.toLocaleString()}`,
      `  Excluded placeholders: ${excludedPlaceholders.length} (${excludedPlaceholders.join(", ")})`,
      `  Excluded non-names:    ${excludedNonNames.length} (${excludedNonNames.slice(0, 15).join(", ")})`,
      `  Derived unisex names:  ${stats.unisexCount.toLocaleString()}`,
      `  Count range:           ${stats.minCount} – ${stats.maxCount.toLocaleString()}`,
      `  Total residents:       ${stats.totalBirths.toLocaleString()}`,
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
