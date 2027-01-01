// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAllActiveConstraintIds } from "@/engine/constraints";
import { buildSocialPreviewMetadata } from "../../server/socialPreview";
import { CUSTOM_RULE_PRESETS_STORAGE_KEY, getCustomRulePresetsStorageKey } from "./protocol";
import {
  buildRulePresetUrl,
  deleteRulePreset,
  extractRulePresetFromUrl,
  getActiveConstraintIdsForCountry,
  loadRulePresets,
  MAX_RULE_PRESET_NAME_LENGTH,
  MAX_RULE_PRESET_URL_LENGTH,
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  sanitizeRulePresetName,
  saveRulePreset,
} from "./rulePresets";
import { extractLocaleFromUrl } from "./url";

function createFailingStorage(options: {
  initial?: Record<string, string>;
  failSetItem?: Error;
  failRemoveItem?: Error;
}): Storage {
  const store = new Map<string, string>(Object.entries(options.initial ?? {}));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      if (options.failRemoveItem) {
        throw options.failRemoveItem;
      }
      store.delete(key);
    },
    setItem(key: string, value: string) {
      if (options.failSetItem) {
        throw options.failSetItem;
      }
      store.set(key, value);
    },
  };
}

describe("rulePresets storage verification and collision policies", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("returns storage_failed when setItem throws QuotaExceededError or SecurityError", () => {
    const quotaError = Object.assign(new Error("Quota exceeded"), { name: "QuotaExceededError" });
    const quotaStorage = createFailingStorage({ failSetItem: quotaError });
    const quotaResult = saveRulePreset(
      {
        name: "Friday Pack",
        country: "US",
        ruleIds: ["starts_a", "ends_a"],
      },
      quotaStorage,
    );
    expect(quotaResult.saved).toBeNull();
    expect(quotaResult.reason).toBe("storage_failed");
    expect(quotaResult.presets).toEqual([]);

    const securityError = Object.assign(new Error("Blocked"), { name: "SecurityError" });
    const securityStorage = createFailingStorage({ failSetItem: securityError });
    const securityResult = saveRulePreset(
      {
        name: "Blocked Pack",
        country: "IL",
        ruleIds: ["starts_alef"],
      },
      securityStorage,
    );
    expect(securityResult.saved).toBeNull();
    expect(securityResult.reason).toBe("storage_failed");
    expect(securityResult.presets).toEqual([]);

    const nullStorageResult = saveRulePreset(
      {
        name: "Null Storage",
        country: "US",
        ruleIds: ["starts_a"],
      },
      null,
    );
    expect(nullStorageResult.saved).toBeNull();
    expect(nullStorageResult.reason).toBe("storage_failed");
  });

  it("reports storage_failed and preserves existing presets when deleteRulePreset fails to persist", () => {
    const seed = saveRulePreset({
      name: "Keep Me",
      country: "US",
      ruleIds: ["starts_a"],
    });
    expect(seed.saved).not.toBeNull();

    // Failing removeItem (deleting last preset)
    const failingRemove = createFailingStorage({
      initial: {
        ...Object.fromEntries(
          Array.from({ length: window.localStorage.length }, (_, i) => {
            const k = window.localStorage.key(i)!;
            return [k, window.localStorage.getItem(k)!];
          }),
        ),
      },
      failRemoveItem: new Error("SecurityError"),
    });
    const removeFailRes = deleteRulePreset(seed.saved!.id, "US", failingRemove);
    expect(removeFailRes.ok).toBe(false);
    expect(removeFailRes.deleted).toBeNull();
    expect(removeFailRes.reason).toBe("storage_failed");
    expect(removeFailRes.presets).toHaveLength(1);

    // Add a second preset so deletion uses writeStorageItem (setItem)
    const second = saveRulePreset({
      name: "Second Pack",
      country: "US",
      ruleIds: ["ends_a"],
    });
    expect(second.saved).not.toBeNull();

    const failingUpdate = createFailingStorage({
      initial: {
        ...Object.fromEntries(
          Array.from({ length: window.localStorage.length }, (_, i) => {
            const k = window.localStorage.key(i)!;
            return [k, window.localStorage.getItem(k)!];
          }),
        ),
      },
      failSetItem: new Error("QuotaExceededError"),
    });
    const updateFailRes = deleteRulePreset(second.saved!.id, "US", failingUpdate);
    expect(updateFailRes.ok).toBe(false);
    expect(updateFailRes.deleted).toBeNull();
    expect(updateFailRes.reason).toBe("storage_failed");
    expect(updateFailRes.presets).toHaveLength(2);

    // Deleting unknown preset ID returns not_found
    const missingRes = deleteRulePreset("rp_missing", "US");
    expect(missingRes.ok).toBe(false);
    expect(missingRes.deleted).toBeNull();
    expect(missingRes.reason).toBe("not_found");
  });

  it("defaults to error collision policy instead of silently overwriting matching names", () => {
    const first = saveRulePreset({
      name: "Chaos Night",
      country: "US",
      ruleIds: ["starts_a", "unisex"],
    });
    expect(first.saved).not.toBeNull();

    const collision = saveRulePreset({
      name: "chaos night",
      country: "US",
      ruleIds: ["ends_y"],
    });
    expect(collision.saved).toBeNull();
    expect(collision.reason).toBe("name_collision");
    expect(collision.conflictingPreset?.id).toBe(first.saved!.id);
    expect(collision.conflictingPreset?.name).toBe("Chaos Night");

    // Original preset was not mutated
    const stored = loadRulePresets("US");
    expect(stored).toHaveLength(1);
    expect(stored[0]?.ruleIds).toEqual(["starts_a", "unisex"]);
  });

  it("supports overwrite collision policy to replace matching preset in place", () => {
    const first = saveRulePreset({
      name: "Chaos Night",
      country: "US",
      ruleIds: ["starts_a"],
    });
    const replaced = saveRulePreset({
      name: "Chaos Night",
      country: "US",
      ruleIds: ["ends_y", "unisex"],
      onCollision: "overwrite",
    });
    expect(replaced.saved?.id).toBe(first.saved?.id);
    expect(replaced.saved?.ruleIds).toEqual(["unisex", "ends_y"]);
    expect(loadRulePresets("US")).toHaveLength(1);
  });

  it("supports auto_suffix collision policy with unique numbered names within 24 chars including Hebrew", () => {
    // English unnamed shared pack saved twice
    const p1 = saveRulePreset({
      name: "Shared Rule Pack",
      country: "US",
      ruleIds: ["starts_a"],
      onCollision: "auto_suffix",
    });
    const p2 = saveRulePreset({
      name: "Shared Rule Pack",
      country: "US",
      ruleIds: ["ends_a"],
      onCollision: "auto_suffix",
    });
    const p3 = saveRulePreset({
      name: "Shared Rule Pack",
      country: "US",
      ruleIds: ["unisex"],
      onCollision: "auto_suffix",
    });

    expect(p1.saved?.name).toBe("Shared Rule Pack");
    expect(p2.saved?.name).toBe("Shared Rule Pack (2)");
    expect(p3.saved?.name).toBe("Shared Rule Pack (3)");
    expect(loadRulePresets("US")).toHaveLength(3);

    // 24-character Hebrew name must stay <= 24 chars without splitting characters
    const longHebrew = "אבגדהוזחטיכלמנסעפצקרשתאב";
    expect(longHebrew.length).toBe(MAX_RULE_PRESET_NAME_LENGTH);

    const h1 = saveRulePreset({
      name: longHebrew,
      country: "IL",
      ruleIds: ["starts_alef"],
      onCollision: "auto_suffix",
    });
    const h2 = saveRulePreset({
      name: longHebrew,
      country: "IL",
      ruleIds: ["unisex"],
      onCollision: "auto_suffix",
    });

    expect(h1.saved?.name).toBe(longHebrew);
    expect(h2.saved).not.toBeNull();
    expect(h2.saved!.name.length).toBeLessThanOrEqual(MAX_RULE_PRESET_NAME_LENGTH);
    expect(h2.saved!.name.endsWith(" (2)")).toBe(true);
    expect(h2.saved!.name).not.toContain("\uFFFD");
    expect(loadRulePresets("IL")).toHaveLength(2);
  });

  it("enforces the per-country limit when auto_suffix would create a 13th preset", () => {
    for (let i = 1; i <= MAX_SAVED_RULE_PRESETS_PER_COUNTRY; i += 1) {
      const res = saveRulePreset({
        name: "Shared Rule Pack",
        country: "US",
        ruleIds: ["starts_a"],
        onCollision: "auto_suffix",
      });
      expect(res.saved).not.toBeNull();
    }
    const overflow = saveRulePreset({
      name: "Shared Rule Pack",
      country: "US",
      ruleIds: ["ends_a"],
      onCollision: "auto_suffix",
    });
    expect(overflow.saved).toBeNull();
    expect(overflow.reason).toBe("limit_reached");
  });
});

