/**
 * Tier 2 lazy loaders for deferred UI components, banners, modals, and PWA helpers.
 */

import { createLazyModuleLoader, DEFERRED_I18N, type LazyModuleLoader } from "../lazyLoader";

type AvatarPickerModule = typeof import("../components/avatarPicker");
type FriendlyNicknamesModule = typeof import("@/i18n/friendlyNicknames");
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
type PrivacyNoticeModalModule = typeof import("../modals/privacyNoticeModal");
type RoomModalsModule = typeof import("../modals/roomModals");

const deferredLoader = <T>(name: string, importer: () => Promise<T>): LazyModuleLoader<T> =>
  createLazyModuleLoader<T>(name, importer, DEFERRED_I18N);

export const avatarPickerLoader = deferredLoader<AvatarPickerModule>(
  "avatarPicker",
  () => import("../components/avatarPicker"),
);

export const friendlyNicknamesLoader: LazyModuleLoader<FriendlyNicknamesModule> =
  createLazyModuleLoader<FriendlyNicknamesModule>(
    "friendlyNicknames",
    () => import("@/i18n/friendlyNicknames"),
  );

export const nameInsightsCardLoader = deferredLoader<NameInsightsCardModule>(
  "nameInsightsCard",
  () => import("../components/nameInsights/nameInsightsCard"),
);

export const reactionsLoader = deferredLoader<ReactionsModule>(
  "reactions",
  () => import("../components/reactions"),
);

export const hostStatusBannerLoader = deferredLoader<HostStatusBannerModule>(
  "hostStatusBanner",
  () => import("../components/hostStatusBanner"),
);

export const dailyChallengeBannerLoader = deferredLoader<DailyChallengeBannerModule>(
  "dailyChallengeBanner",
  () => import("../components/dailyChallengeBanner"),
);

export const dailyArchiveResumeStripLoader = deferredLoader<DailyArchiveResumeStripModule>(
  "dailyArchiveResumeStrip",
  () => import("../components/dailyArchiveResumeStrip"),
);

export const importedPresetBannerLoader = deferredLoader<ImportedPresetBannerModule>(
  "importedPresetBanner",
  () => import("../components/importedPresetBanner"),
);

export const soloCareerStripLoader = deferredLoader<SoloCareerStripModule>(
  "soloCareerStrip",
  () => import("../components/soloCareerStrip"),
);

export const pwaInstallLoader: LazyModuleLoader<PwaInstallModule> =
  createLazyModuleLoader<PwaInstallModule>("pwaInstall", () => import("../pwaInstall"));

export const swUpdateLoader: LazyModuleLoader<SwUpdateModule> =
  createLazyModuleLoader<SwUpdateModule>("swUpdate", () => import("../swUpdate"));

export const howToPlayModalLoader = deferredLoader<HowToPlayModalModule>(
  "howToPlayModal",
  () => import("../modals/howToPlayModal"),
);

export const iosInstallGuideModalLoader = deferredLoader<IosInstallGuideModalModule>(
  "iosInstallGuideModal",
  () => import("../modals/iosInstallGuideModal"),
);

export const hostShortcutsModalLoader = deferredLoader<HostShortcutsModalModule>(
  "hostShortcutsModal",
  () => import("../modals/hostShortcutsModal"),
);

export const dailySummaryModalLoader = deferredLoader<DailySummaryModalModule>(
  "dailySummaryModal",
  () => import("../modals/dailySummaryModal"),
);

export const statsBackupModalLoader = deferredLoader<StatsBackupModalModule>(
  "statsBackupModal",
  () => import("../modals/statsBackupModal"),
);

export const dailyHubModalLoader = deferredLoader<DailyHubModalModule>(
  "dailyHubModal",
  () => import("../modals/dailyHubModal"),
);

export const nameExplorerModalLoader = deferredLoader<NameExplorerModalModule>(
  "nameExplorerModal",
  () => import("../modals/nameExplorerModal"),
);

export const privacyNoticeModalLoader = deferredLoader<PrivacyNoticeModalModule>(
  "privacyNoticeModal",
  () => import("../modals/privacyNoticeModal"),
);

export const roomModalsLoader = deferredLoader<RoomModalsModule>(
  "roomModals",
  () => import("../modals/roomModals"),
);
