#!/usr/bin/env node
/**
 * Reproducible France INSEE Fichier des prénoms dataset builder for Namesis.
 *
 * Thin INSEE source adapter delegating ZIP reading, front-coding, NFCB v1 binary
 * encoding, round-trip verification, unisex derivation, Brotli insights compression,
 * and metadata rendering to `scripts/lib/dataset-packager.mjs`.
 *
 * Ingests official INSEE Fichier des prénoms CSV/ZIP files (1900–2025, supporting
 * both `sexe;prenom;periode;valeur;rang` and classic `sexe;preusuel;annais;nombre`
 * schemas), filters placeholder tokens (`_PRENOMS_RARES`, etc.) and non-numeric years
 * (`XXXX`), preserves UTF-8 NFC canonical display forms, merges diacritic-folded
 * variants under the dominant canonical UTF-8 NFC spelling for deterministic
 * diacritic-insensitive lookup (`Chloé` / `Chloe`), and emits:
 *   - `src/data/fr/namesDbData.bin`: NFCB v1 compact binary lookup payload
 *   - `src/data/fr/namesMeta.ts`: counts, attribution, Licence Ouverte v2.0, and unisex re-exports
 *   - `src/data/frUnisexNames.ts`: standalone unisex reference set
 *   - `src/data/fr/nameInsightsData.json.br`: Brotli-compressed demographic insights
 *
 * Source: Institut national de la statistique et des études économiques (INSEE)
 *         https://www.insee.fr/fr/statistiques/8595130
 * License: Licence Ouverte v2.0 (Etalab)
 *
 * Usage:
 *   node scripts/build-fr-names.mjs --input /path/to/prenoms-2025-nat_csv.zip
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

export const FR_INSEE_SOURCE_NAME = "INSEE — Fichier des prénoms";
export const FR_INSEE_SOURCE_LABEL =
  "Institut national de la statistique et des études économiques (INSEE) — Fichier des prénoms";
export const FR_INSEE_SOURCE_URL = "https://www.insee.fr/fr/statistiques/8595130";
export const FR_INSEE_LICENSE = "Licence Ouverte v2.0 (Etalab)";

export const FR_PLACEHOLDER_LIST = Object.freeze([
  "_PRENOMS_RARES",
  "Anonyme",
  "Bébé",
  "Enfant",
  "Fille",
  "Garçon",
  "Inconnu",
  "Inconnue",
  "Non Renseigné",
  "Nouveau-Né",
  "Sans Prénom",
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

const FR_PLACEHOLDER_FOLDED_SET = new Set(FR_PLACEHOLDER_LIST.map((name) => foldLatinForKey(name)));

const FR_UNISEX_MIN_TOTAL = DEFAULT_UNISEX_MIN_TOTAL;
const FR_UNISEX_MIN_MINORITY_RATIO = DEFAULT_UNISEX_MIN_MINORITY_RATIO;
const FR_DECADE_COUNT = 13; // 1900s..2010s + 2020-2025

function titleCaseSegment(segment) {
  if (!segment) return "";
  const chars = Array.from(segment);
  const first = chars[0].toLocaleUpperCase("fr");
  const rest = chars.slice(1).join("").toLocaleLowerCase("fr");
  return (first + rest).normalize("NFC");
}

/**
 * Canonicalizes a raw INSEE first name (typically uppercase, e.g. `CHLOÉ`, `JEAN-LUC`,
 * `LÆTITIA`, `ANAŸS`) to UTF-8 NFC Title Case per segment. Returns `""` for sentinel
 * tokens (e.g. `_PRENOMS_RARES`), placeholders, or non-name rows.
 */
export function canonicalizeFrName(rawName) {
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

  // Title-case each letter segment separated by space, hyphen, or apostrophe
  const titleCased = cleaned
    .split(/([ \-'])/)
    .map((part) => (part === " " || part === "-" || part === "'" ? part : titleCaseSegment(part)))
    .join("")
    .normalize("NFC");

  return titleCased;
}

/**
 * Parses an INSEE Fichier des prénoms CSV string (semicolon-delimited) into
 * normalized annual `{ name, sex, year, count }` records.
 */
export function parseInseeCsv(csvText) {
  const text = String(csvText ?? "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error("INSEE CSV input is empty or missing data rows");
  }

  const headerParts = lines[0]
    .trim()
    .split(";")
    .map((col) => col.replace(/^"|"$/g, "").trim().toLowerCase());

  const sexIdx = headerParts.indexOf("sexe");
  const nameIdx =
    headerParts.indexOf("prenom") !== -1
      ? headerParts.indexOf("prenom")
      : headerParts.indexOf("preusuel");
  const yearIdx =
    headerParts.indexOf("periode") !== -1
      ? headerParts.indexOf("periode")
      : headerParts.indexOf("annais");
  const countIdx =
    headerParts.indexOf("valeur") !== -1
      ? headerParts.indexOf("valeur")
      : headerParts.indexOf("nombre");

  if (sexIdx === -1 || nameIdx === -1 || yearIdx === -1 || countIdx === -1) {
    throw new Error(`Unrecognized INSEE CSV header: "${lines[0].trim()}"`);
  }

  const records = [];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const parts = line.split(";");
    if (parts.length <= Math.max(sexIdx, nameIdx, yearIdx, countIdx)) continue;

    const rawSex = parts[sexIdx].replace(/^"|"$/g, "").trim();
    const rawName = parts[nameIdx].replace(/^"|"$/g, "").trim();
    const rawYear = parts[yearIdx].replace(/^"|"$/g, "").trim();
    const rawCount = parts[countIdx].replace(/^"|"$/g, "").trim();

    const sex = rawSex === "1" ? "M" : rawSex === "2" ? "F" : "";
    if (!sex || !rawName) continue;

    const count = Number.parseInt(rawCount, 10);
    if (!Number.isInteger(count) || count < 1) continue;

    const year = /^\d{4}$/.test(rawYear) ? Number.parseInt(rawYear, 10) : null;
    records.push({ name: rawName, sex, year, count });
  }

  return records;
}

/**
 * Reads INSEE CSV content from either a `.zip` archive or a raw `.csv` file.
 */
export function readInseeCsvFromPath(inputPath) {
  const buf = readFileSync(inputPath);
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const entries = readZipEntries(buf, (fileName) => fileName.toLowerCase().endsWith(".csv"));
    if (entries.length === 0) {
      throw new Error(`No .csv file found inside INSEE ZIP archive: ${inputPath}`);
    }
    return entries[0].data.toString("utf8");
  }
  return buf.toString("utf8");
}

function getFrDecadeIndex(year) {
  return Math.min(FR_DECADE_COUNT - 1, Math.max(0, Math.floor((year - 1900) / 10)));
}

function hasNonAscii(value) {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) >= 128) return true;
  }
  return false;
}

