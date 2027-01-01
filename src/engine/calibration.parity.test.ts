// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeFrontCodedBinaryNames } from "@/data/binaryNamesCodec";
import { COUNTRY_DATASET_MANIFEST } from "@/data/countryDatasetManifest";
import { COUNTRY_REGISTRY } from "@/data/countryRegistry";
import type { CountryCode } from "@/types";
import { classifyBucket, MAX_BOTS_PER_ROOM, pickBotGuess } from "./bots";
import { COUNTRY_CALIBRATIONS } from "./calibration";
import { getAllActiveConstraintIds, matchesConstraint } from "./constraints";
import { createNameDatabase } from "./database";

const REPO_ROOT = resolve(__dirname, "../..");

const EMPIRICAL_BANDS = Object.freeze({
  ultraRareMaxExclusive: Object.freeze({ min: 0.44, max: 0.54 }),
  legendaryMaxExclusive: Object.freeze({ min: 0.78, max: 0.86 }),
  veryRareMaxExclusive: Object.freeze({ min: 0.9, max: 0.95 }),
  rareMaxExclusive: Object.freeze({ min: 0.955, max: 0.985 }),
  familiarMaxExclusive: Object.freeze({ min: 0.988, max: 0.997 }),
  bigBlunderMinInclusive: Object.freeze({ min: 0.005, max: 0.025 }),
  commonMinInclusive: Object.freeze({ min: 0.004, max: 0.012 }),
  mediumPlusMinInclusive: Object.freeze({ min: 0.015, max: 0.038 }),
  uncommonPlusMinInclusive: Object.freeze({ min: 0.055, max: 0.095 }),
});

function loadDecodedCountryDataset(country: CountryCode): Record<string, number> {
  const manifest = COUNTRY_DATASET_MANIFEST[country];
  expect(manifest, `Missing COUNTRY_DATASET_MANIFEST entry for ${country}`).toBeDefined();
  const bin = new Uint8Array(readFileSync(resolve(REPO_ROOT, manifest.sourceFilePath)));
  return decodeFrontCodedBinaryNames(bin);
}

function fractionBelow(counts: readonly number[], maxExclusive: number): number {
  let matching = 0;
  for (const count of counts) {
    if (count < maxExclusive) matching += 1;
  }
  return matching / counts.length;
}

function fractionAtOrAbove(counts: readonly number[], minInclusive: number): number {
  let matching = 0;
  for (const count of counts) {
    if (count >= minInclusive) matching += 1;
  }
  return matching / counts.length;
}

function assertInBand(
  value: number,
  band: { readonly min: number; readonly max: number },
  label: string,
): void {
  const pct = (value * 100).toFixed(2);
  const minPct = (band.min * 100).toFixed(2);
  const maxPct = (band.max * 100).toFixed(2);
  expect(value, `${label} = ${pct}% (expected ${minPct}%–${maxPct}%)`).toBeGreaterThanOrEqual(
    band.min,
  );
  expect(value, `${label} = ${pct}% (expected ${minPct}%–${maxPct}%)`).toBeLessThanOrEqual(
    band.max,
  );
}

const CALIBRATION_COUNTRIES = Object.keys(COUNTRY_CALIBRATIONS) as CountryCode[];

