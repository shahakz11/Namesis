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
  dailyChallengeBannerLoader,
  hostStatusBannerLoader,
  importedPresetBannerLoader,
  modalsLoader,
  nameInsightsCardLoader,
  pwaInstallLoader,
  reactionsLoader,
  soloCareerStripLoader,
  swUpdateLoader,
} from "./loaders/componentLoaders";
import {
  audioLoader,
  botsLoader,
  constraintsLoader,
  dailyEngineLoader,
  databaseLoader,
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
  podiumScreenLoader,
  resultsScreenLoader,
} from "./loaders/screenLoaders";
import { sessionControllerLoader } from "./loaders/sessionLoaders";

interface DeferredModulesRegistry {
  lobby?: typeof import("./screens/lobby");
  countdown?: typeof import("./screens/countdown");
  input?: typeof import("./screens/input");
  results?: typeof import("./screens/results");
  podium?: typeof import("./screens/podium");
  modals?: typeof import("./modals");
  hostTransport?: typeof import("@/network/hostTransport");
  hostTransportBridge?: typeof import("./hostTransportBridge");
  clientTransport?: typeof import("@/network/clientTransport");
  avatarPicker?: typeof import("./components/avatarPicker");
  nameInsightsCard?: typeof import("./components/nameInsights/nameInsightsCard");
  nameInsights?: typeof import("@/data/nameInsights");
  scoring?: typeof import("@/engine/scoring");
  database?: typeof import("@/engine/database");
  bots?: typeof import("@/engine/bots");
  constraints?: typeof import("@/engine/constraints");
  roomEngine?: typeof import("@/engine/room");
  dailyEngine?: typeof import("@/engine/daily");
  reactions?: typeof import("./components/reactions");
  audio?: typeof import("@/audio");
  hostStatusBanner?: typeof import("./components/hostStatusBanner");
  dailyChallengeBanner?: typeof import("./components/dailyChallengeBanner");
  importedPresetBanner?: typeof import("./components/importedPresetBanner");
  soloCareerStrip?: typeof import("./components/soloCareerStrip");
  pwaInstall?: typeof import("./pwaInstall");
  swUpdate?: typeof import("./swUpdate");
  sessionController?: typeof import("./sessionController");
}

export function registerLoadedDeferredModules(registry: DeferredModulesRegistry): void {
  if (registry.lobby) lobbyScreenLoader.register(registry.lobby);
  if (registry.countdown) countdownScreenLoader.register(registry.countdown);
  if (registry.input) inputScreenLoader.register(registry.input);
  if (registry.results) resultsScreenLoader.register(registry.results);
  if (registry.podium) podiumScreenLoader.register(registry.podium);
  if (registry.modals) modalsLoader.register(registry.modals);
  if (registry.hostTransport) hostTransportLoader.register(registry.hostTransport);
  if (registry.hostTransportBridge) {
    hostTransportBridgeLoader.register(registry.hostTransportBridge);
  }
  if (registry.clientTransport) clientTransportLoader.register(registry.clientTransport);
  if (registry.avatarPicker) avatarPickerLoader.register(registry.avatarPicker);
  if (registry.nameInsightsCard) nameInsightsCardLoader.register(registry.nameInsightsCard);
  if (registry.nameInsights) nameInsightsDataLoader.register(registry.nameInsights);
  if (registry.scoring) scoringLoader.register(registry.scoring);
  if (registry.database) databaseLoader.register(registry.database);
  if (registry.bots) botsLoader.register(registry.bots);
  if (registry.constraints) constraintsLoader.register(registry.constraints);
  if (registry.roomEngine) roomEngineLoader.register(registry.roomEngine);
  if (registry.dailyEngine) dailyEngineLoader.register(registry.dailyEngine);
  if (registry.reactions) reactionsLoader.register(registry.reactions);
  if (registry.audio) audioLoader.register(registry.audio);
  if (registry.hostStatusBanner) hostStatusBannerLoader.register(registry.hostStatusBanner);
  if (registry.dailyChallengeBanner) {
    dailyChallengeBannerLoader.register(registry.dailyChallengeBanner);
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
}

export function resetLoadedDeferredModules(): void {
  lobbyScreenLoader.reset();
  countdownScreenLoader.reset();
  inputScreenLoader.reset();
  resultsScreenLoader.reset();
  podiumScreenLoader.reset();
  modalsLoader.reset();
  hostTransportLoader.reset();
  hostTransportBridgeLoader.reset();
  clientTransportLoader.reset();
  avatarPickerLoader.reset();
  nameInsightsCardLoader.reset();
  nameInsightsDataLoader.reset();
  scoringLoader.reset();
  databaseLoader.reset();
  botsLoader.reset();
  constraintsLoader.reset();
  roomEngineLoader.reset();
  dailyEngineLoader.reset();
  reactionsLoader.reset();
  audioLoader.reset();
  hostStatusBannerLoader.reset();
  dailyChallengeBannerLoader.reset();
  importedPresetBannerLoader.reset();
  soloCareerStripLoader.reset();
  pwaInstallLoader.reset();
  swUpdateLoader.reset();
  sessionControllerLoader.reset();
}
