/**
 * Lightweight lazy loader & in-memory cache for the inline avatar picker drawer.
 *
 * Keeps `avatarPicker.ts` out of the initial Home entry chunk until the user
 * clicks `#btn-home-avatar-toggle`.
 */

import type { createAvatarPicker } from "./avatarPicker";

export type CreateAvatarPickerFn = typeof createAvatarPicker;

interface AvatarPickerModule {
  createAvatarPicker: CreateAvatarPickerFn;
}

const defaultImportAvatarPicker = (): Promise<AvatarPickerModule> => import("./avatarPicker");

let importAvatarPickerImpl: () => Promise<AvatarPickerModule> = defaultImportAvatarPicker;
let cachedCreateAvatarPicker: CreateAvatarPickerFn | null = null;
let pendingAvatarPicker: Promise<CreateAvatarPickerFn> | null = null;

/**
 * Registers an already-loaded `createAvatarPicker` implementation (used by test setup).
 */
export function registerLoadedAvatarPicker(fn: CreateAvatarPickerFn): void {
  cachedCreateAvatarPicker = fn;
}

/**
 * Returns the cached `createAvatarPicker` function synchronously if loaded, or `null`.
 */
export function getLoadedAvatarPicker(): CreateAvatarPickerFn | null {
  return cachedCreateAvatarPicker;
}

/**
 * Dynamically loads `avatarPicker.ts` once and caches `createAvatarPicker`.
 * Resets the in-flight promise on transient failure so subsequent clicks can retry.
 */
export function loadAvatarPicker(): Promise<CreateAvatarPickerFn> {
  if (cachedCreateAvatarPicker) {
    return Promise.resolve(cachedCreateAvatarPicker);
  }
  if (!pendingAvatarPicker) {
    pendingAvatarPicker = importAvatarPickerImpl()
      .then((mod) => {
        cachedCreateAvatarPicker = mod.createAvatarPicker;
        return mod.createAvatarPicker;
      })
      .catch((err) => {
        pendingAvatarPicker = null;
        throw err;
      });
  }
  return pendingAvatarPicker;
}

/**
 * Test-only hook to reset cached state or override the dynamic importer.
 */
export function resetAvatarPickerLoaderForTest(
  customImporter?: () => Promise<AvatarPickerModule>,
): void {
  cachedCreateAvatarPicker = null;
  pendingAvatarPicker = null;
  importAvatarPickerImpl = customImporter ?? defaultImportAvatarPicker;
}
