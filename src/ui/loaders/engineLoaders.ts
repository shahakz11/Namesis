/**
 * Tier 1 lazy loaders for engine, data, and audio modules.
 *
 * Leaf tier: depends only on `src/ui/lazyLoader.ts` and dynamically imports
 * non-UI engine/data/audio chunks.
 */

import { createLazyModuleLoader, type LazyModuleLoader } from "../lazyLoader";

type RoomEngineModule = typeof import("@/engine/room");
type ScoringModule = typeof import("@/engine/scoring");
type DatabaseModule = typeof import("@/engine/database");
type BotsModule = typeof import("@/engine/bots");
type ConstraintsModule = typeof import("@/engine/constraints");
type DailyEngineModule = typeof import("@/engine/daily");
type MatchRecorderModule = typeof import("@/network/matchRecorder");
type NameInsightsDataModule = typeof import("@/data/nameInsights");
type AudioModule = typeof import("@/audio");

export const roomEngineLoader: LazyModuleLoader<RoomEngineModule> =
  createLazyModuleLoader<RoomEngineModule>("roomEngine", () => import("@/engine/room"));

export const scoringLoader: LazyModuleLoader<ScoringModule> = createLazyModuleLoader<ScoringModule>(
  "scoring",
  () => import("@/engine/scoring"),
);

export const databaseLoader: LazyModuleLoader<DatabaseModule> =
  createLazyModuleLoader<DatabaseModule>("database", () => import("@/engine/database"));

export const botsLoader: LazyModuleLoader<BotsModule> = createLazyModuleLoader<BotsModule>(
  "bots",
  () => import("@/engine/bots"),
);

export const constraintsLoader: LazyModuleLoader<ConstraintsModule> =
  createLazyModuleLoader<ConstraintsModule>("constraints", () => import("@/engine/constraints"));

export const dailyEngineLoader: LazyModuleLoader<DailyEngineModule> =
  createLazyModuleLoader<DailyEngineModule>("dailyEngine", () => import("@/engine/daily"));

export const matchRecorderLoader: LazyModuleLoader<MatchRecorderModule> =
  createLazyModuleLoader<MatchRecorderModule>(
    "matchRecorder",
    () => import("@/network/matchRecorder"),
  );

export const nameInsightsDataLoader: LazyModuleLoader<NameInsightsDataModule> =
  createLazyModuleLoader<NameInsightsDataModule>(
    "nameInsights",
    () => import("@/data/nameInsights"),
  );

export const audioLoader: LazyModuleLoader<AudioModule> = createLazyModuleLoader<AudioModule>(
  "audio",
  () => import("@/audio"),
);
