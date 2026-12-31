/**
 * Cached dynamic `import()` loaders for deferred screens, network transports,
 * modals, and heavy UI components.
 *
 * Keeps non-home screens, transports, modals, avatarPicker, and nameInsightsCard
 * out of the initial landing bundle while allowing synchronous fast paths once
 * a chunk has been loaded (or prefetched).
 */

import {
  ensureDeferredEnglishCatalog,
  ensureDeferredHebrewCatalog,
  getLocale,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
} from "@/i18n";
import { recordChunkLoad } from "@/telemetry/bootBridge";

type LobbyScreenModule = typeof import("./screens/lobby");
type CountdownScreenModule = typeof import("./screens/countdown");
type InputScreenModule = typeof import("./screens/input");
type ResultsScreenModule = typeof import("./screens/results");
type PodiumScreenModule = typeof import("./screens/podium");
type ModalsModule = typeof import("./modals");
type HostTransportModule = typeof import("@/network/hostTransport");
type HostTransportBridgeModule = typeof import("./hostTransportBridge");
type ClientTransportModule = typeof import("@/network/clientTransport");
type AvatarPickerModule = typeof import("./components/avatarPicker");
type NameInsightsCardModule = typeof import("./components/nameInsightsCard");
type NameInsightsDataModule = typeof import("@/data/nameInsights");
type ScoringModule = typeof import("@/engine/scoring");
type DatabaseModule = typeof import("@/engine/database");
type BotsModule = typeof import("@/engine/bots");
type ConstraintsModule = typeof import("@/engine/constraints");
type RoomEngineModule = typeof import("@/engine/room");
type DailyEngineModule = typeof import("@/engine/daily");
type ReactionsModule = typeof import("./components/reactions");
type AudioModule = typeof import("@/audio");
type HostStatusBannerModule = typeof import("./components/hostStatusBanner");
type DailyChallengeBannerModule = typeof import("./components/dailyChallengeBanner");
type ImportedPresetBannerModule = typeof import("./components/importedPresetBanner");
type SoloCareerStripModule = typeof import("./components/soloCareerStrip");
type PwaInstallModule = typeof import("./pwaInstall");
type SwUpdateModule = typeof import("./swUpdate");
type SessionControllerModule = typeof import("./sessionController");

export interface DeferredModulesRegistry {
  lobby?: LobbyScreenModule;
  countdown?: CountdownScreenModule;
  input?: InputScreenModule;
  results?: ResultsScreenModule;
  podium?: PodiumScreenModule;
  modals?: ModalsModule;
  hostTransport?: HostTransportModule;
  hostTransportBridge?: HostTransportBridgeModule;
  clientTransport?: ClientTransportModule;
  avatarPicker?: AvatarPickerModule;
  nameInsightsCard?: NameInsightsCardModule;
  nameInsights?: NameInsightsDataModule;
  scoring?: ScoringModule;
  database?: DatabaseModule;
  bots?: BotsModule;
  constraints?: ConstraintsModule;
  roomEngine?: RoomEngineModule;
  dailyEngine?: DailyEngineModule;
  reactions?: ReactionsModule;
  audio?: AudioModule;
  hostStatusBanner?: HostStatusBannerModule;
  dailyChallengeBanner?: DailyChallengeBannerModule;
  importedPresetBanner?: ImportedPresetBannerModule;
  soloCareerStrip?: SoloCareerStripModule;
  pwaInstall?: PwaInstallModule;
  swUpdate?: SwUpdateModule;
  sessionController?: SessionControllerModule;
}

export interface LazyModuleLoader<T> {
  readonly requiresDeferredEn?: boolean;
  readonly requiresDeferredHe?: boolean;
  get: () => T | null;
  load: () => Promise<T>;
  prefetch: () => void;
  register: (mod: T) => void;
  reset: () => void;
}

