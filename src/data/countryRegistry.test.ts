import { afterEach, describe, expect, it } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryRarityExamples } from "@/data/countryRarityExamples";
import {
  COUNTRY_REGISTRY,
  type CountryDescriptor,
  getCountryDescriptor,
} from "@/data/countryRegistry";
import { getConstraintsForCountry } from "@/engine/constraints";
import { validateLiveInputWithConstraint } from "@/engine/constraints/validation";
import {
  __resetDefaultNameDatabaseForTests,
  __resetUsNameDatabaseForTests,
  loadNameDatabaseForCountry,
} from "@/engine/database";
import { loadHostSettings, saveHostSettings } from "@/network/storage/hostSettings";
import { DEFAULT_GAME_SETTINGS } from "@/types";
import { validateRumPayload } from "../../server/rum.js";
import {
  buildSocialPreviewMetadata,
  DEFAULT_CANONICAL_ORIGIN,
} from "../../server/socialPreview.js";
import {
  DEFAULT_GAME_COUNTRY,
  GAME_COUNTRIES,
  getDailyTimezoneForGameCountry,
  getDefaultLocaleForGameCountry,
  getSharedCountryConfig,
  getSharedCountrySocialLabels,
  isValidGameCountry,
  resolveGameCountry,
  SHARED_COUNTRIES,
} from "../../shared/countries.js";

describe("shared country registry exhaustiveness and cross-module resolution", () => {
  afterEach(() => {
    __resetDefaultNameDatabaseForTests(null);
    __resetUsNameDatabaseForTests(null);
    localStorage.clear();
  });

  it("defines complete shared and client descriptors for every key in GAME_COUNTRIES", () => {
    expect(Object.keys(SHARED_COUNTRIES).sort()).toEqual([...GAME_COUNTRIES].sort());
    expect(Object.keys(COUNTRY_REGISTRY).sort()).toEqual([...GAME_COUNTRIES].sort());

    for (const country of GAME_COUNTRIES) {
      expect(isValidGameCountry(country)).toBe(true);
      expect(resolveGameCountry(country)).toBe(country);

      const shared = getSharedCountryConfig(country);
      const descriptor: CountryDescriptor = getCountryDescriptor(country);
      expect(descriptor.code).toBe(country);
      expect(descriptor.shared).toBe(shared);
      expect(descriptor.activeConstraintIds.length).toBeGreaterThan(0);
      expect(descriptor.activeConstraintIdSet.size).toBe(descriptor.activeConstraintIds.length);
      expect(getDailyTimezoneForGameCountry(country)).toBe(shared.dailyTimezone);

      const meta = getCountryMeta(country, shared.defaultLocale);
      expect(meta.code).toBe(country);
      expect(meta.flag.length).toBeGreaterThan(0);
      expect(meta.shortLabel.length).toBeGreaterThan(0);
      expect(meta.homeTagline.length).toBeGreaterThan(0);

      const enMeta = getCountryMeta(country, "en");
      expect(enMeta.datasetName.split(enMeta.shortLabel).length - 1).toBeLessThanOrEqual(1);

      const rarityMeta = getCountryRarityExamples(country);
      expect(rarityMeta.metricUnit.he).toBe(descriptor.ui.copy.he.metricUnit);
      expect(rarityMeta.metricUnit.en).toBe(descriptor.ui.copy.en.metricUnit);
    }

    expect(getCountryMeta("CA", "en").datasetName).toBe("Statistics Canada Names Dataset");
    expect(getCountryMeta("AT", "en").datasetName).toBe("Statistik Austria Names Dataset");

    expect(isValidGameCountry("XX")).toBe(false);
    expect(resolveGameCountry("XX")).toBe(DEFAULT_GAME_COUNTRY);
  });

  it("sanitizes host settings via the registry for every key in GAME_COUNTRIES without crashing", () => {
    for (const country of GAME_COUNTRIES) {
      const descriptor = getCountryDescriptor(country);
      const firstRule = descriptor.activeConstraintIds[0];
      expect(firstRule).toBeDefined();
      if (!firstRule) continue;

      saveHostSettings({
        ...DEFAULT_GAME_SETTINGS,
        country,
        constraintMode: "custom",
        customConstraintId: firstRule,
        customConstraintPool: [firstRule, "not_a_valid_rule_id"],
      });

      const loaded = loadHostSettings(country);
      expect(loaded).not.toBeNull();
      expect(loaded?.country).toBe(country);
      expect(loaded?.customConstraintId).toBe(firstRule);
      expect(loaded?.customConstraintPool).toEqual([firstRule]);
    }
  });

  it("loads NameDatabase via loadNameDatabaseForCountry for every key in GAME_COUNTRIES", async () => {
    for (const country of GAME_COUNTRIES) {
      const db = await loadNameDatabaseForCountry(country);
      expect(db.country).toBe(country);
      expect(db.getCount()).toBeGreaterThan(0);
    }
  });

  it("validates live input with the country default locale without falling back to Hebrew for English-default countries", () => {
    for (const country of GAME_COUNTRIES) {
      const locale = getDefaultLocaleForGameCountry(country);
      const openConstraint = getConstraintsForCountry(country, locale)[0];
      expect(openConstraint).toBeDefined();
      if (!openConstraint) continue;

      const emptyResult = validateLiveInputWithConstraint("", openConstraint, country, locale);
      expect(emptyResult.validSyntax).toBe(false);
      expect(emptyResult.message.length).toBeGreaterThan(0);
      if (locale === "en") {
        expect(emptyResult.message).not.toMatch(/[\u0590-\u05FF]/);
      }
    }
  });

  it("accepts shard RUM events in server/rum.ts for every key in GAME_COUNTRIES and rejects unknown codes", () => {
    for (const country of GAME_COUNTRIES) {
      const result = validateRumPayload({
        v: 1,
        sessionId: "sess_country_registry_01",
        deviceClass: "desktop",
        connectionType: "4g",
        events: [
          {
            kind: "shard",
            country,
            durationMs: 42,
            outcome: "ok",
            httpStatus: 200,
            phase: "room:results",
            ts: 1200,
          },
        ],
      });
      expect(result.ok).toBe(true);
    }

    const invalid = validateRumPayload({
      v: 1,
      sessionId: "sess_country_registry_01",
      deviceClass: "desktop",
      connectionType: "4g",
      events: [
        {
          kind: "shard",
          country: "ZZ",
          durationMs: 42,
          outcome: "ok",
          httpStatus: 200,
          phase: "room:results",
          ts: 1200,
        },
      ],
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toBe("INVALID_COUNTRY");
    }
  });

  it("resolves social preview metadata in server/socialPreview.ts for every key in GAME_COUNTRIES", () => {
    for (const country of GAME_COUNTRIES) {
      const shared = getSharedCountryConfig(country);
      const socialLabels = getSharedCountrySocialLabels(country);
      const dailyPreview = buildSocialPreviewMetadata(
        new URLSearchParams({ daily: "2026-04-10", c: country, target: "350" }),
        DEFAULT_CANONICAL_ORIGIN,
      );
      expect(dailyPreview).not.toBeNull();
      expect(dailyPreview?.locale).toBe(shared.defaultLocale);
      const expectedLabel = shared.defaultLocale === "en" ? socialLabels.en : socialLabels.he;
      expect(dailyPreview?.description).toContain(expectedLabel);
      if (shared.defaultLocale === "en") {
        expect(dailyPreview?.title).not.toMatch(/[\u0590-\u05FF]/);
        expect(dailyPreview?.description).not.toMatch(/[\u0590-\u05FF]/);
      }
    }
  });
});