/**
 * Aggregates INSEE records across years and sexes, excludes `_PRENOMS_RARES` and
 * other placeholders, merges diacritic-folded variants under the highest-frequency
 * canonical UTF-8 NFC spelling, and builds packed 17-integer insights tuples:
 * `[male, female, peakYear, peakCount, ...13 decades (1900s..2020-2025)]`.
 */
export function aggregateFrRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error("No France INSEE records provided");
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

    if (rawName.includes("_")) {
      excludedPlaceholders.add(rawName);
      continue;
    }

    const canonical = canonicalizeFrName(rawName);
    if (!canonical) {
      if (rawName) excludedNonNames.add(rawName);
      continue;
    }

    const key = foldLatinForKey(canonical);
    if (FR_PLACEHOLDER_FOLDED_SET.has(key)) {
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
        decades: new Array(FR_DECADE_COUNT).fill(0),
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
      group.decades[getFrDecadeIndex(year)] += count;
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
    minTotal: FR_UNISEX_MIN_TOTAL,
    minMinorityRatio: FR_UNISEX_MIN_MINORITY_RATIO,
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
      minYear: Number.isFinite(minYear) ? minYear : 1900,
      maxYear: Number.isFinite(maxYear) ? maxYear : 2025,
    },
  };
}

export function renderFrUnisexNamesTs(stats, unisexNames) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderUnisexNamesTs({
    scriptName: "scripts/build-fr-names.mjs",
    description: `Official France INSEE unisex first-names set (${yearRange}, >= ${FR_UNISEX_MIN_TOTAL.toLocaleString("en-US")} births and >= ${Math.round(FR_UNISEX_MIN_MINORITY_RATIO * 100)}% share in each sex).`,
    sourceLabel: FR_INSEE_SOURCE_LABEL,
    sourceUrl: FR_INSEE_SOURCE_URL,
    license: FR_INSEE_LICENSE,
    exportName: "FR_UNISEX_NAMES",
    countExportName: "FR_UNISEX_NAMES_COUNT",
    unisexNames,
  });
}

export function renderFrNamesMetaTs(stats) {
  const yearRange = `${stats.minYear}-${stats.maxYear}`;
  return renderNamesMetaTs({
    scriptName: "scripts/build-fr-names.mjs",
    description: `Official France INSEE Fichier des prénoms metadata (${yearRange}) and deterministically derived unisex reference set.`,
    sourceLabel: FR_INSEE_SOURCE_LABEL,
    sourceName: FR_INSEE_SOURCE_NAME,
    sourceUrl: FR_INSEE_SOURCE_URL,
    license: FR_INSEE_LICENSE,
    yearRange,
    unisexImportPath: "../frUnisexNames",
    unisexExportName: "FR_UNISEX_NAMES",
    unisexCountExportName: "FR_UNISEX_NAMES_COUNT",
    placeholderExportName: "FR_PLACEHOLDER_NAMES",
    placeholders: FR_PLACEHOLDER_LIST,
    countExportName: "FR_NAMES_DB_COUNT",
    metaExportName: "FR_NAMES_DB_META",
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
    console.error("Usage: node scripts/build-fr-names.mjs --input <path/to/prenoms-nat.zip|csv>");
    process.exit(1);
  }

  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(scriptDir, "..");
  const targetDir = outDir ? resolve(outDir) : resolve(repoRoot, "src/data/fr");

  const csvText = readInseeCsvFromPath(resolve(inputPath));
  const records = parseInseeCsv(csvText);
  const {
    sortedNames,
    filteredCounts,
    unisexNames,
    excludedPlaceholders,
    excludedNonNames,
    insights,
    stats,
  } = aggregateFrRecords(records);

  const { binary: binaryPayload } = packageFrontCodedBinary(sortedNames, filteredCounts);
  const unisexTs = renderFrUnisexNamesTs(stats, unisexNames);
  const metaTs = renderFrNamesMetaTs(stats);
  const insightsBrotli = compressInsightsBrotli(insights);

  const binPath = join(targetDir, "namesDbData.bin");
  const metaPath = join(targetDir, "namesMeta.ts");
  const unisexPath = resolve(targetDir, "..", "frUnisexNames.ts");
  const insightsPath = join(targetDir, "nameInsightsData.json.br");

  writeOutputFile(binPath, binaryPayload);
  writeOutputFile(unisexPath, unisexTs, "utf8");
  writeOutputFile(metaPath, metaTs, "utf8");
  writeOutputFile(insightsPath, insightsBrotli);

  const binGzipBytes = gzipSync(binaryPayload, { level: 6 }).byteLength;
  console.log(
    [
      `France INSEE ${stats.minYear}-${stats.maxYear}:`,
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
