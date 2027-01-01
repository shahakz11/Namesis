#!/usr/bin/env node
/**
 * Reproducible SSA U.S. baby names dataset builder for Namesis.
 *
 * Thin SSA source adapter delegating front-coding, NFCB v1 binary encoding,
 * round-trip verification, unisex derivation, and Brotli compression to
 * `scripts/lib/dataset-packager.mjs`.
 *
 * Ingests official U.S. Social Security Administration `names.zip`
 * (or a directory containing `yob1880.txt`–`yob2025.txt`), aggregates
 * male + female counts per canonical ASCII name, excludes the 26 unedited
 * SSA placeholder tokens, and emits:
 *   - `src/data/usa/namesDbData.bin`: NFCB v1 compact binary lookup payload
 *   - `src/data/usa/namesMeta.ts`: counts, attribution, and derived unisex re-exports
 *   - `src/data/usaUnisexNames.ts`: standalone unisex reference set
 *   - `src/data/usa/nameInsightsData.json.br`: Brotli-compressed demographic insights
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
import { gzipSync } from "node:zlib";
import {
  BINARY_NAMES_HEADER_BYTES,
  BINARY_NAMES_MAGIC,
  BINARY_NAMES_SEPARATOR,
  BINARY_NAMES_VERSION,
  compressInsightsBrotli,
  createLatinHygieneValidator,
  DEFAULT_UNISEX_MIN_MINORITY_RATIO,
  DEFAULT_UNISEX_MIN_TOTAL,
  deriveUnisexNames,
  encodeFrontCoded,
  encodeFrontCodedBinary,
  mergeClericalPlaceholders,
  readZipEntries,
  sortLexicographically,
  validateLatinNameToken,
  verifyFrontCodedBinary,
} from "./lib/dataset-packager.mjs";

export {
  BINARY_NAMES_HEADER_BYTES,
  BINARY_NAMES_MAGIC,
  BINARY_NAMES_SEPARATOR,
  BINARY_NAMES_VERSION,
  encodeFrontCoded,
  encodeFrontCodedBinary,
  verifyFrontCodedBinary,
};

export const SSA_PLACEHOLDER_LIST = mergeClericalPlaceholders(
  [
    "Childnotnamed",
    "Infantboy",
    "Infantfemale",
    "Infantgirl",
    "Infantmale",
    "Infantof",
    "Nonamegiven",
    "Unkown",
  ],
  { asciiOnly: true },
);

const validateSsaName = createLatinHygieneValidator({
  extraPlaceholders: SSA_PLACEHOLDER_LIST,
});
const YOB_FILE_REGEX = /^yob(\d{4})\.txt$/;
const ASCII_NAME_REGEX = /^[A-Za-z]+$/;

const UNISEX_MIN_TOTAL = DEFAULT_UNISEX_MIN_TOTAL;
const UNISEX_MIN_MINORITY_RATIO = DEFAULT_UNISEX_MIN_MINORITY_RATIO;

/**
 * Normalizes a raw SSA ASCII name to canonical TitleCase (e.g. "MARY" -> "Mary").
 * Returns `""` for non-ASCII tokens or names failing shared Latin structural hygiene
 * (4+ repeated characters, standalone Roman numerals, or spaced initial pairs).
 */
export function canonicalizeSsaName(rawName) {
  const trimmed = String(rawName ?? "").trim();
  if (!ASCII_NAME_REGEX.test(trimmed)) {
    return "";
  }
  if (!validateLatinNameToken(trimmed, { checkPlaceholders: false }).valid) {
    return "";
  }
  return trimmed[0].toUpperCase() + trimmed.slice(1).toLowerCase();
}

/**
 * Reads `yobYYYY.txt` entries from a standard ZIP buffer using the shared ZIP reader.
 */
export function readYobFilesFromZipBuffer(zipBuffer) {
  const zipEntries = readZipEntries(zipBuffer, (fileName) => {
    const baseName = fileName.split("/").pop() ?? "";
    return YOB_FILE_REGEX.test(baseName);
  });

  const entries = zipEntries.map(({ fileName, data }) => {
    const baseName = fileName.split("/").pop() ?? "";
    const match = YOB_FILE_REGEX.exec(baseName);
    return {
      year: Number.parseInt(match[1], 10),
      fileName: baseName,
      content: data.toString("utf8"),
    };
  });

  entries.sort((a, b) => a.year - b.year);
  return entries;
}

