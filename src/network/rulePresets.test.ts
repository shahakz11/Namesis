// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import {
  deleteRulePreset,
  loadRulePresets,
  MAX_RULE_PRESET_NAME_LENGTH,
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  saveRulePreset,
} from "./rulePresets";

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