export interface LazyModuleLoaderOptions {
  requiresDeferredEn?: boolean;
  requiresDeferredHe?: boolean;
}

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function createLazyModuleLoader<T>(
  chunkName: string,
  importer: () => Promise<T>,
  options: LazyModuleLoaderOptions = {},
): LazyModuleLoader<T> {
  const requiresDeferredEn = Boolean(options.requiresDeferredEn);
  const requiresDeferredHe = Boolean(options.requiresDeferredHe);
  let cached: T | null = null;
  let pending: Promise<T> | null = null;

  const needsDeferredEn = (): boolean =>
    requiresDeferredEn && getLocale() === "en" && !isDeferredEnglishCatalogLoaded();

  const needsDeferredHe = (): boolean =>
    requiresDeferredHe && getLocale() === "he" && !isDeferredHebrewCatalogLoaded();

  const loadDeferredCatalogIfNeeded = (): Promise<void> => {
    if (needsDeferredEn()) {
      return ensureDeferredEnglishCatalog().catch(() => {
        // benign-catch: allow UI module to mount with Hebrew fallback if deferredEn fails;
        // ensureDeferredEnglishCatalog records chunk telemetry and clears its pending promise
        // so later transitions or retries can refresh mounted fallback UI to English.
      });
    }
    if (needsDeferredHe()) {
      return ensureDeferredHebrewCatalog().catch(() => {
        // benign-catch: allow UI module to mount if deferredHe fails;
        // ensureDeferredHebrewCatalog clears its pending promise so later transitions can retry.
      });
    }
    return Promise.resolve();
  };

  const load = (): Promise<T> => {
    if (cached) {
      if (needsDeferredEn() || needsDeferredHe()) {
        const mod = cached;
        return loadDeferredCatalogIfNeeded().then(() => mod);
      }
      return Promise.resolve(cached);
    }
    if (!pending) {
      const startMs = nowPerfMs();
      pending = Promise.all([importer(), loadDeferredCatalogIfNeeded()])
        .then(([mod]) => {
          if (!mod) {
            throw new Error("Deferred module failed to load");
          }
          cached = mod;
          recordChunkLoad(chunkName, Math.max(0, nowPerfMs() - startMs), "ok");
          return mod;
        })
        .catch((err) => {
          pending = null;
          recordChunkLoad(chunkName, Math.max(0, nowPerfMs() - startMs), "error");
          throw err;
        });
      return pending;
    }
    if (needsDeferredEn() || needsDeferredHe()) {
      return Promise.all([pending, loadDeferredCatalogIfNeeded()]).then(([mod]) => mod);
    }
    return pending;
  };

  return {
    requiresDeferredEn,
    requiresDeferredHe,
    get: () => {
      if (needsDeferredEn() || needsDeferredHe()) {
        return null;
      }
      return cached;
    },
    load,
    prefetch: () => {
      if (needsDeferredEn() || needsDeferredHe()) {
        void loadDeferredCatalogIfNeeded();
      }
      if (cached || pending) return;
      void load().catch(() => {
        // benign-catch: best-effort prefetch; errors will be surfaced if the user actually navigates
      });
    },
    register: (mod: T) => {
      cached = mod;
      pending = null;
    },
    reset: () => {
      cached = null;
      pending = null;
    },
  };
}

const DEFERRED_I18N: LazyModuleLoaderOptions = {
  requiresDeferredEn: true,
  requiresDeferredHe: true,
};

