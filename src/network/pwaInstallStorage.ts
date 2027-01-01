/**
 * Deferred PWA install prompt cooldown storage helpers.
 *
 * Kept separate from `storage.ts` so landing-page consumers never pull PWA
 * install dismissal persistence into the initial JS bundle.
 */

import { getBrowserStorage, readStorageItem, writeStorageItem } from "./storage/core";
import {
  PWA_INSTALL_DISMISS_COOLDOWN_MS,
  PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
} from "./storageKeys";

/**
 * Safely reads the timestamp (ms since epoch) when the user last dismissed
 * the contextual Podium PWA install prompt, or `null` if absent/invalid/blocked.
 */
export function loadPwaInstallDismissedAt(): number | null {
  const storage = getBrowserStorage("localStorage");
  const raw = readStorageItem(storage, PWA_INSTALL_DISMISSED_AT_STORAGE_KEY);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

/**
 * Safely persists the Podium PWA install prompt dismissal timestamp to
 * `localStorage`, guarding against private-browsing and quota errors.
 */
export function savePwaInstallDismissedAt(timestamp: number = Date.now()): boolean {
  const safeTs =
    typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0
      ? Math.floor(timestamp)
      : Date.now();
  const storage = getBrowserStorage("localStorage");
  return writeStorageItem(storage, PWA_INSTALL_DISMISSED_AT_STORAGE_KEY, String(safeTs));
}

/**
 * Returns `true` when the Podium PWA install prompt was dismissed within `cooldownMs`
 * (default 14 days). Returns `false` if never dismissed, expired, or storage is blocked.
 */
export function isPwaInstallPromptInCooldown(
  now: number = Date.now(),
  cooldownMs: number = PWA_INSTALL_DISMISS_COOLDOWN_MS,
): boolean {
  const dismissedAt = loadPwaInstallDismissedAt();
  if (dismissedAt === null) {
    return false;
  }
  const safeNow = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const elapsed = safeNow - dismissedAt;
  return elapsed >= 0 && elapsed < cooldownMs;
}