describe("multi-country calibration parity guard", () => {
  it("enforces strictly monotonic threshold ladders and COUNTRY_REGISTRY ultraRareThreshold parity for every country", () => {
    expect(CALIBRATION_COUNTRIES.length).toBeGreaterThanOrEqual(6);

    for (const country of CALIBRATION_COUNTRIES) {
      const cal = COUNTRY_CALIBRATIONS[country];
      const registryEntry = COUNTRY_REGISTRY[country];

      expect(registryEntry, `Missing COUNTRY_REGISTRY entry for ${country}`).toBeDefined();
      expect(
        registryEntry.ui.ultraRareThreshold,
        `${country}: COUNTRY_REGISTRY.ui.ultraRareThreshold must match COUNTRY_CALIBRATIONS.ultraRareThreshold`,
      ).toBe(cal.ultraRareThreshold);

      // Rarity ladder: strictly increasing
      const {
        legendaryMaxExclusive,
        veryRareMaxExclusive,
        rareMaxExclusive,
        familiarMaxExclusive,
      } = cal.rarityTierThresholds;
      expect(cal.ultraRareThreshold, `${country} ultraRareThreshold > 0`).toBeGreaterThan(0);
      expect(
        legendaryMaxExclusive,
        `${country} legendaryMaxExclusive > ultraRareThreshold`,
      ).toBeGreaterThan(cal.ultraRareThreshold);
      expect(
        veryRareMaxExclusive,
        `${country} veryRareMaxExclusive > legendaryMaxExclusive`,
      ).toBeGreaterThan(legendaryMaxExclusive);
      expect(
        rareMaxExclusive,
        `${country} rareMaxExclusive > veryRareMaxExclusive`,
      ).toBeGreaterThan(veryRareMaxExclusive);
      expect(
        familiarMaxExclusive,
        `${country} familiarMaxExclusive > rareMaxExclusive`,
      ).toBeGreaterThan(rareMaxExclusive);
      expect(
        cal.rarityPctMaxCount,
        `${country} rarityPctMaxCount > familiarMaxExclusive`,
      ).toBeGreaterThan(familiarMaxExclusive);

      // Bot bucket ladder: strictly increasing
      const { uncommonMinInclusive, mediumMinInclusive, commonMinInclusive } =
        cal.botBucketThresholds;
      expect(uncommonMinInclusive, `${country} uncommonMinInclusive > 0`).toBeGreaterThan(0);
      expect(
        mediumMinInclusive,
        `${country} mediumMinInclusive > uncommonMinInclusive`,
      ).toBeGreaterThan(uncommonMinInclusive);
      expect(
        commonMinInclusive,
        `${country} commonMinInclusive > mediumMinInclusive`,
      ).toBeGreaterThan(mediumMinInclusive);

      expect(cal.bigBlunderThreshold, `${country} bigBlunderThreshold > 0`).toBeGreaterThan(0);
    }
  });

  it.each(CALIBRATION_COUNTRIES)(
    "%s thresholds fall within empirical percentile bands and keep non-rare bot pools >= 6 per active constraint",
    (country) => {
      const cal = COUNTRY_CALIBRATIONS[country];
      const decoded = loadDecodedCountryDataset(country);
      const entries = Object.entries(decoded);
      const counts = entries.map(([, count]) => count);
      expect(counts.length).toBeGreaterThan(0);

      assertInBand(
        fractionBelow(counts, cal.ultraRareThreshold),
        EMPIRICAL_BANDS.ultraRareMaxExclusive,
        `${country}.ultraRareThreshold (${cal.ultraRareThreshold})`,
      );
      assertInBand(
        fractionBelow(counts, cal.rarityTierThresholds.legendaryMaxExclusive),
        EMPIRICAL_BANDS.legendaryMaxExclusive,
        `${country}.legendaryMaxExclusive (${cal.rarityTierThresholds.legendaryMaxExclusive})`,
      );
      assertInBand(
        fractionBelow(counts, cal.rarityTierThresholds.veryRareMaxExclusive),
        EMPIRICAL_BANDS.veryRareMaxExclusive,
        `${country}.veryRareMaxExclusive (${cal.rarityTierThresholds.veryRareMaxExclusive})`,
      );
      assertInBand(
        fractionBelow(counts, cal.rarityTierThresholds.rareMaxExclusive),
        EMPIRICAL_BANDS.rareMaxExclusive,
        `${country}.rareMaxExclusive (${cal.rarityTierThresholds.rareMaxExclusive})`,
      );
      assertInBand(
        fractionBelow(counts, cal.rarityTierThresholds.familiarMaxExclusive),
        EMPIRICAL_BANDS.familiarMaxExclusive,
        `${country}.familiarMaxExclusive (${cal.rarityTierThresholds.familiarMaxExclusive})`,
      );
      assertInBand(
        fractionAtOrAbove(counts, cal.bigBlunderThreshold),
        EMPIRICAL_BANDS.bigBlunderMinInclusive,
        `${country}.bigBlunderThreshold (${cal.bigBlunderThreshold})`,
      );
      assertInBand(
        fractionAtOrAbove(counts, cal.botBucketThresholds.commonMinInclusive),
        EMPIRICAL_BANDS.commonMinInclusive,
        `${country}.commonMinInclusive (${cal.botBucketThresholds.commonMinInclusive})`,
      );
      assertInBand(
        fractionAtOrAbove(counts, cal.botBucketThresholds.mediumMinInclusive),
        EMPIRICAL_BANDS.mediumPlusMinInclusive,
        `${country}.mediumMinInclusive (${cal.botBucketThresholds.mediumMinInclusive})`,
      );
      assertInBand(
        fractionAtOrAbove(counts, cal.botBucketThresholds.uncommonMinInclusive),
        EMPIRICAL_BANDS.uncommonPlusMinInclusive,
        `${country}.uncommonMinInclusive (${cal.botBucketThresholds.uncommonMinInclusive})`,
      );

      // Every active constraint must retain at least MAX_BOTS_PER_ROOM (6) non-rare names (buckets 0, 1, 2)
      const activeConstraints = getAllActiveConstraintIds(country);
      expect(activeConstraints.length).toBeGreaterThan(0);

      for (const constraintId of activeConstraints) {
        let nonRareCount = 0;
        for (const [name, count] of entries) {
          if (classifyBucket(count, cal) < 3 && matchesConstraint(name, constraintId, country)) {
            nonRareCount += 1;
          }
        }
        expect(
          nonRareCount,
          `${country} constraint "${constraintId}" has only ${nonRareCount} non-rare bot candidates (need >= ${MAX_BOTS_PER_ROOM})`,
        ).toBeGreaterThanOrEqual(MAX_BOTS_PER_ROOM);
      }
    },
  );

  it("falls back cleanly from empty common bucket on IE starts_rare_letter across a 6-bot Easy room", () => {
    const decoded = loadDecodedCountryDataset("IE");
    const ieDb = createNameDatabase(decoded, { country: "IE" });
    const ieCal = COUNTRY_CALIBRATIONS.IE;

    const alreadyPicked = new Set<string>();
    const pickedBuckets: number[] = [];

    // Deterministic RNG always rolling 0.0 -> Easy targets bucket 0 (common), forcing fallback
    for (let i = 0; i < MAX_BOTS_PER_ROOM; i++) {
      const guess = pickBotGuess("starts_rare_letter", "easy", ieDb, alreadyPicked, () => 0, ieCal);
      expect(alreadyPicked.has(guess)).toBe(false);
      expect(matchesConstraint(guess, "starts_rare_letter", "IE")).toBe(true);
      const count = decoded[guess] ?? 0;
      const bucket = classifyBucket(count, ieCal);
      expect(bucket).toBeLessThan(3); // stays in medium/uncommon, never exhausts into rare
      alreadyPicked.add(guess);
      pickedBuckets.push(bucket);
    }

    expect(alreadyPicked.size).toBe(MAX_BOTS_PER_ROOM);
    expect(pickedBuckets.every((b) => b === 1 || b === 2)).toBe(true);
  });
});
