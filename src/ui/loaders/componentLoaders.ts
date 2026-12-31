/**
 * Tier 2 lazy loaders for deferred UI components, banners, modals, and PWA helpers.
 */

import { createLazyModuleLoader, DEFERRED_I18N, type LazyModuleLoader } from "../lazyLoader";

type AvatarPickerModule = typeof import("../components/avatarPicker");
type NameInsightsCardModule = typeof import("../components/nameInsights/nameInsightsCard");
type ReactionsModule = typeof import("../components/reactions");
type HostStatusBannerModule = typeof import("../components/hostStatusBanner");
type DailyChallengeBannerModule = typeof import("../components/dailyChallengeBanner");
type ImportedPresetBannerModule = typeof import("../components/importedPresetBanner");
type SoloCareerStripModule = typeof import("../components/soloCareerStrip");
type PwaInstallModule = typeof import("../pwaInstall");
type SwUpdateModule = typeof import("../swUpdate");
type ModalsModule = typeof import("../modals");

export const avatarPickerLoader: LazyModuleLoader<AvatarPickerModule> =
  createLazyModuleLoader<AvatarPickerModule>(
    "avatarPicker",
    () => import("../components/avatarPicker"),
    DEFERRED_I18N,
  );

export const nameInsightsCardLoader: LazyModuleLoader<NameInsightsCardModule> =
  createLazyModuleLoader<NameInsightsCardModule>(
    "nameInsightsCard",
    () => import("../components/nameInsights/nameInsightsCard"),
    DEFERRED_I18N,
  );

export const reactionsLoader: LazyModuleLoader<ReactionsModule> =
  createLazyModuleLoader<ReactionsModule>(
    "reactions",
    () => import("../components/reactions"),
    DEFERRED_I18N,
  );

export const hostStatusBannerLoader: LazyModuleLoader<HostStatusBannerModule> =
  createLazyModuleLoader<HostStatusBannerModule>(
    "hostStatusBanner",
    () => import("../components/hostStatusBanner"),
    DEFERRED_I18N,
  );

export const dailyChallengeBannerLoader: LazyModuleLoader<DailyChallengeBannerModule> =
  createLazyModuleLoader<DailyChallengeBannerModule>(
    "dailyChallengeBanner",
    () => import("../components/dailyChallengeBanner"),
    DEFERRED_I18N,
  );

export const importedPresetBannerLoader: LazyModuleLoader<ImportedPresetBannerModule> =
  createLazyModuleLoader<ImportedPresetBannerModule>(
    "importedPresetBanner",
    () => import("../components/importedPresetBanner"),
    DEFERRED_I18N,
  );

export const soloCareerStripLoader: LazyModuleLoader<SoloCareerStripModule> =
  createLazyModuleLoader<SoloCareerStripModule>(
    "soloCareerStrip",
    () => import("../components/soloCareerStrip"),
    DEFERRED_I18N,
  );

export const pwaInstallLoader: LazyModuleLoader<PwaInstallModule> =
  createLazyModuleLoader<PwaInstallModule>("pwaInstall", () => import("../pwaInstall"));

export const swUpdateLoader: LazyModuleLoader<SwUpdateModule> =
  createLazyModuleLoader<SwUpdateModule>("swUpdate", () => import("../swUpdate"));

export const modalsLoader: LazyModuleLoader<ModalsModule> = createLazyModuleLoader<ModalsModule>(
  "modals",
  () => import("../modals"),
  DEFERRED_I18N,
);