describe("Custom rule presets localStorage CRUD & stateless ?preset= URLs", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("keeps canonical active constraint IDs aligned with src/engine/constraints for both IL and US", () => {
    expect(getActiveConstraintIdsForCountry("IL")).toEqual(getAllActiveConstraintIds("IL"));
    expect(getActiveConstraintIdsForCountry("US")).toEqual(getAllActiveConstraintIds("US"));
    expect(getActiveConstraintIdsForCountry("IL")).toHaveLength(17);
    expect(getActiveConstraintIdsForCountry("US")).toHaveLength(17);
  });

  it("round-trips IL and US presets through buildRulePresetUrl and extractRulePresetFromUrl under 240 chars", () => {
    const usRules = [
      "short_4",
      "long_7",
      "ends_a",
      "unisex",
      "no_repeated_letters",
      "has_double_letter",
      "ends_consonant",
    ] as const;
    const usUrl = buildRulePresetUrl("https://namesis.app/", {
      country: "US",
      ruleIds: [...usRules],
      name: "  Chaos   Night  ",
    });
    expect(usUrl).not.toBeNull();
    expect(usUrl?.length ?? 999).toBeLessThan(MAX_RULE_PRESET_URL_LENGTH);
    expect(extractRulePresetFromUrl(usUrl!)).toEqual({
      country: "US",
      ruleIds: [
        "short_4",
        "long_7",
        "ends_a",
        "unisex",
        "ends_consonant",
        "no_repeated_letters",
        "has_double_letter",
      ],
      name: "Chaos Night",
    });

    const longHebrewName = "אבגדהוזחטיכלמנסעפצקרשתאבגדה";
    const ilUrl = buildRulePresetUrl("https://namesis.app/", {
      country: "IL",
      ruleIds: ["starts_alef", "unisex", "starts_rare_letter"],
      name: longHebrewName,
    });
    expect(ilUrl).not.toBeNull();
    expect(ilUrl?.length ?? 999).toBeLessThan(MAX_RULE_PRESET_URL_LENGTH);
    const parsedIl = extractRulePresetFromUrl(ilUrl!);
    expect(parsedIl).toEqual({
      country: "IL",
      ruleIds: ["starts_alef", "unisex", "starts_rare_letter"],
      name: longHebrewName.slice(0, MAX_RULE_PRESET_NAME_LENGTH),
    });

    // Unnamed preset omits &n= and parses without name
    const unnamedUrl = buildRulePresetUrl("https://namesis.app/", {
      country: "US",
      ruleIds: ["starts_a"],
    });
    expect(unnamedUrl).toBe("https://namesis.app/?preset=1&c=US");
    expect(extractRulePresetFromUrl(unnamedUrl!)).toEqual({
      country: "US",
      ruleIds: ["starts_a"],
    });

    // Mismatch-only lang emission, round-trip with extractLocaleFromUrl, and social preview parity
    const ilEnPreset = buildRulePresetUrl("https://namesis.netlify.app/", {
      country: "IL",
      ruleIds: ["starts_alef", "unisex"],
      name: "Spice",
      locale: "en",
    });
    expect(ilEnPreset).toBe("https://namesis.netlify.app/?preset=201&c=IL&n=Spice&lang=en");
    expect(extractRulePresetFromUrl(ilEnPreset!)).toEqual({
      country: "IL",
      ruleIds: ["starts_alef", "unisex"],
      name: "Spice",
    });
    expect(extractLocaleFromUrl(ilEnPreset!)).toBe("en");
    expect(
      buildSocialPreviewMetadata(new URL(ilEnPreset!).searchParams, "https://namesis.netlify.app")
        ?.ogLocale,
    ).toBe("en_US");

    const usHePreset = buildRulePresetUrl("https://namesis.netlify.app/", {
      country: "US",
      ruleIds: ["starts_a", "unisex"],
      name: "אתגר",
      locale: "he",
    });
    expect(usHePreset).not.toBeNull();
    expect(usHePreset).toContain("&lang=he");
    expect(extractRulePresetFromUrl(usHePreset!)).toEqual({
      country: "US",
      ruleIds: ["starts_a", "unisex"],
      name: "אתגר",
    });
    expect(extractLocaleFromUrl(usHePreset!)).toBe("he");
    expect(
      buildSocialPreviewMetadata(new URL(usHePreset!).searchParams, "https://namesis.netlify.app")
        ?.ogLocale,
    ).toBe("he_IL");

    // Matching pairs and invalid locales omit lang
    expect(
      buildRulePresetUrl("https://namesis.app/", {
        country: "IL",
        ruleIds: ["starts_alef"],
        locale: "he",
      }),
    ).toBe("https://namesis.app/?preset=1&c=IL");
    expect(
      buildRulePresetUrl("https://namesis.app/", {
        country: "US",
        ruleIds: ["starts_a"],
        locale: "en",
      }),
    ).toBe("https://namesis.app/?preset=1&c=US");
    expect(
      buildRulePresetUrl("https://namesis.app/", {
        country: "IL",
        ruleIds: ["starts_alef"],
        locale: "es",
      }),
    ).toBe("https://namesis.app/?preset=1&c=IL");

    // Preserves MAX_RULE_PRESET_URL_LENGTH (240 chars) by dropping optional n before rejecting when lang is appended
    const longBasePath = `https://namesis.app/${"a".repeat(190)}`;
    const droppedNameUrl = buildRulePresetUrl(longBasePath, {
      country: "IL",
      ruleIds: ["starts_alef"],
      name: "LongPresetName",
      locale: "en",
    });
    expect(droppedNameUrl).not.toBeNull();
    expect(droppedNameUrl!.length).toBeLessThanOrEqual(MAX_RULE_PRESET_URL_LENGTH);
    expect(droppedNameUrl).toBe(`${longBasePath}?preset=1&c=IL&lang=en`);
    expect(extractLocaleFromUrl(droppedNameUrl!)).toBe("en");
    expect(extractRulePresetFromUrl(droppedNameUrl!)).toEqual({
      country: "IL",
      ruleIds: ["starts_alef"],
    });
  });

  it("rejects XSS strings, control characters, unknown countries, zero-rule payloads, and non-http(s) URLs", () => {
    // Non-http(s) base URLs & schemes
    expect(
      buildRulePresetUrl("javascript:alert(1)", { country: "US", ruleIds: ["starts_a"] }),
    ).toBeNull();
    expect(
      buildRulePresetUrl("file:///index.html", { country: "US", ruleIds: ["starts_a"] }),
    ).toBeNull();
    expect(extractRulePresetFromUrl("javascript:alert(1)?preset=1&c=US")).toBeNull();
    expect(extractRulePresetFromUrl("data:text/html,?preset=1&c=US")).toBeNull();

    // XSS & control chars in preset name
    expect(sanitizeRulePresetName("<script>alert(1)</script>")).toBeNull();
    expect(sanitizeRulePresetName('bad"quote')).toBeNull();
    expect(sanitizeRulePresetName("bad'quote")).toBeNull();
    expect(sanitizeRulePresetName("bad`tick")).toBeNull();
    expect(sanitizeRulePresetName("bad\\slash")).toBeNull();
    expect(sanitizeRulePresetName("bad\u0007bell")).toBeNull();
    expect(
      extractRulePresetFromUrl(
        "https://namesis.app/?preset=7&c=US&n=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
      ),
    ).toBeNull();
    expect(
      buildRulePresetUrl("https://namesis.app/", {
        country: "US",
        ruleIds: ["starts_a"],
        name: "<img src=x onerror=alert(1)>",
      }),
    ).toBeNull();

    // Unknown countries
    expect(extractRulePresetFromUrl("https://namesis.app/?preset=7&c=UK&n=Test")).toBeNull();
    expect(extractRulePresetFromUrl("https://namesis.app/?preset=7")).toBeNull();

    // Zero-rule / empty / out-of-range masks
    expect(buildRulePresetUrl("https://namesis.app/", { country: "US", ruleIds: [] })).toBeNull();
    expect(
      buildRulePresetUrl("https://namesis.app/", {
        country: "US",
        ruleIds: ["starts_alef"], // IL-only rule on US country
      }),
    ).toBeNull();
    expect(extractRulePresetFromUrl("https://namesis.app/?preset=0&c=US")).toBeNull();
    expect(extractRulePresetFromUrl("https://namesis.app/?preset=&c=US")).toBeNull();
    expect(extractRulePresetFromUrl("https://namesis.app/?preset=20000&c=US")).toBeNull();
    expect(extractRulePresetFromUrl("https://namesis.app/?preset=nothex&c=US")).toBeNull();
  });

  it("supports safe per-country localStorage CRUD, 12-preset cap, overwrite, and corrupt storage recovery", () => {
    expect(getCustomRulePresetsStorageKey("US")).toBe(`${CUSTOM_RULE_PRESETS_STORAGE_KEY}:US`);
    expect(loadRulePresets("US")).toEqual([]);

    const first = saveRulePreset({
      name: "Chaos Night",
      country: "US",
      ruleIds: ["short_4", "ends_a", "unisex"],
    });
    expect(first.saved).not.toBeNull();
    expect(first.presets).toHaveLength(1);
    expect(loadRulePresets("US")).toHaveLength(1);
    // Country isolation
    expect(loadRulePresets("IL")).toEqual([]);

    // Case-insensitive name overwrite updates in place when onCollision is "overwrite"
    const updated = saveRulePreset({
      name: "chaos night",
      country: "US",
      ruleIds: ["starts_a", "ends_y"],
      onCollision: "overwrite",
    });
    expect(updated.saved?.id).toBe(first.saved?.id);
    expect(updated.presets).toHaveLength(1);
    expect(updated.saved?.ruleIds).toEqual(["starts_a", "ends_y"]);

    // Validation errors
    expect(saveRulePreset({ name: "<bad>", country: "US", ruleIds: ["starts_a"] }).reason).toBe(
      "invalid_name",
    );
    expect(saveRulePreset({ name: "Empty", country: "US", ruleIds: [] }).reason).toBe(
      "empty_rules",
    );

    // Enforce 12-preset per-country cap
    for (let i = 2; i <= MAX_SAVED_RULE_PRESETS_PER_COUNTRY; i += 1) {
      const res = saveRulePreset({
        name: `Pack ${i}`,
        country: "US",
        ruleIds: ["starts_a"],
      });
      expect(res.saved).not.toBeNull();
    }
    expect(loadRulePresets("US")).toHaveLength(MAX_SAVED_RULE_PRESETS_PER_COUNTRY);
    const overflow = saveRulePreset({
      name: "Pack 13",
      country: "US",
      ruleIds: ["starts_a"],
    });
    expect(overflow.saved).toBeNull();
    expect(overflow.reason).toBe("limit_reached");

    // Delete & reset
    const afterDelete = deleteRulePreset(first.saved!.id, "US");
    expect(afterDelete.ok).toBe(true);
    expect(afterDelete.deleted?.id).toBe(first.saved!.id);
    expect(afterDelete.presets).toHaveLength(MAX_SAVED_RULE_PRESETS_PER_COUNTRY - 1);
    window.localStorage.removeItem(getCustomRulePresetsStorageKey("US"));
    expect(loadRulePresets("US")).toEqual([]);

    // Corrupt JSON & unsafe stored entries are safely ignored
    window.localStorage.setItem(getCustomRulePresetsStorageKey("IL"), "{broken-json");
    expect(loadRulePresets("IL")).toEqual([]);
    window.localStorage.setItem(
      getCustomRulePresetsStorageKey("IL"),
      JSON.stringify([
        { id: "bad1", name: "<script>", ruleIds: ["starts_alef"], updatedAt: 1 },
        { id: "bad2", name: "NoValidRules", ruleIds: ["starts_a"], updatedAt: 2 },
        { id: "ok1", name: "לילה חריף", ruleIds: ["starts_alef", "unisex"], updatedAt: 3 },
      ]),
    );
    expect(loadRulePresets("IL")).toEqual([
      {
        id: "ok1",
        name: "לילה חריף",
        country: "IL",
        ruleIds: ["starts_alef", "unisex"],
        updatedAt: 3,
      },
    ]);
  });
});
