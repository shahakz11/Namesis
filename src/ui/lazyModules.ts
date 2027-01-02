/**
 * Top-level test/root registry helpers for pre-registering and resetting all
 * deferred module loaders in unit tests.
 *
 * IMPORTANT: Production screens, components, transport bridges, `app.ts`, and
 * `sessionController.ts` must NEVER import this module; they should import only
 * from `src/ui/lazyLoader.ts` and their allowed lower-tier `src/ui/loaders/*`
 * modules so `src/ui/` stays acyclic.
 */

import {
  avatarPickerLoader,
  dailyArchiveResumeStripLoader,
  dailyChallengeBannerLoader,
  dailyHubModalLoader,
  dailySummaryModalLoader,
  friendlyNicknamesLoader,
  hostShortcutsModalLoader,
  hostStatusBannerLoader,
  howToPlayModalLoader,
  importedPresetBannerLoader,
  iosInstallGuideModalLoader,
  nameExplorerModalLoader,
  nameInsightsCardLoader,
  pwaInstallLoader,
  reactionsLoader,
  roomModalsLoader,
  soloCareerStripLoader,
  statsBackupModalLoader,
  swUpdateLoader,
} from "./loaders/componentLoaders";
import {
  audioLoader,
  botsLoader,
  constraintsLoader,
  dailyEngineLoader,
  databaseLoader,
  matchRecorderLoader,
  nameInsightsDataLoader,
  roomEngineLoader,
  scoringLoader,
} from "./loaders/engineLoaders";
import {
  clientTransportLoader,
  countdownScreenLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  inputScreenLoader,
  lobbyScreenLoader,
  peerJsLoader,
  podiumScreenLoader,
  resultsScreenLoader,
} from "./loaders/screenLoaders";
import { sessionControllerLoader } from "./loaders/sessionLoaders";
import { idlePrefetchLoader } from "./shell/deferredIdlePrefetch";
import { modalLaunchersLoader } from "./shell/deferredModalLaunchers";

interface DeferredModulesRegistry {
  lobby?: typeof import("./screens/lobby");
  countdown?: typeof import("./screens/countdown");
  input?: typeof import("./screens/input");
  results?: typeof import("./screens/results");
  podium?: typeof import("./screens/podium");
  howToPlayModal?: typeof import("./modals/howToPlayModal");
  iosInstallGuideModal?: typeof import("./modals/iosInstallGuideModal");
  hostShortcutsModal?: typeof import("./modals/hostShortcutsModal");
  dailySummaryModal?: typeof import("./modals/dailySummaryModal");
  statsBackupModal?: typeof import("./modals/statsBackupModal");
  dailyHubModal?: typeof import("./modals/dailyHubModal");
  nameExplorerModal?: typeof import("./modals/nameExplorerModal");
  roomModals?: typeof import("./modals/roomModals");
  hostTransport?: typeof import("@/network/hostTransport");
  hostTransportBridge?: typeof import("./hostTransportBridge");
  clientTransport?: typeof import("@/network/clientTransport");
  avatarPicker?: typeof import("./components/avatarPicker");
  friendlyNicknames?: typeof import("@/i18n/friendlyNicknames");
  nameInsightsCard?: typeof import("./components/nameInsights/nameInsightsCard");
  nameInsights?: typeof import("@/data/nameInsights");
  scoring?: typeof import("@/engine/scoring");
  database?: typeof import("@/engine/database");
  bots?: typeof import("@/engine/bots");
  constraints?: typeof import("@/engine/constraints");
  roomEngine?: typeof import("@/engine/room");
  dailyEngine?: typeof import("@/engine/daily");
  matchRecorder?: typeof import("@/network/matchRecorder");
  reactions?: typeof import("./components/reactions");
  audio?: typeof import("@/audio");
  hostStatusBanner?: typeof import("./components/hostStatusBanner");
  dailyChallengeBanner?: typeof import("./components/dailyChallengeBanner");
  dailyArchiveResumeStrip?: typeof import("./components/dailyArchiveResumeStrip");
  importedPresetBanner?: typeof import("./components/importedPresetBanner");
  soloCareerStrip?: typeof import("./components/soloCareerStrip");
  pwaInstall?: typeof import("./pwaInstall");
  swUpdate?: typeof import("./swUpdate");
  sessionController?: typeof import("./sessionController");
  modalLaunchers?: typeof import("./shell/modalLaunchers");
  idlePrefetch?: typeof import("./shell/idlePrefetch");
}

