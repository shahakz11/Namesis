/**
 * Tier 2 lazy loaders for deferred UI components, banners, modals, and PWA helpers.
 */

import { createLazyModuleLoader, DEFERRED_I18N, type LazyModuleLoader } from "../lazyLoader";

type AvatarPickerModule = typeof import("../components/avatarPicker");
type NameInsightsCardModule = typeof import("../components/nameInsights/nameInsightsCard");
type ReactionsModule = typeof import("../components/reactions");
type HostStatusBannerModule = typeof import("../components/hostStatusBanner");
type DailyChallengeBannerModule = typeof import("../components/dailyChallengeBanner");
type DailyArchiveResumeStripModule = typeof import("../components/dailyArchiveResumeStrip");
type ImportedPresetBannerModule = typeof import("../components/importedPresetBanner");
type SoloCareerStripModule = typeof import("../components/soloCareerStrip");
type PwaInstallModule = typeof import("../pwaInstall");
type SwUpdateModule = typeof import("../swUpdate");
type HowToPlayModalModule = typeof import("../modals/howToPlayModal");
type IosInstallGuideModalModule = typeof import("../modals/iosInstallGuideModal");
type HostShortcutsModalModule = typeof import("../modals/hostShortcutsModal");
type DailySummaryModalModule = typeof import("../modals/dailySummaryModal");
type StatsBackupModalModule = typeof import("../modals/statsBackupModal");
type DailyHubModalModule = typeof import("../modals/dailyHubModal");
type NameExplorerModalModule = typeof import("../modals/nameExplorerModal");
type RoomModalsModule = typeof import("../modals/roomModals");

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

export const dailyArchiveResumeStripLoader: LazyModuleLoader<DailyArchiveResumeStripModule> =
  createLazyModuleLoader<DailyArchiveResumeStripModule>(
    "dailyArchiveResumeStrip",
    () => import("../components/dailyArchiveResumeStrip"),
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

export const howToPlayModalLoader: LazyModuleLoader<HowToPlayModalModule> =
  createLazyModuleLoader<HowToPlayModalModule>(
    "howToPlayModal",
    () => import("../modals/howToPlayModal"),
    DEFERRED_I18N,
  );

export const iosInstallGuideModalLoader: LazyModuleLoader<IosInstallGuideModalModule> =
  createLazyModuleLoader<IosInstallGuideModalModule>(
    "iosInstallGuideModal",
    () => import("../modals/iosInstallGuideModal"),
    DEFERRED_I18N,
  );

export const hostShortcutsModalLoader: LazyModuleLoader<HostShortcutsModalModule> =
  createLazyModuleLoader<HostShortcutsModalModule>(
    "hostShortcutsModal",
    () => import("../modals/hostShortcutsModal"),
    DEFERRED_I18N,
  );

export const dailySummaryModalLoader: LazyModuleLoader<DailySummaryModalModule> =
  createLazyModuleLoader<DailySummaryModalModule>(
    "dailySummaryModal",
    () => import("../modals/dailySummaryModal"),
    DEFERRED_I18N,
  );

export const statsBackupModalLoader: LazyModuleLoader<StatsBackupModalModule> =
  createLazyModuleLoader<StatsBackupModalModule>(
    "statsBackupModal",
    () => import("../modals/statsBackupModal"),
    DEFERRED_I18N,
  );

export const dailyHubModalLoader: LazyModuleLoader<DailyHubModalModule> =
  createLazyModuleLoader<DailyHubModalModule>(
    "dailyHubModal",
    () => import("../modals/dailyHubModal"),
    DEFERRED_I18N,
  );

export const nameExplorerModalLoader: LazyModuleLoader<NameExplorerModalModule> =
  createLazyModuleLoader<NameExplorerModalModule>(
    "nameExplorerModal",
    () => import("../modals/nameExplorerModal"),
    DEFERRED_I18N,
  );

export const roomModalsLoader: LazyModuleLoader<RoomModalsModule> =
  createLazyModuleLoader<RoomModalsModule>(
    "roomModals",
    () => import("../modals/roomModals"),
    DEFERRED_I18N,
  );