/**
 * Reads `yobYYYY.txt` entries from either a `.zip` file or an extracted directory.
 */
export function readYobEntriesFromPath(inputPath) {
  const stats = statSync(inputPath);
  if (stats.isDirectory()) {
    return readdirSync(inputPath)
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

      const rawName = parts[0].trim();
      const sex = parts[1].trim().toUpperCase();
      const count = Number.parseInt(parts[2].trim(), 10);

      if (
        !ASCII_NAME_REGEX.test(rawName) ||
        (sex !== "M" && sex !== "F") ||
        !Number.isInteger(count) ||
        count < 1
      ) {
        throw new Error(`Invalid SSA record in ${entry.fileName}:${i + 1}: "${line}"`);
      }

      totalRawBirths += count;
      const canonical = canonicalizeSsaName(rawName);
      if (!canonical) {
        continue;
      }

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
    const hygiene = validateSsaName(name);
    if (!hygiene.valid) {
      if (hygiene.reason === "placeholder") {
        excludedPlaceholders.push(name);
      }
      continue;
    }
    filteredCounts.set(name, count);
    totalBirths += count;
    if (count < minCount) minCount = count;
    if (count > maxCount) maxCount = count;
  }

  excludedPlaceholders.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const sortedNames = sortLexicographically(filteredCounts.keys());
  const unisexNames = deriveUnisexNames(sortedNames, filteredCounts, maleCounts, femaleCounts, {
    minTotal: UNISEX_MIN_TOTAL,
    minMinorityRatio: UNISEX_MIN_MINORITY_RATIO,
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
 * Generates deterministic TypeScript source for `src/data/usaUnisexNames.ts`.
 * Kept byte-identical to the pre-refactor SSA output.
 */
export function renderUsaUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  const packedUnisex = JSON.stringify(unisexNames.join(","));

  return `/**
 * Auto-generated by \`scripts/build-usa-names.mjs\` — do not edit manually.
 *
 * Official U.S. Social Security Administration (SSA) unisex first-names set
 * (${yearRange}, >= ${UNISEX_MIN_TOTAL.toLocaleString("en-US")} births and >= ${Math.round(UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex,
 * excluding the ${SSA_PLACEHOLDER_LIST.length} SSA placeholder tokens).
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
 * Kept byte-identical to the pre-refactor SSA output.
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

      const rawName = parts[0].trim();
      const sex = parts[1].trim().toUpperCase();
      const count = Number.parseInt(parts[2].trim(), 10);

      if (
        !ASCII_NAME_REGEX.test(rawName) ||
        (sex !== "M" && sex !== "F") ||
        !Number.isInteger(count) ||
        count < 1
      ) {
        throw new Error(`Invalid SSA record in ${entry.fileName}:${i + 1}: "${line}"`);
      }

      const canonical = canonicalizeSsaName(rawName);
      if (!canonical || !validateSsaName(canonical).valid) {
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

  const sortedNames = sortLexicographically(byName.keys());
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
  const unisexTs = renderUsaUnisexNamesTs(stats, unisexNames);
  const metaTs = renderUsaNamesMetaTs(stats, unisexNames);
  const insightsMap = buildUsaNameInsights(yobEntries);
  const insightsBrotli = compressInsightsBrotli(insightsMap);

  mkdirSync(targetDir, { recursive: true });
  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "usaUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");
  writeFileSync(binPath, binaryPayload);
  writeFileSync(unisexPath, unisexTs, "utf8");
  writeFileSync(metaPath, metaTs, "utf8");
  writeFileSync(insightsPath, insightsBrotli);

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
      `  Compact binary (.bin): ${(binRawBytes / 1024).toFixed(1)} KB raw / ${(binGzipBytes / 1024).toFixed(1)} KB gzip (L6)`,
      `  Insights Brotli:       ${(insightsBrotli.byteLength / 1024).toFixed(1)} KB (${Object.keys(insightsMap).length.toLocaleString()} names)`,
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