export function registerLoadedDeferredModules(registry: DeferredModulesRegistry): void {
  if (registry.lobby) lobbyScreenLoader.register(registry.lobby);
  if (registry.countdown) countdownScreenLoader.register(registry.countdown);
  if (registry.input) inputScreenLoader.register(registry.input);
  if (registry.results) resultsScreenLoader.register(registry.results);
  if (registry.podium) podiumScreenLoader.register(registry.podium);
  if (registry.howToPlayModal) howToPlayModalLoader.register(registry.howToPlayModal);
  if (registry.iosInstallGuideModal) {
    iosInstallGuideModalLoader.register(registry.iosInstallGuideModal);
  }
  if (registry.hostShortcutsModal) hostShortcutsModalLoader.register(registry.hostShortcutsModal);
  if (registry.dailySummaryModal) dailySummaryModalLoader.register(registry.dailySummaryModal);
  if (registry.statsBackupModal) statsBackupModalLoader.register(registry.statsBackupModal);
  if (registry.dailyHubModal) dailyHubModalLoader.register(registry.dailyHubModal);
  if (registry.nameExplorerModal) nameExplorerModalLoader.register(registry.nameExplorerModal);
  if (registry.roomModals) roomModalsLoader.register(registry.roomModals);
  if (registry.hostTransport) hostTransportLoader.register(registry.hostTransport);
  if (registry.hostTransportBridge) {
    hostTransportBridgeLoader.register(registry.hostTransportBridge);
  }
  if (registry.clientTransport) clientTransportLoader.register(registry.clientTransport);
  if (registry.avatarPicker) avatarPickerLoader.register(registry.avatarPicker);
  if (registry.friendlyNicknames) friendlyNicknamesLoader.register(registry.friendlyNicknames);
  if (registry.nameInsightsCard) nameInsightsCardLoader.register(registry.nameInsightsCard);
  if (registry.nameInsights) nameInsightsDataLoader.register(registry.nameInsights);
  if (registry.scoring) scoringLoader.register(registry.scoring);
  if (registry.database) databaseLoader.register(registry.database);
  if (registry.bots) botsLoader.register(registry.bots);
  if (registry.constraints) constraintsLoader.register(registry.constraints);
  if (registry.roomEngine) roomEngineLoader.register(registry.roomEngine);
  if (registry.dailyEngine) dailyEngineLoader.register(registry.dailyEngine);
  if (registry.matchRecorder) matchRecorderLoader.register(registry.matchRecorder);
  if (registry.reactions) reactionsLoader.register(registry.reactions);
  if (registry.audio) audioLoader.register(registry.audio);
  if (registry.hostStatusBanner) hostStatusBannerLoader.register(registry.hostStatusBanner);
  if (registry.dailyChallengeBanner) {
    dailyChallengeBannerLoader.register(registry.dailyChallengeBanner);
  }
  if (registry.dailyArchiveResumeStrip) {
    dailyArchiveResumeStripLoader.register(registry.dailyArchiveResumeStrip);
  }
  if (registry.importedPresetBanner) {
    importedPresetBannerLoader.register(registry.importedPresetBanner);
  }
  if (registry.soloCareerStrip) {
    soloCareerStripLoader.register(registry.soloCareerStrip);
  }
  if (registry.pwaInstall) {
    pwaInstallLoader.register(registry.pwaInstall);
  }
  if (registry.swUpdate) {
    swUpdateLoader.register(registry.swUpdate);
  }
  if (registry.sessionController) {
    sessionControllerLoader.register(registry.sessionController);
  }
  if (registry.modalLaunchers) {
    modalLaunchersLoader.register(registry.modalLaunchers);
  }
  if (registry.idlePrefetch) {
    idlePrefetchLoader.register(registry.idlePrefetch);
  }
}

export function resetLoadedDeferredModules(): void {
  lobbyScreenLoader.reset();
  countdownScreenLoader.reset();
  inputScreenLoader.reset();
  resultsScreenLoader.reset();
  podiumScreenLoader.reset();
  howToPlayModalLoader.reset();
  iosInstallGuideModalLoader.reset();
  hostShortcutsModalLoader.reset();
  dailySummaryModalLoader.reset();
  statsBackupModalLoader.reset();
  dailyHubModalLoader.reset();
  nameExplorerModalLoader.reset();
  roomModalsLoader.reset();
  hostTransportLoader.reset();
  hostTransportBridgeLoader.reset();
  clientTransportLoader.reset();
  peerJsLoader.reset();
  avatarPickerLoader.reset();
  friendlyNicknamesLoader.reset();
  nameInsightsCardLoader.reset();
  nameInsightsDataLoader.reset();
  scoringLoader.reset();
  databaseLoader.reset();
  botsLoader.reset();
  constraintsLoader.reset();
  roomEngineLoader.reset();
  dailyEngineLoader.reset();
  matchRecorderLoader.reset();
  reactionsLoader.reset();
  audioLoader.reset();
  hostStatusBannerLoader.reset();
  dailyChallengeBannerLoader.reset();
  dailyArchiveResumeStripLoader.reset();
  importedPresetBannerLoader.reset();
  soloCareerStripLoader.reset();
  pwaInstallLoader.reset();
  swUpdateLoader.reset();
  sessionControllerLoader.reset();
  modalLaunchersLoader.reset();
  idlePrefetchLoader.reset();
}
