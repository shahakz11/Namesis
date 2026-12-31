/**
 * Deferred English (`en`) UI string catalog for lazy-loaded screens and modals.
 *
 * Strictly typed against `DeferredTranslationKey` so any missing or misspelled
 * key fails `npm run typecheck` at compile time.
 */

import { deferredComponentsEn } from "./deferred/componentsEn";
import { deferredGameplayEn } from "./deferred/gameplayEn";
import { deferredLobbyEn } from "./deferred/lobbyEn";
import { deferredMetaEn } from "./deferred/metaEn";
import { deferredModalsEn } from "./deferred/modalsEn";
import type { DeferredTranslationKey } from "./deferredHe";

export const deferredEnCatalog = {
  ...deferredGameplayEn,
  ...deferredModalsEn,
  ...deferredLobbyEn,
  ...deferredComponentsEn,
  ...deferredMetaEn,
} satisfies Record<DeferredTranslationKey, string>;