export const lobbyScreenLoader = createLazyModuleLoader<LobbyScreenModule>(
  "lobby",
  () => import("./screens/lobby"),
  DEFERRED_I18N,
);
export const countdownScreenLoader = createLazyModuleLoader<CountdownScreenModule>(
  "countdown",
  () => import("./screens/countdown"),
  DEFERRED_I18N,
);
export const inputScreenLoader = createLazyModuleLoader<InputScreenModule>(
  "input",
  () => import("./screens/input"),
  DEFERRED_I18N,
);
export const resultsScreenLoader = createLazyModuleLoader<ResultsScreenModule>(
  "results",
  () => import("./screens/results"),
  DEFERRED_I18N,
);
export const podiumScreenLoader = createLazyModuleLoader<PodiumScreenModule>(
  "podium",
  () => import("./screens/podium"),
  DEFERRED_I18N,
);
export const modalsLoader = createLazyModuleLoader<ModalsModule>(
  "modals",
  () => import("./modals"),
  DEFERRED_I18N,
);
export const hostTransportLoader = createLazyModuleLoader<HostTransportModule>(
  "hostTransport",
  () => import("@/network/hostTransport"),
  DEFERRED_I18N,
);
export const hostTransportBridgeLoader = createLazyModuleLoader<HostTransportBridgeModule>(
  "hostTransportBridge",
  () => import("./hostTransportBridge"),
);
export const clientTransportLoader = createLazyModuleLoader<ClientTransportModule>(
  "clientTransport",
  () => import("@/network/clientTransport"),
  DEFERRED_I18N,
);
export const avatarPickerLoader = createLazyModuleLoader<AvatarPickerModule>(
  "avatarPicker",
  () => import("./components/avatarPicker"),
  DEFERRED_I18N,
);
export const nameInsightsCardLoader = createLazyModuleLoader<NameInsightsCardModule>(
  "nameInsightsCard",
  () => import("./components/nameInsightsCard"),
  DEFERRED_I18N,
);
export const nameInsightsDataLoader = createLazyModuleLoader<NameInsightsDataModule>(
  "nameInsights",
  () => import("@/data/nameInsights"),
);
export const scoringLoader = createLazyModuleLoader<ScoringModule>(
  "scoring",
  () => import("@/engine/scoring"),
);
export const databaseLoader = createLazyModuleLoader<DatabaseModule>(
  "database",
  () => import("@/engine/database"),
);
export const botsLoader = createLazyModuleLoader<BotsModule>("bots", () => import("@/engine/bots"));
export const constraintsLoader = createLazyModuleLoader<ConstraintsModule>(
  "constraints",
  () => import("@/engine/constraints"),
);
export const roomEngineLoader = createLazyModuleLoader<RoomEngineModule>(
  "roomEngine",
  () => import("@/engine/room"),
);
export const dailyEngineLoader = createLazyModuleLoader<DailyEngineModule>(
  "dailyEngine",
  () => import("@/engine/daily"),
);
export const reactionsLoader = createLazyModuleLoader<ReactionsModule>(
  "reactions",
  () => import("./components/reactions"),
  DEFERRED_I18N,
);
export const audioLoader = createLazyModuleLoader<AudioModule>("audio", () => import("@/audio"));
export const hostStatusBannerLoader = createLazyModuleLoader<HostStatusBannerModule>(
  "hostStatusBanner",
  () => import("./components/hostStatusBanner"),
  DEFERRED_I18N,
);
export const dailyChallengeBannerLoader = createLazyModuleLoader<DailyChallengeBannerModule>(
  "dailyChallengeBanner",
  () => import("./components/dailyChallengeBanner"),
  DEFERRED_I18N,
);
export const importedPresetBannerLoader = createLazyModuleLoader<ImportedPresetBannerModule>(
  "importedPresetBanner",
  () => import("./components/importedPresetBanner"),
  DEFERRED_I18N,
);
export const soloCareerStripLoader = createLazyModuleLoader<SoloCareerStripModule>(
  "soloCareerStrip",
  () => import("./components/soloCareerStrip"),
  DEFERRED_I18N,
);
export const pwaInstallLoader = createLazyModuleLoader<PwaInstallModule>(
  "pwaInstall",
  () => import("./pwaInstall"),
);
export const swUpdateLoader = createLazyModuleLoader<SwUpdateModule>(
  "swUpdate",
  () => import("./swUpdate"),
);
export const sessionControllerLoader = createLazyModuleLoader<SessionControllerModule>(
  "sessionController",
  () => import("./sessionController"),
  DEFERRED_I18N,
);

export function runDeferredModule<T>(
  loader: LazyModuleLoader<T>,
  onLoaded: (mod: T, isAsync: boolean) => void,
  onError: (err?: unknown) => void,
): void {
  const needsDeferredEn =
    Boolean(loader.requiresDeferredEn) && getLocale() === "en" && !isDeferredEnglishCatalogLoaded();
  const needsDeferredHe =
    Boolean(loader.requiresDeferredHe) && getLocale() === "he" && !isDeferredHebrewCatalogLoaded();
  const loaded = loader.get();
  if (loaded && !needsDeferredEn && !needsDeferredHe) {
    onLoaded(loaded, false);
    return;
  }
  void loader
    .load()
    .then((mod) => onLoaded(mod, true))
    .catch(onError);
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
