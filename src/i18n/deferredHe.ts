/**
 * Deferred Hebrew (`he`) UI string catalog for lazy-loaded screens and modals.
 *
 * Kept out of the initial entry bundle by registering on demand via
 * `ensureDeferredHeCatalog()` in `src/i18n/index.ts`.
 */

import { deferredComponentsHe } from "./deferred/componentsHe";
import { deferredGameplayHe } from "./deferred/gameplayHe";
import { deferredLobbyHe } from "./deferred/lobbyHe";
import { deferredMetaHe } from "./deferred/metaHe";
import { deferredModalsHe } from "./deferred/modalsHe";

export const deferredHeCatalog = {
  ...deferredGameplayHe,
  ...deferredModalsHe,
  ...deferredLobbyHe,
  ...deferredComponentsHe,
  ...deferredMetaHe,
} as const;

export type DeferredTranslationKey = keyof typeof deferredHeCatalog;
