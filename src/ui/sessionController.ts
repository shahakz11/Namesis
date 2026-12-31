/**
 * Lazily loaded In-Room Session Controller.
 *
 * Extracted from `src/ui/app.ts` so the Home landing shell stays lightweight
 * while keeping all multiplayer, Solo, Daily Challenge, host/guest transport,
 * round timer, bot, moderation, and room screen orchestration in a single
 * Workbox-precached async chunk.
 */

import { Eye, Lock, LockOpen, QrCode, TriangleAlert } from "lucide";
import type { SoundController } from "@/audio";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getCountryMeta } from "@/data/countryMeta";
import { loadCountryNamesDataset } from "@/data/namesLoader";
import { getLoadedNamesDb, getLoadedNamesTable } from "@/data/namesMeta";
import { findNextUnplayedDailyDateKey } from "@/engine/dailyArchive";
import {
  DAILY_ROUNDS_COUNT,
  getDailyDateKey,
  getDailyPuzzleNumber,
  isValidDailyDateKey,
  validateDailyDateKey,
} from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import type { NameDatabase } from "@/engine/database";
import {
  getLocale,
  hasTranslationKey,
  isDeferredEnglishCatalogLoaded,
  type TranslationKey,
  t,
  tLocale,
} from "@/i18n";
import {
  isCuratedFriendlyNickname,
  MAX_NICKNAME_REROLLS,
  pickUniqueFriendlyNickname,
} from "@/i18n/friendlyNicknames";
import type { ClientReconnectState, ClientTransport } from "@/network/clientTransport";
import type { HostTransport } from "@/network/hostTransport";
import { type HostPromotionPayload, prefetchPeerConstructor } from "@/network/protocol";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import {
  clearDailyCheckpoint,
  clearHostSession,
  clearPlayerSession,
  clearSoloCheckpoint,
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
  loadDailyCheckpoint,
  loadHostSettings,
  loadPlayerAvatar,
  loadPlayerProfile,
  loadPlayerSession,
  loadSoloCareerStats,
  type SavedHostSession,
  type SavedSoloDailyCheckpoint,
  type SoloMatchRecordResult,
  type SoloRarestNameRecord,
  saveDailyCheckpoint,
  saveHomeCountry,
  saveHostSettings,
  savePlayerAvatar,
  savePlayerProfile,
  savePlayerSession,
  saveSoloCheckpoint,
} from "@/network/storage";
import { INVALID_REJOIN_REASON, STREAMER_MODE_STORAGE_KEY } from "@/network/storageKeys";
import { type DailyChallengeDeepLink, sanitizeBaseUrl } from "@/network/url";
import { classifyErrorKind, reportDiagnostic, setRumScreenPhase } from "@/telemetry/bootBridge";
import {
  type AppRole,
  type AppScreen,
  type AudioCue,
  type ConstraintId,
  DEFAULT_COUNTRY_CODE,
  type GameCountry,
  type GameSettings,
  getFallbackAvatar,
  getOwnRecordValue,
  type HostToClientMessage,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidRoomCode,
  type JoinRejectReasonCode,
  type KickReasonCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  type PeerStatus,
  type Player,
  type PlayerAvatar,
  type ReactionBurst,
  type ReactionEmoji,
  type RoomState,
  type RoundPhase,
  type RoundResult,
  resolveGameCountry,
  resolveResultsAutoAdvanceSec,
  resolveRoundMultiplier,
  type ScoringErrorKind,
  sanitizeRoomCode,
  type UiLocale,
} from "@/types";
import { announcePolite } from "./announcer";
import type { HostBannerAlertStatus, HostStatusBannerView } from "./components/hostStatusBanner";
import type { ReactionOverlayHandle } from "./components/reactions";
import {
  createScreenRecoveryCard,
  type ScreenRecoveryCardView,
} from "./components/screenRecoveryCard";
import { stopActiveConfetti } from "./confettiStop";
import type { ConnectivityController } from "./connectivity";
import { el, icon, syncSingleKeyShortcutsInTree, syncToggleButton } from "./dom";
import { type ModalHandle, openExitConfirmModal } from "./exitConfirmDialog";
import { runDeferredModule } from "./lazyLoader";
import {
  hostStatusBannerLoader,
  modalsLoader,
  nameInsightsCardLoader,
  reactionsLoader,
} from "./loaders/componentLoaders";
import {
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
import type {
  BlockedPlayersModalHandle,
  HostReconnectOverlayHandle,
  HostReconnectOverlayState,
  RoomInviteModalHandle,
} from "./modals";
import type { PwaInstallController } from "./pwaInstall";
import type { CountdownView } from "./screens/countdown";
import type { InputView } from "./screens/input";
import type { BlockedPlayerInfo, LobbyView } from "./screens/lobby";
import type { PodiumDailyChallengeInfo, PodiumView } from "./screens/podium";
import type { ResultsAutoAdvancePauseReason, ResultsView } from "./screens/results";
import type { HomeJoinErrorField } from "./sessionTypes";
import { clearShadowGuess } from "./shadowGuessStore";
import type { SwUpdateCoordinator } from "./swUpdate";
import type { ToastController } from "./toastController";

export type HomeJoinRejectDescriptor = Pick<
  Extract<HostToClientMessage, { type: "JOIN_ACK" }>,
  "reasonCode" | "reason" | "canSpectate"
>;

export type HomeErrorDescriptor =
  | { kind: "i18n"; key: TranslationKey }
  | { kind: "joinReject"; ack: HomeJoinRejectDescriptor }
  | { kind: "wireError"; code: string; message: string };

export interface CreateHostSessionOptions {
  soloMode: boolean;
  initialNickname?: string;
  dailyChallenge?: {
    dateKey: string;
    puzzleNumber: number;
    country?: GameCountry;
    challenger?: DailyChallengeDeepLink | null;
  };
  preserveFromSolo?: {
    settings: GameSettings;
    nickname: string;
  };
  initialCustomPreset?: RulePresetDeepLink | null;
}

export interface RoomSnapshot {
  phase: RoundPhase | null;
  round: number;
  roundsCount: number;
  isSoloSession: boolean;
  isDailyChallenge: boolean;
  country: GameCountry | null;
  role: AppRole | null;
}

export interface AppShellContext {
  root: HTMLElement;
  auroraLayer: HTMLElement;
  screenMount: HTMLElement;
  toastRegion: HTMLElement;
  modalRoot: HTMLElement;
  headerRoomPill: HTMLButtonElement;
  headerRoomCodeLabel: HTMLSpanElement;
  headerLockBtn: HTMLButtonElement;
  headerSpectatorPill: HTMLElement;
  headerSpectatorCountLabel: HTMLSpanElement;
  headerBlockedPlayersBtn: HTMLButtonElement;
  headerBlockedPlayersLabel: HTMLSpanElement;
  hostShortcutsBtn: HTMLButtonElement;
  toastController: ToastController;
  connectivity: ConnectivityController;
  sound: SoundController;
  pwaInstall: PwaInstallController;
  swUpdate: SwUpdateCoordinator;
  reloadPage: () => void;
  publicBaseUrl: string;
  isDisposed: () => boolean;
  getActiveUiLocale: () => UiLocale;
  isFullscreenSupported: () => boolean;
  isSingleKeyShortcutsEnabled: () => boolean;
  syncShortcutsChrome: () => void;
  getSelectedHomeCountry: () => GameCountry;
  setSelectedHomeCountry: (country: GameCountry) => void;
  getPreferredAvatar: () => PlayerAvatar;
  setPreferredAvatar: (avatar: PlayerAvatar) => void;
  getPreferredNickname: () => string;
  setPreferredNickname: (nickname: string) => void;
  clearPendingDailyChallenge: () => void;
  getPendingRulePreset: () => RulePresetDeepLink | null;
  clearPendingRulePreset: () => void;
  prefetchDeferredEnglishIfNeeded: () => void;
  updateUrlCountryParam: (country: GameCountry | null) => void;
  closeActiveModal: () => void;
  clearDeepLinkState: () => void;
  clearHomeDeepLink: (options?: { preserveRoomCode?: boolean }) => void;
  clearHomeResumeSession: () => void;
  setHomeOffline: (offline: boolean) => void;
  getIsJoining: () => boolean;
  getHomeError: () => HomeErrorDescriptor | null;
  setHomeJoinState: (next: {
    isJoining?: boolean;
    error?: HomeErrorDescriptor | null;
    errorField?: HomeJoinErrorField;
    canSpectate?: boolean;
    spectatorCount?: number;
  }) => void;
  updateHomeJoinStatus: (
    joining: boolean,
    errorMessage: string,
    errorField: HomeJoinErrorField,
    opts?: { canSpectate?: boolean; spectatorCount?: number },
  ) => void;
  isLocaleRerender: () => boolean;
  hasMountedHomeView: () => boolean;
  unmountHomeView: () => void;
  showHomeScreen: () => void;
  focusMountedScreen: (shouldFocus: boolean) => void;
  resetWindowScroll: () => void;
  syncHeaderChrome: () => void;
  syncHeaderStatusStrip: () => void;
  syncDocumentTitle: () => void;
  syncUpdateToastVisibility: (forceRefreshCopy?: boolean) => void;
  openDeferredModal: (options: {
    guard?: () => boolean;
    open: (mod: typeof import("./modals")) => ModalHandle | null;
    reopenForLocale?: () => void;
    getErrorMessage: () => string;
  }) => void;
  getActiveModal: () => ModalHandle | null;
  setActiveModal: (modal: ModalHandle | null, reopenForLocale?: (() => void) | null) => void;
  clearActiveModalState: () => void;
  bumpModalGeneration: () => void;
  openTodayDailySummaryModal: (
    country?: GameCountry,
    dateKeyOrOptions?: string | { dateKey?: string; challenger?: DailyChallengeDeepLink | null },
  ) => void;
  openDailyHubModalForCountry: (country?: GameCountry, initialTab?: "stats" | "archive") => void;
  openStatsBackupModal?: (options?: { returnToDailyHubCountry?: GameCountry }) => void;
  handleInstallAction: () => void;
  updateUrlRoomParam: (roomCode: string | null) => void;
  clearUrlDailyParams: () => void;
}

export interface SessionController {
  createHostSession: (options: CreateHostSessionOptions) => void;
  resumeHostSession: (saved: SavedHostSession) => void;
  resumeSoloDailyCheckpoint: (saved: SavedSoloDailyCheckpoint) => void;
  joinExistingRoom: (
    rawCode: string,
    rawNickname: string,
    chosenAvatar?: PlayerAvatar,
    options?: { allowFreshFallback?: boolean; asSpectator?: boolean },
  ) => void;
  startDailyChallengeSession: (country?: GameCountry, targetDateKey?: string) => void;
  acceptDailyChallenge: (challenge: DailyChallengeDeepLink) => void;
  requestRoomExit: () => void;
  openInviteModalForCurrentRoom: () => void;
  openBlockedPlayersModalForCurrentRoom: () => void;
  toggleRoomLock: () => void;
  clearHostSessionAndCancel: () => void;
  isInRoom: () => boolean;
  getRoomSnapshot: () => RoomSnapshot;
  getDefaultDbCount: () => number | null;
  hasReconnectOverlay: () => boolean;
  hasRecoveryView: () => boolean;
  hasActiveUnpersistedSession: () => boolean;
  hasActiveRoomSession: () => boolean;
  resolveHomeErrorMessage: (error: HomeErrorDescriptor) => string;
  syncRoomHeaderChrome: () => void;
  syncRoomView: () => void;
  handleGlobalKeyDown: (
    ev: KeyboardEvent,
    target: HTMLElement | null,
    isEditableTarget: boolean,
  ) => void;
  handleBeforeUnload: (ev: BeforeUnloadEvent) => void;
  handlePageHide: () => void;
  handlePopState: () => void;
  handleConnectivityChange: (online: boolean) => void;
  handlePwaInstallChange: (installState: ReturnType<PwaInstallController["getState"]>) => void;
  handleLocaleChange: (helpers: {
    readDraft: (selector: string) => string;
    restoreDraft: (selector: string, value: string) => void;
    runLocaleRerender: (fn: () => void) => void;
  }) => void;
  dispose: () => void;
}

interface MountedRoomView {
  key: string;
  screen: "room";
  phase: RoundPhase | null;
  round: number;
  lobby?: LobbyView;
  countdown?: CountdownView;
  input?: InputView;
  results?: ResultsView;
  podium?: PodiumView;
  recovery?: ScreenRecoveryCardView;
}

const JOIN_TIMEOUT_MS = 18_000;
const SEAT_CLAIM_TIMEOUT_MS = 10_000;
const ROUND_EXTENSION_MS = 15_000;
const MAX_ROUND_EXTENSIONS = 3;
const HOST_STORAGE_DEBOUNCE_MS = 250;
const KICK_BLOCKLIST_TTL_MS = 5 * 60 * 1000;

function normalizeBlockedNickname(nickname: string): string {
  return String(nickname || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

interface ScheduledBotSubmission {
  botId: string;
  guess: string;
  targetRound: number;
  expectedToken: number;
  roomCode: string;
  remainingDelayMs: number;
  scheduledAtPerfMs: number;
  handle: number | null;
}

function generatePlayerId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `p_${crypto.randomUUID().slice(0, 12)}`;
    }
  } catch {
    // benign-catch: crypto.randomUUID unavailable in insecure contexts; fall back below
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function createSessionController(shell: AppShellContext): SessionController {
  const {
    root,
    auroraLayer,
    screenMount,
    toastRegion,
    modalRoot,
    headerRoomPill,
    headerRoomCodeLabel,
    headerLockBtn,
    headerSpectatorPill,
    headerSpectatorCountLabel,
    headerBlockedPlayersBtn,
    headerBlockedPlayersLabel,
    toastController,
    connectivity,
    sound,
    pwaInstall,
    swUpdate,
    reloadPage,
    publicBaseUrl,
    getActiveUiLocale,
    openDeferredModal,
    clearActiveModalState,
    openTodayDailySummaryModal,
    openDailyHubModalForCountry,
    openStatsBackupModal,
    handleInstallAction,
    updateUrlRoomParam,
    clearUrlDailyParams,
    focusMountedScreen,
    resetWindowScroll,
    syncHeaderChrome,
    syncHeaderStatusStrip,
    syncDocumentTitle,
    syncUpdateToastVisibility,
  } = shell;
  const showToast = toastController.showToast;
  const syncToastBottomOffset = toastController.syncBottomOffset;
  const isDisposed = (): boolean => shell.isDisposed();

  // Hydrate room-only icons on persistent header placeholders (idempotent)
  if (!headerRoomPill.querySelector("svg")) {
    headerRoomPill.prepend(icon(QrCode, "w-4 h-4 shrink-0"));
  }
  if (!headerSpectatorPill.querySelector("svg")) {
    headerSpectatorPill.prepend(icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"));
  }
  if (!headerBlockedPlayersBtn.querySelector("svg")) {
    headerBlockedPlayersBtn.prepend(icon(TriangleAlert, "w-3.5 h-3.5 text-amber-300 shrink-0"));
  }

  const dbByCountry = new Map<GameCountry, NameDatabase>();
  const dbLoadPromises = new Map<GameCountry, Promise<NameDatabase>>();
  const getSyncDb = (country: GameCountry = DEFAULT_COUNTRY_CODE): NameDatabase | null => {
    const existing = dbByCountry.get(country);
    if (existing) {
      return existing;
    }
    const dbMod = databaseLoader.get();
    const cachedLoadedDb = dbMod?.getLoadedNameDatabase(country) ?? null;
    if (cachedLoadedDb) {
      dbByCountry.set(country, cachedLoadedDb);
      return cachedLoadedDb;
    }
    const loadedRaw = getLoadedNamesDb(country) ?? getLoadedNamesTable(country);
    if (loadedRaw && dbMod) {
      const created = dbMod.createNameDatabase(loadedRaw, { preNormalized: true, country });
      dbByCountry.set(country, created);
      return created;
    }
    return null;
  };
  const ensureHostDb = (country: GameCountry = DEFAULT_COUNTRY_CODE): Promise<NameDatabase> => {
    const syncDb = getSyncDb(country);
    if (syncDb) {
      return Promise.resolve(syncDb);
    }
    const existingPromise = dbLoadPromises.get(country);
    if (existingPromise) {
      return existingPromise;
    }
    const cachedDbMod = databaseLoader.get();
    const loaderPromise = cachedDbMod
      ? country === "IL"
        ? cachedDbMod.loadDefaultNameDatabase()
        : cachedDbMod.loadNameDatabaseForCountry(country)
      : Promise.all([databaseLoader.load(), loadCountryNamesDataset(country)]).then(([dbMod]) =>
          country === "IL"
            ? dbMod.loadDefaultNameDatabase()
            : dbMod.loadNameDatabaseForCountry(country),
        );
    const pending = loaderPromise
      .then((loaded) => {
        dbByCountry.set(country, loaded);
        return loaded;
      })
      .catch((err) => {
        if (dbLoadPromises.get(country) === pending) {
          dbLoadPromises.delete(country);
        }
        throw err;
      });
    dbLoadPromises.set(country, pending);
    return pending;
  };
  const getNamesDbLoadErrToast = (): string =>
    t(connectivity.isOffline() ? "app.namesDbOfflineErr" : "app.namesDbLoadErr");

  const getActiveCountry = (activeDb?: NameDatabase | null) =>
    room?.settings.country ?? activeDb?.country ?? DEFAULT_COUNTRY_CODE;

  const getActiveNormalizer = (activeDb?: NameDatabase | null) => {
    const country = getActiveCountry(activeDb);
    const dbMod = databaseLoader.get();
    if (dbMod) {
      return dbMod.getCountryNormalizer(country);
    }
    return {
      country,
      normalize: (raw: string) => raw.trim(),
      toDedupeKey: (raw: string) => raw.trim().toLowerCase(),
    };
  };

  // Application State
  let screen: AppScreen = "home";
  let role: AppRole = "host";
  let room: RoomState | null = null;
  let localPlayerId: string | null = null;
  const getDefaultHostNickname = (): string => t("role.host");
  const getDefaultSpectatorNickname = (): string => t("role.spectator");

  const relocalizeDefaultNickname = (value: string): string | null => {
    const trimmed = value.trim();
    if (
      trimmed === tLocale("he", "role.host") ||
      trimmed === tLocale("en", "role.host") ||
      trimmed === "Host"
    ) {
      return getDefaultHostNickname();
    }
    if (
      trimmed === tLocale("he", "app.defaultPlayerNick") ||
      trimmed === tLocale("en", "app.defaultPlayerNick") ||
      trimmed === "Player"
    ) {
      return t("app.defaultPlayerNick");
    }
    return null;
  };

  const syncStoredPlayerNicknames = (targetRoom: RoomState): void => {
    for (const results of Object.values(targetRoom.roundResults)) {
      if (!Array.isArray(results)) continue;
      for (const res of results) {
        const currentPlayer = getOwnRecordValue(targetRoom.players, res.playerId);
        if (currentPlayer && res.nickname !== currentPlayer.nickname) {
          res.nickname = currentPlayer.nickname;
        }
      }
    }

    const syncHighlight = (record: { playerId: string; nickname: string } | null): void => {
      if (!record) return;
      const currentPlayer = getOwnRecordValue(targetRoom.players, record.playerId);
      if (currentPlayer && record.nickname !== currentPlayer.nickname) {
        record.nickname = currentPlayer.nickname;
      }
    };

    syncHighlight(targetRoom.rarestOverall);
    syncHighlight(targetRoom.mostCommonOverall);
    syncHighlight(targetRoom.mostConsistentPlayer);
  };

  let hostNickname = getDefaultHostNickname();
  let isSoloSession = false;
  let activeDailyChallenge: {
    dateKey: string;
    puzzleNumber: number;
    constraints: readonly ConstraintId[];
    challenger?: DailyChallengeDeepLink | null;
  } | null = null;
  let hasPersistedSoloDailyCheckpoint = false;
  let restoredCheckpointOutcomes: DailyRoundOutcome[] = [];
  let lastDailyPodiumInfo: PodiumDailyChallengeInfo | null = null;
  let soloNicknameInputValue = "";
  let lastSoloPodiumRecord: SoloMatchRecordResult | null = null;
  let lastSoloMatchRarest: SoloRarestNameRecord | null = null;
  let peerStatus: PeerStatus = "idle";
  let hostDisconnected = false;
  let hostHadConnectionDrop = false;
  let previousRanks = new Map<string, number>();
  let hasRoomHistoryGuard = false;

  const pushRoomHistoryGuard = (): void => {
    try {
      const currentState =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.pushState(
        { ...currentState, __namesisRoomGuard: true },
        "",
        window.location.href,
      );
      hasRoomHistoryGuard = true;
    } catch {
      // benign-catch: ignore history API restrictions
    }
  };

  let activeLobbyPresetName = "";
  let hostTransport: HostTransport | null = null;
  let clientTransport: ClientTransport | null = null;
  let phaseTimerInterval: number | null = null;
  let timerAnchorPerfMs = 0;
  let timerAnchorRemainingMs = 0;
  let timerTotalDurationMs = 0;
  let lastTickWholeSec = -1;
  let scheduledBotSubmissions: ScheduledBotSubmission[] = [];
  let roundExtensionsUsed = 0;
  const RESULTS_AUTO_ADVANCE_EXTENSION_MS = 10_000;
  let resultsAutoAdvanceStartedToken = -1;
  let resultsRevealCompletedToken = -1;
  let resultsAutoAdvancePauseReason: ResultsAutoAdvancePauseReason | null = null;
  let pendingFlushBotsOnRetry = false;
  const pendingBotGuesses = new Map<string, string>();
  const guestUiLocales = new Map<string, UiLocale>();
  let pendingBotGuessesRound = -1;
  let pendingBotGuessesToken = -1;
  let botsFastForwarding = false;
  let joinTimeoutHandle: number | null = null;
  let seatClaimTimeoutHandle: number | null = null;
  let hostStorageDebounceTimer: number | null = null;
  let roundStartGuardGeneration = 0;
  let pendingHostStorageSave = false;
  let activeInviteModal: RoomInviteModalHandle | null = null;
  let hideRoomCode = (() => {
    try {
      const raw = window.localStorage.getItem(STREAMER_MODE_STORAGE_KEY);
      return raw === "true" || raw === "1";
    } catch {
      // benign-catch: private browsing or blocked storage defaults to showing room code
      return false;
    }
  })();

  const saveHideRoomCodePreference = (enabled: boolean): void => {
    try {
      window.localStorage.setItem(STREAMER_MODE_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // benign-catch: ignore private browsing or quota errors when persisting hide-room-code preference
    }
  };
  let activeBlockedPlayersModal: BlockedPlayersModalHandle | null = null;
  let blockedPlayersExpiryTimer: number | null = null;
  let reconnectOverlay: HostReconnectOverlayHandle | null = null;
  let screenMountGeneration = 0;
  let transportGeneration = 0;
  let hostSessionGeneration = 0;
  let reconnectOverlayWanted = false;
  let latestReconnectOverlayState: HostReconnectOverlayState | null = null;
  const blockedPlayerIds = new Map<string, number>();
  const blockedNicknames = new Map<string, number>();
  const blockedPlayers = new Map<
    string,
    { playerId: string; nickname: string; normalizedNickname: string; expiresAt: number }
  >();
  let pendingPlayerSubmitRound: number | null = null;
  let submittedSoundRound = -1;
  let mountedView: MountedRoomView | null = null;
  let lastHeaderLockState: boolean | null = null;
  let lastAnnouncedSpectatorCount: number | null = null;

  const KICK_UNBLOCK_TOAST_PREFIX = "kick-unblock:";
  const getKickUnblockToastTag = (playerId: string): string =>
    `${KICK_UNBLOCK_TOAST_PREFIX}${playerId}`;

  const clearBlockedPlayersExpiryTimer = (): void => {
    if (blockedPlayersExpiryTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(blockedPlayersExpiryTimer);
      blockedPlayersExpiryTimer = null;
    }
  };

  const dismissActiveKickUnblockToast = (playerId?: string): void => {
    const activeTag = toastController.getActiveTag();
    if (!activeTag) return;
    if (playerId !== undefined) {
      toastController.dismissToastByTag(getKickUnblockToastTag(playerId));
      return;
    }
    if (activeTag.startsWith(KICK_UNBLOCK_TOAST_PREFIX)) {
      toastController.dismissToastByTag(activeTag);
    }
  };

  const clearKickBlocklist = (): void => {
    clearBlockedPlayersExpiryTimer();
    blockedPlayerIds.clear();
    blockedNicknames.clear();
    blockedPlayers.clear();
    dismissActiveKickUnblockToast();
  };

  const pruneKickBlocklist = (now = Date.now()): void => {
    for (const [id, expiresAt] of blockedPlayerIds.entries()) {
      if (expiresAt <= now) {
        blockedPlayerIds.delete(id);
      }
    }
    for (const [nick, expiresAt] of blockedNicknames.entries()) {
      if (expiresAt <= now) {
        blockedNicknames.delete(nick);
      }
    }
    for (const [id, entry] of blockedPlayers.entries()) {
      if (entry.expiresAt <= now) {
        blockedPlayers.delete(id);
      }
    }
  };

  const blockKickedPlayer = (player: Player, now = Date.now()): void => {
    const expiresAt = now + KICK_BLOCKLIST_TTL_MS;
    blockedPlayerIds.set(player.id, expiresAt);
    const normalizedNick = normalizeBlockedNickname(player.nickname);
    if (normalizedNick) {
      blockedNicknames.set(normalizedNick, expiresAt);
    }
    blockedPlayers.set(player.id, {
      playerId: player.id,
      nickname: player.nickname,
      normalizedNickname: normalizedNick,
      expiresAt,
    });
  };

  const getActiveBlockedPlayers = (now = Date.now()): BlockedPlayerInfo[] => {
    pruneKickBlocklist(now);
    return Array.from(blockedPlayers.values())
      .sort((a, b) => b.expiresAt - a.expiresAt)
      .map(({ playerId, nickname, expiresAt }) => ({ playerId, nickname, expiresAt }));
  };

  const isPlayerBlockedFromRoom = (
    playerId: string,
    nickname: string,
    now = Date.now(),
  ): boolean => {
    pruneKickBlocklist(now);
    const idExpiry = blockedPlayerIds.get(playerId);
    if (idExpiry !== undefined && idExpiry > now) {
      return true;
    }
    const normalizedNick = normalizeBlockedNickname(nickname);
    if (normalizedNick) {
      const nickExpiry = blockedNicknames.get(normalizedNick);
      if (nickExpiry !== undefined && nickExpiry > now) {
        return true;
      }
    }
    return false;
  };

  const openInviteModalForCurrentRoom = (): void => {
    if (!room || isSoloSession || room.phase === "lobby") return;
    openDeferredModal({
      guard: () => Boolean(room && !isSoloSession && room.phase !== "lobby"),
      open: (mod) => {
        if (!room) return null;
        const inviteModal = mod.openRoomInviteModal(modalRoot, {
          roomCode: room.code,
          baseUrl: publicBaseUrl,
          country: room.settings.country,
          onNotify: showToast,
          canToggleLock: role === "host" && !isSoloSession,
          isLocked: Boolean(room.isLocked),
          onToggleLock: () => toggleRoomLock(),
          canToggleSpectators: role === "host" && !isSoloSession,
          allowSpectators: room.settings.allowSpectators !== false,
          onToggleSpectators: () => toggleAllowSpectators(),
          hideRoomCode,
          onToggleHideRoomCode: () => toggleHideRoomCode(),
          onClose: () => {
            if (activeInviteModal === inviteModal) {
              activeInviteModal = null;
            }
            clearActiveModalState();
          },
        });
        activeInviteModal = inviteModal;
        return inviteModal;
      },
      reopenForLocale: openInviteModalForCurrentRoom,
      getErrorMessage: () => t("app.inviteLoadErr"),
    });
  };

  const isActiveMatchPhaseForBlockedSheet = (phase: RoundPhase | null | undefined): boolean =>
    phase === "input" || phase === "finalizing" || phase === "results" || phase === "podium";

  const focusScreenFallbackAfterHeaderHide = (): void => {
    const heading = screenMount.querySelector<HTMLElement>("h1");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    } else {
      screenMount.focus({ preventScroll: true });
    }
  };

  const openBlockedPlayersModalForCurrentRoom = (): void => {
    if (
      !room ||
      role !== "host" ||
      isSoloSession ||
      !isActiveMatchPhaseForBlockedSheet(room.phase)
    ) {
      return;
    }
    const activeBlocked = getActiveBlockedPlayers();
    if (activeBlocked.length === 0) {
      syncBlockedPlayersChrome();
      return;
    }
    openDeferredModal({
      guard: () =>
        Boolean(
          room &&
            role === "host" &&
            !isSoloSession &&
            isActiveMatchPhaseForBlockedSheet(room.phase) &&
            getActiveBlockedPlayers().length > 0,
        ),
      open: (mod) => {
        const latestBlocked = getActiveBlockedPlayers();
        if (latestBlocked.length === 0) return null;
        const blockedModal = mod.openBlockedPlayersModal(modalRoot, {
          blockedPlayers: latestBlocked,
          onUnblockPlayer: (playerId) => {
            unblockPlayerFromRoom(playerId);
          },
          onUnblockAllPlayers: () => {
            unblockAllPlayersFromRoom();
          },
          onClose: () => {
            if (activeBlockedPlayersModal === blockedModal) {
              activeBlockedPlayersModal = null;
            }
            if (shell.getActiveModal() === blockedModal) {
              shell.setActiveModal(null, null);
            }
            syncToastBottomOffset(false);
            if (headerBlockedPlayersBtn.hidden && document.activeElement === document.body) {
              focusScreenFallbackAfterHeaderHide();
            }
          },
        });
        activeBlockedPlayersModal = blockedModal;
        return blockedModal;
      },
      reopenForLocale: openBlockedPlayersModalForCurrentRoom,
      getErrorMessage: () => t("app.blockedLoadErr"),
    });
  };

  const syncBlockedPlayersChrome = (): void => {
    clearBlockedPlayersExpiryTimer();
    const now = Date.now();
    const expiredIds: string[] = [];
    for (const [id, entry] of blockedPlayers.entries()) {
      if (entry.expiresAt <= now) {
        expiredIds.push(id);
      }
    }
    const activeBlocked = getActiveBlockedPlayers(now);
    for (const expiredId of expiredIds) {
      dismissActiveKickUnblockToast(expiredId);
    }

    const canShowMidMatchTrigger =
      screen === "room" &&
      room !== null &&
      role === "host" &&
      !isSoloSession &&
      isActiveMatchPhaseForBlockedSheet(room.phase) &&
      activeBlocked.length > 0;

    headerBlockedPlayersBtn.hidden = !canShowMidMatchTrigger;
    if (canShowMidMatchTrigger) {
      const label = t("nav.blockedBtn", { count: activeBlocked.length });
      const aria = t("nav.blockedBtnAria", { count: activeBlocked.length });
      headerBlockedPlayersLabel.textContent = label;
      headerBlockedPlayersBtn.setAttribute("aria-label", aria);
      headerBlockedPlayersBtn.setAttribute("title", aria);
      headerBlockedPlayersBtn.dataset.blockedCount = String(activeBlocked.length);
    } else {
      headerBlockedPlayersLabel.textContent = "";
      delete headerBlockedPlayersBtn.dataset.blockedCount;
    }

    if (activeBlockedPlayersModal) {
      if (!canShowMidMatchTrigger) {
        const modalToClose = activeBlockedPlayersModal;
        activeBlockedPlayersModal = null;
        if (shell.getActiveModal() === modalToClose) {
          shell.setActiveModal(null, null);
        }
        modalToClose.close();
      } else {
        activeBlockedPlayersModal.updateBlockedPlayers(activeBlocked);
      }
    }

    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement &&
      headerBlockedPlayersBtn.hidden &&
      headerBlockedPlayersBtn.contains(activeEl)
    ) {
      focusScreenFallbackAfterHeaderHide();
    }

    if (room && role === "host" && !isSoloSession && room.phase === "lobby") {
      mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus(), activeBlocked);
    }

    syncHeaderStatusStrip();

    if (activeBlocked.length > 0 && typeof window !== "undefined") {
      const soonestExpiry = activeBlocked.reduce(
        (min, entry) => Math.min(min, entry.expiresAt),
        Number.POSITIVE_INFINITY,
      );
      const delayMs = Math.max(100, soonestExpiry - now + 50);
      blockedPlayersExpiryTimer = window.setTimeout(() => {
        blockedPlayersExpiryTimer = null;
        if (!isDisposed()) {
          syncBlockedPlayersChrome();
        }
      }, delayMs);
    }
  };

  const getEffectiveRoomPeerStatus = (): PeerStatus =>
    !isSoloSession && connectivity.isOffline() ? "offline" : peerStatus;

  const handleHostReconnect = (): void => {
    if (isDisposed() || !room || role !== "host" || isSoloSession || !hostTransport) return;
    sound.unlock();
    if (connectivity.isOffline()) {
      showToast(t("offP"));
      return;
    }
    hostHadConnectionDrop = true;
    hostTransport.reconnect();
  };

  const isHostAlertStatus = (status: PeerStatus): status is HostBannerAlertStatus =>
    status === "reconnecting" || status === "offline" || status === "error";

  const preloadedHostStatusBanner = hostStatusBannerLoader.get();
  let hostStatusBanner: HostStatusBannerView | null = preloadedHostStatusBanner
    ? preloadedHostStatusBanner.createHostStatusBanner({ onReconnect: handleHostReconnect })
    : null;
  if (hostStatusBanner && !isDisposed() && screenMount.parentNode === root) {
    root.insertBefore(hostStatusBanner.element, screenMount);
  }

  const ensureHostStatusBanner = (
    createBanner: typeof import("./components/hostStatusBanner").createHostStatusBanner,
  ): HostStatusBannerView => {
    if (!hostStatusBanner) {
      hostStatusBanner = createBanner({ onReconnect: handleHostReconnect });
      if (!isDisposed() && screenMount.parentNode === root) {
        root.insertBefore(hostStatusBanner.element, screenMount);
      }
    }
    return hostStatusBanner;
  };

  const syncHostStatusBanner = (): void => {
    const isLiveMultiplayerHost =
      screen === "room" && room !== null && role === "host" && !isSoloSession;
    if (isLiveMultiplayerHost && !hostStatusBanner && !hostStatusBannerLoader.get()) {
      hostStatusBannerLoader.prefetch();
    }
    const effectivePeerStatus = getEffectiveRoomPeerStatus();
    const alertStatus =
      isLiveMultiplayerHost && isHostAlertStatus(effectivePeerStatus) ? effectivePeerStatus : null;
    if (hostStatusBanner) {
      hostStatusBanner.update(alertStatus);
      return;
    }
    if (!alertStatus) return;
    const loaded = hostStatusBannerLoader.get();
    if (loaded) {
      ensureHostStatusBanner(loaded.createHostStatusBanner).update(alertStatus);
      return;
    }
    void hostStatusBannerLoader
      .load()
      .then((mod) => {
        if (isDisposed()) return;
        const latestPeerStatus = getEffectiveRoomPeerStatus();
        const latestAlert =
          screen === "room" &&
          room !== null &&
          role === "host" &&
          !isSoloSession &&
          isHostAlertStatus(latestPeerStatus)
            ? latestPeerStatus
            : null;
        ensureHostStatusBanner(mod.createHostStatusBanner).update(latestAlert);
      })
      .catch(() => {
        // benign-catch: best-effort host status banner load
      });
  };

  let reactionOverlay: ReactionOverlayHandle | null = null;
  const ensureReactionOverlay = (
    createOverlay: typeof import("./components/reactions").createReactionOverlay,
  ): ReactionOverlayHandle => {
    if (!reactionOverlay) {
      reactionOverlay = createOverlay();
      if (!isDisposed() && toastRegion.parentNode === root) {
        root.insertBefore(reactionOverlay.element, toastRegion);
      }
    }
    return reactionOverlay;
  };
  const pushReactionBurst = (burst: ReactionBurst): void => {
    if (isDisposed()) return;
    if (reactionOverlay) {
      reactionOverlay.pushBurst(burst);
      return;
    }
    const loaded = reactionsLoader.get();
    if (loaded) {
      ensureReactionOverlay(loaded.createReactionOverlay).pushBurst(burst);
      return;
    }
    void reactionsLoader
      .load()
      .then((mod) => {
        if (isDisposed() || !room || !isReactionPhase(room.phase)) return;
        ensureReactionOverlay(mod.createReactionOverlay).pushBurst(burst);
      })
      .catch(() => {
        // benign-catch: best-effort ephemeral reaction overlay load
      });
  };
  const localHostReactionTimestamps: number[] = [];
  const LOCAL_HOST_REACTION_MIN_INTERVAL_MS = 700;
  const LOCAL_HOST_REACTION_WINDOW_MS = 10_000;
  const LOCAL_HOST_REACTION_MAX_PER_WINDOW = 6;

  const clearBotTimeouts = (): void => {
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle !== null) {
        window.clearTimeout(entry.handle);
        entry.handle = null;
      }
    }
    scheduledBotSubmissions = [];
  };

  const pauseBotTimeouts = (): void => {
    const now = performance.now();
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle !== null) {
        window.clearTimeout(entry.handle);
        entry.handle = null;
        const elapsed = Math.max(0, now - entry.scheduledAtPerfMs);
        entry.remainingDelayMs = Math.max(0, entry.remainingDelayMs - elapsed);
      }
    }
  };

  const clearPendingBotGuesses = (): void => {
    pendingBotGuesses.clear();
    pendingBotGuessesRound = -1;
    pendingBotGuessesToken = -1;
    botsFastForwarding = false;
  };

  const stopPhaseTimer = (): void => {
    if (phaseTimerInterval !== null) {
      window.clearInterval(phaseTimerInterval);
      phaseTimerInterval = null;
    }
    lastTickWholeSec = -1;
  };

  const clearJoinTimeout = (): void => {
    if (joinTimeoutHandle !== null) {
      window.clearTimeout(joinTimeoutHandle);
      joinTimeoutHandle = null;
    }
  };

  const CLAIMABLE_SEAT_PHASES = new Set<RoomState["phase"]>([
    "lobby",
    "input",
    "results",
    "podium",
  ]);

  const clearSeatClaimTimeout = (): void => {
    if (seatClaimTimeoutHandle !== null) {
      window.clearTimeout(seatClaimTimeoutHandle);
      seatClaimTimeoutHandle = null;
    }
  };

  const resetActiveClaimPending = (): void => {
    mountedView?.lobby?.resetClaimPending?.();
    mountedView?.input?.resetClaimPending?.();
    mountedView?.results?.resetClaimPending?.();
    mountedView?.podium?.resetClaimPending?.();
  };

  const claimOpenSeat = (nextNickname?: string, nextAvatar?: PlayerAvatar): boolean => {
    if (!room || !CLAIMABLE_SEAT_PHASES.has(room.phase)) return false;
    if (role !== "spectator" || !localPlayerId || !clientTransport?.claimSeat) {
      return false;
    }
    if (room.isLocked || Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
      return false;
    }
    const friendlyMode = room.settings.friendlyNicknames === true;
    const hasExplicitNickname = nextNickname !== undefined;
    const candidateNickname = hasExplicitNickname
      ? nextNickname
      : (getOwnRecordValue(room.spectators, localPlayerId)?.nickname ??
        shell.getPreferredNickname());
    const trimmed = friendlyMode ? "" : candidateNickname.trim().slice(0, 18);
    if (!friendlyMode && hasExplicitNickname && trimmed.length < 2) {
      return false;
    }
    const chosenAvatar: PlayerAvatar =
      nextAvatar && isValidAvatarEmoji(nextAvatar.emoji) && isValidAvatarColor(nextAvatar.color)
        ? { ...nextAvatar }
        : { ...shell.getPreferredAvatar() };
    if (!friendlyMode && hasExplicitNickname) {
      shell.setPreferredNickname(trimmed);
      savePlayerProfile({ nickname: trimmed });
    }
    shell.setPreferredAvatar({ ...chosenAvatar });
    savePlayerAvatar(shell.getPreferredAvatar());
    clearSeatClaimTimeout();
    const sent = clientTransport.claimSeat(
      friendlyMode || trimmed.length < 2 ? undefined : trimmed,
      chosenAvatar,
    );
    if (!sent) {
      showToast(t("app.seatClaimRetry"));
      return false;
    }
    seatClaimTimeoutHandle = window.setTimeout(() => {
      seatClaimTimeoutHandle = null;
      if (
        isDisposed() ||
        screen !== "room" ||
        role !== "spectator" ||
        !room ||
        !CLAIMABLE_SEAT_PHASES.has(room.phase)
      ) {
        return;
      }
      resetActiveClaimPending();
      showToast(t("app.seatClaimRetry"));
    }, SEAT_CLAIM_TIMEOUT_MS);
    return true;
  };

  const setReconnectOverlayVisible = (visible: boolean, state?: ClientReconnectState): void => {
    hostDisconnected = visible;
    if (visible) {
      const overlayState: HostReconnectOverlayState =
        state && state.state !== "idle"
          ? {
              status: state.state,
              attempt: state.attempt,
              maxAttempts: state.maxAttempts,
              reason: state.reason,
            }
          : {
              status: "offline" as const,
              reason: "connection_lost" as const,
            };

      reconnectOverlayWanted = true;
      latestReconnectOverlayState = overlayState;

      if (reconnectOverlay) {
        reconnectOverlay.update(overlayState);
        return;
      }

      runDeferredModule(
        modalsLoader,
        (mod) => {
          if (
            isDisposed() ||
            !reconnectOverlayWanted ||
            !latestReconnectOverlayState ||
            reconnectOverlay
          ) {
            return;
          }
          reconnectOverlay = mod.createHostReconnectingOverlay(modalRoot, {
            onReturnHome: () => {
              leaveToHome();
            },
            onRetry: () => {
              clientTransport?.reconnect();
            },
            initialState: latestReconnectOverlayState,
          });
        },
        () => {
          if (!isDisposed() && reconnectOverlayWanted) {
            showToast(t("app.hostConnectionLost"));
          }
        },
      );
    } else {
      reconnectOverlayWanted = false;
      latestReconnectOverlayState = null;
      if (reconnectOverlay) {
        const handle = reconnectOverlay;
        reconnectOverlay = null;
        handle.close();
      }
    }
  };

  const syncReconnectOverlay = (state: ClientReconnectState): void => {
    if (screen !== "room" || (role !== "player" && role !== "spectator")) {
      if (state.state === "idle") {
        setReconnectOverlayVisible(false);
      }
      return;
    }
    if (state.state === "idle") {
      setReconnectOverlayVisible(false);
      return;
    }
    setReconnectOverlayVisible(true, state);
  };

  const unmountCurrentView = (): void => {
    clearSeatClaimTimeout();
    shell.unmountHomeView();
    mountedView?.lobby?.dispose();
    mountedView?.input?.dispose();
    mountedView?.results?.dispose();
    mountedView?.podium?.dispose?.();
    mountedView?.recovery?.dispose();
    mountedView = null;
    reactionOverlay?.clear();
    stopActiveConfetti();
    toastController.handleScreenUnmount();
  };

  const isReactionPhase = (phase: RoundPhase | null | undefined): boolean =>
    phase === "lobby" || phase === "results" || phase === "podium";

  const dispatchHostReactionBurst = (senderId: string, emoji: ReactionEmoji): void => {
    if (!room || role !== "host" || isSoloSession) return;
    if (!isReactionPhase(room.phase) || !isValidReactionEmoji(emoji)) return;

    const player = getOwnRecordValue(room.players, senderId);
    const spectator = getOwnRecordValue(room.spectators, senderId);
    let senderNickname = "";
    let avatarEmoji = shell.getPreferredAvatar().emoji;
    let avatarColor = shell.getPreferredAvatar().color;

    if (player && !player.isBot) {
      senderNickname = player.nickname;
      const fallback = getFallbackAvatar(player.id);
      avatarEmoji = isValidAvatarEmoji(player.avatarEmoji) ? player.avatarEmoji : fallback.emoji;
      avatarColor = isValidAvatarColor(player.avatarColor) ? player.avatarColor : fallback.color;
    } else if (spectator) {
      senderNickname = spectator.nickname;
      const fallback = getFallbackAvatar(spectator.id);
      avatarEmoji = fallback.emoji;
      avatarColor = fallback.color;
    } else if (senderId === localPlayerId || senderId === hostPlayerIdFor(room.code)) {
      senderNickname = hostNickname.trim() || getDefaultHostNickname();
      const fallback = getFallbackAvatar(senderId);
      avatarEmoji = isValidAvatarEmoji(shell.getPreferredAvatar().emoji)
        ? shell.getPreferredAvatar().emoji
        : fallback.emoji;
      avatarColor = isValidAvatarColor(shell.getPreferredAvatar().color)
        ? shell.getPreferredAvatar().color
        : fallback.color;
    } else {
      return;
    }

    const burst: ReactionBurst = {
      playerId: senderId,
      nickname: senderNickname,
      avatarEmoji,
      avatarColor,
      emoji,
      sentAt: Date.now(),
    };
    pushReactionBurst(burst);
    hostTransport?.broadcastReaction?.(burst);
  };

  const sendLocalReaction = (emoji: ReactionEmoji): void => {
    if (!room || isSoloSession || !isReactionPhase(room.phase)) return;
    if (!isValidReactionEmoji(emoji)) return;

    if (role === "host") {
      const now = Date.now();
      const cutoff = now - LOCAL_HOST_REACTION_WINDOW_MS;
      while (
        localHostReactionTimestamps.length > 0 &&
        (localHostReactionTimestamps[0] ?? Number.POSITIVE_INFINITY) <= cutoff
      ) {
        localHostReactionTimestamps.shift();
      }
      const lastAt = localHostReactionTimestamps[localHostReactionTimestamps.length - 1];
      if (lastAt !== undefined && now - lastAt < LOCAL_HOST_REACTION_MIN_INTERVAL_MS) {
        return;
      }
      if (localHostReactionTimestamps.length >= LOCAL_HOST_REACTION_MAX_PER_WINDOW) {
        return;
      }
      localHostReactionTimestamps.push(now);
      const hostSenderId = localPlayerId ?? hostPlayerIdFor(room.code);
      dispatchHostReactionBurst(hostSenderId, emoji);
      return;
    }

    clientTransport?.sendReaction?.(emoji);
  };

  const playCue = (cue: AudioCue, stepIndex?: number): void => {
    sound.play(cue, stepIndex !== undefined ? { stepIndex } : undefined);
  };

  /* ------------------------------------------------------------------------ */
  /* Broadcast & Synced Timer Engine (Host + Remote Clients)                  */
  /* ------------------------------------------------------------------------ */

  const computeCurrentRemainingMs = (): number => {
    if (!room) return 0;
    if (room.phase !== "countdown" && room.phase !== "input" && room.phase !== "results") return 0;
    if (phaseTimerInterval !== null) {
      return Math.max(
        0,
        Math.round(timerAnchorRemainingMs - (performance.now() - timerAnchorPerfMs)),
      );
    }
    return Math.max(0, room.roundRemainingMs);
  };

  const cancelPendingHostStorageSave = (): void => {
    if (hostStorageDebounceTimer !== null) {
      window.clearTimeout(hostStorageDebounceTimer);
      hostStorageDebounceTimer = null;
    }
    pendingHostStorageSave = false;
  };

  const persistHostSessionNow = (): void => {
    cancelPendingHostStorageSave();
    if (isDisposed() || !room || role !== "host" || isSoloSession) return;
    roomEngineLoader.get()?.saveHostSession({
      roomCode: room.code,
      relayHostToken: hostTransport?.relayHostToken ?? "",
      relayPlayerSenders: hostTransport?.relayPlayerSenders,
      playerReconnectTokens: hostTransport?.playerReconnectTokens,
      hostNickname,
      localPlayerId,
      isSolo: false,
      room,
      savedAt: room.updatedAt,
    });
  };

  const scheduleHostStorageSave = (): void => {
    if (isDisposed() || !room || role !== "host" || isSoloSession) return;
    pendingHostStorageSave = true;
    if (hostStorageDebounceTimer !== null) {
      window.clearTimeout(hostStorageDebounceTimer);
    }
    hostStorageDebounceTimer = window.setTimeout(() => {
      hostStorageDebounceTimer = null;
      if (!pendingHostStorageSave) return;
      persistHostSessionNow();
    }, HOST_STORAGE_DEBOUNCE_MS);
  };

  const flushPendingHostStorageSave = (): void => {
    if (!pendingHostStorageSave) return;
    persistHostSessionNow();
  };

  const clearHostSessionAndCancel = (): void => {
    cancelPendingHostStorageSave();
    clearHostSession();
  };

  const computeCompletedCheckpointOutcomes = (
    targetRoom: RoomState,
    playerId: string,
  ): DailyRoundOutcome[] => {
    let completedCount = 0;
    for (let r = 1; r <= targetRoom.settings.roundsCount; r += 1) {
      if (Object.hasOwn(targetRoom.roundResults, r)) {
        completedCount = r;
      } else {
        break;
      }
    }
    if (completedCount === 0) {
      return [];
    }
    const scoringMod = scoringLoader.get();
    if (scoringMod) {
      return scoringMod.extractDailyRoundOutcomes(targetRoom, playerId, completedCount);
    }
    if (restoredCheckpointOutcomes.length >= completedCount) {
      return restoredCheckpointOutcomes.slice(0, completedCount);
    }
    return [...restoredCheckpointOutcomes];
  };

  const persistSoloDailyCheckpointNow = (): boolean => {
    if (isDisposed() || !room || role !== "host" || !isSoloSession || !localPlayerId) {
      return false;
    }
    if (
      room.phase !== "countdown" &&
      room.phase !== "input" &&
      room.phase !== "finalizing" &&
      room.phase !== "results"
    ) {
      return false;
    }
    const country = resolveGameCountry(room.settings.country);
    const remainingMs =
      room.phase === "input" && room.isPaused
        ? Math.max(0, Math.round(room.roundRemainingMs))
        : computeCurrentRemainingMs();
    const savedAt = Date.now();
    const completedRoundOutcomes = computeCompletedCheckpointOutcomes(room, localPlayerId);
    restoredCheckpointOutcomes = completedRoundOutcomes;

    const saved = activeDailyChallenge
      ? saveDailyCheckpoint({
          version: 1,
          kind: "daily",
          country,
          hostNickname,
          localPlayerId,
          room,
          roundRemainingMs: remainingMs,
          completedRoundOutcomes,
          dailyChallenge: {
            dateKey: activeDailyChallenge.dateKey,
            puzzleNumber: activeDailyChallenge.puzzleNumber,
            country,
            constraints: [...activeDailyChallenge.constraints],
            isArchive: activeDailyChallenge.dateKey !== getDailyDateKey(new Date(savedAt), country),
            ...(activeDailyChallenge.challenger
              ? { challenger: activeDailyChallenge.challenger }
              : {}),
          },
          savedAt,
        })
      : saveSoloCheckpoint({
          version: 1,
          kind: "solo",
          country,
          hostNickname,
          localPlayerId,
          room,
          roundRemainingMs: remainingMs,
          completedRoundOutcomes,
          savedAt,
        });
    hasPersistedSoloDailyCheckpoint = saved;
    return saved;
  };

  const clearActiveSoloDailyCheckpoint = (): void => {
    if (activeDailyChallenge) {
      clearDailyCheckpoint(resolveGameCountry(room?.settings.country));
    } else if (isSoloSession) {
      clearSoloCheckpoint();
    }
    hasPersistedSoloDailyCheckpoint = false;
    restoredCheckpointOutcomes = [];
  };

  let hostBatchDepth = 0;
  let hostBatchPendingImmediateStorage = false;
  let hostBatchPendingScheduledStorage = false;
  let hostBatchPendingViewPatch = false;

  const resetHostBatchPending = (): void => {
    hostBatchPendingImmediateStorage = false;
    hostBatchPendingScheduledStorage = false;
    hostBatchPendingViewPatch = false;
  };

  const broadcastHostRoom = (options?: { immediateStorage?: boolean }): void => {
    if (!room || role !== "host") return;
    room.roundRemainingMs = computeCurrentRemainingMs();
    room.version += 1;
    room.updatedAt = Date.now();
    if (isSoloSession) {
      if (
        room.phase === "countdown" ||
        room.phase === "input" ||
        room.phase === "finalizing" ||
        room.phase === "results"
      ) {
        persistSoloDailyCheckpointNow();
      }
      return;
    }
    const roomEngine = roomEngineLoader.get();
    if (roomEngine) {
      hostTransport?.broadcast(room, roomEngine.sanitizeRoomForPeer);
    }
    if (hostBatchDepth > 0) {
      if (options?.immediateStorage) {
        hostBatchPendingImmediateStorage = true;
      } else {
        hostBatchPendingScheduledStorage = true;
      }
      return;
    }
    if (options?.immediateStorage) {
      persistHostSessionNow();
    } else {
      scheduleHostStorageSave();
    }
  };

  const startSyncedPhaseTimer = (
    phase: "countdown" | "input" | "results",
    remainingMs: number,
    totalMs: number,
    expectedToken: number,
  ): void => {
    stopPhaseTimer();
    timerAnchorPerfMs = performance.now();
    timerAnchorRemainingMs = Math.max(0, remainingMs);
    timerTotalDurationMs = Math.max(1000, totalMs);
    lastTickWholeSec = Math.ceil(timerAnchorRemainingMs / 1000);

    const tick = (): void => {
      if (isDisposed() || !room) {
        stopPhaseTimer();
        return;
      }
      if (room.phase !== phase || ((phase === "input" || phase === "results") && room.isPaused)) {
        stopPhaseTimer();
        return;
      }

      const elapsed = performance.now() - timerAnchorPerfMs;
      const leftMs = Math.max(0, timerAnchorRemainingMs - elapsed);
      const wholeSec = Math.ceil(leftMs / 1000);

      if (phase === "countdown") {
        mountedView?.countdown?.updateSeconds(Math.max(1, wholeSec));
        if (wholeSec < lastTickWholeSec && wholeSec >= 1) {
          playCue("countdown_tick");
        }
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (role === "host") {
            beginInputPhase(expectedToken);
          }
        }
      } else if (phase === "input") {
        mountedView?.input?.updateTimer(leftMs, timerTotalDurationMs);
        if (wholeSec < lastTickWholeSec && wholeSec <= 5 && wholeSec >= 1) {
          playCue("timer_urgent");
        }
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (role === "host") {
            void finalizeRound();
          }
        }
      } else {
        if (role === "host" && !canAutoAdvanceFromResults(room)) {
          stopResultsAutoAdvance();
          return;
        }
        mountedView?.results?.updateAutoAdvanceTimer(leftMs, timerTotalDurationMs);
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (
            role === "host" &&
            room.roundToken === expectedToken &&
            room.phase === "results" &&
            canAutoAdvanceFromResults(room)
          ) {
            advanceFromResults();
          }
        }
      }
    };

    // Initial paint
    if (phase === "countdown") {
      mountedView?.countdown?.updateSeconds(Math.max(1, lastTickWholeSec));
      playCue("countdown_tick");
    } else if (phase === "input") {
      mountedView?.input?.updateTimer(timerAnchorRemainingMs, timerTotalDurationMs);
    } else {
      mountedView?.results?.updateAutoAdvanceTimer(timerAnchorRemainingMs, timerTotalDurationMs);
    }

    phaseTimerInterval = window.setInterval(tick, 100);
  };

  /* ------------------------------------------------------------------------ */
  /* Host Round State Machine (Mutex + Token Guarded)                         */
  /* ------------------------------------------------------------------------ */

  const countActivePlayers = (targetRoom: RoomState): number =>
    Object.values(targetRoom.players).filter((p) => p.connected || p.isBot).length;

  const startRound = (targetRound?: number): void => {
    if (!room || role !== "host") return;

    const constraintsMod = constraintsLoader.get();
    if (!constraintsMod) {
      void constraintsLoader.load().then(() => {
        if (!isDisposed() && room && role === "host") {
          startRound(targetRound);
        }
      });
      return;
    }

    if (countActivePlayers(room) < 2) {
      showToast(t("app.minPlayersToStart"));
      return;
    }

    if (!activeDailyChallenge && room.settings.constraintMode === "custom") {
      const roomCountry = resolveGameCountry(room.settings.country);
      const activeCustomPool = constraintsMod.normalizeCustomConstraintPool(
        room.settings.customConstraintPool,
        roomCountry,
      );
      if (activeCustomPool.length === 0) {
        showToast(t("app.customRuleRequired"));
        return;
      }
    }

    const guardCountry = resolveGameCountry(room.settings.country);
    if (connectivity.isOffline() && getSyncDb(guardCountry) === null) {
      const targetRoomCode = room.code;
      const targetPhase = room.phase;
      const targetRoundSnapshot = room.round;
      const startGen = ++roundStartGuardGeneration;
      void ensureHostDb(guardCountry).then(
        () => {
          if (
            isDisposed() ||
            startGen !== roundStartGuardGeneration ||
            !room ||
            role !== "host" ||
            room.code !== targetRoomCode ||
            room.phase !== targetPhase ||
            room.round !== targetRoundSnapshot ||
            resolveGameCountry(room.settings.country) !== guardCountry
          ) {
            return;
          }
          startRound(targetRound);
        },
        (err) => {
          if (
            isDisposed() ||
            startGen !== roundStartGuardGeneration ||
            !room ||
            role !== "host" ||
            room.code !== targetRoomCode ||
            resolveGameCountry(room.settings.country) !== guardCountry
          ) {
            return;
          }
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_round_start_guard",
            country: guardCountry,
            errorKind: classifyErrorKind(err),
          });
          if (activeDailyChallenge) {
            leaveToHome();
          }
          const msg = getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();

    if (typeof targetRound === "number") {
      room.round = targetRound;
    }

    // Snapshot ranks before this round for leaderboard arrows (skip Round 1 where all players start tied at 0)
    scoringLoader.prefetch();
    databaseLoader.prefetch();
    previousRanks = room.round <= 1 ? new Map() : buildRankMap(room);

    // Admit any mid-round joiners cleanly for the upcoming round and clear lobby readiness
    for (const p of Object.values(room.players)) {
      p.joinedMidRound = false;
      p.ready = false;
    }

    room.roundToken += 1;
    room.isFinalizingRound = false;
    room.scoringError = null;
    room.isPaused = false;
    resultsAutoAdvancePauseReason = null;
    roundExtensionsUsed = 0;
    pendingFlushBotsOnRetry = false;
    const token = room.roundToken;

    const roomCountry = room.settings.country ?? DEFAULT_COUNTRY_CODE;
    const nextConstraint = activeDailyChallenge
      ? (activeDailyChallenge.constraints[room.round - 1] ??
        constraintsMod.selectNextConstraint(room, room.round, Math.random, roomCountry))
      : constraintsMod.selectNextConstraint(room, room.round, Math.random, roomCountry);
    room.constraint = nextConstraint;
    room.roundConstraints = {
      ...(room.roundConstraints ?? {}),
      [room.round]: nextConstraint,
    };
    if (nextConstraint !== "none" && !room.usedConstraints.includes(nextConstraint)) {
      room.usedConstraints = [...room.usedConstraints, nextConstraint];
    }

    room.submissions[room.round] = {};
    room.submittedPlayerIds = [];

    const countdownMs = Math.max(1, room.settings.countdownSec) * 1000;
    room.phase = "countdown";
    room.phaseStartedAt = Date.now();
    room.roundRemainingMs = countdownMs;
    room.roundTotalDurationMs = countdownMs;
    room.roundEndsAt = room.phaseStartedAt + countdownMs;

    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    startSyncedPhaseTimer("countdown", countdownMs, countdownMs, token);
    const preloadCountry = resolveGameCountry(room.settings.country);
    void ensureHostDb(preloadCountry).catch((err) => {
      reportDiagnostic("ui.db_preload", err, {
        failureStage: "preload",
        country: preloadCountry,
        errorKind: classifyErrorKind(err),
      });
    });
  };

  const scheduleBotEntry = (entry: ScheduledBotSubmission): void => {
    entry.scheduledAtPerfMs = performance.now();
    entry.handle = window.setTimeout(
      () => {
        entry.handle = null;
        scheduledBotSubmissions = scheduledBotSubmissions.filter((item) => item !== entry);
        if (
          isDisposed() ||
          !room ||
          role !== "host" ||
          room.code !== entry.roomCode ||
          room.phase !== "input" ||
          room.isPaused ||
          room.round !== entry.targetRound ||
          room.roundToken !== entry.expectedToken ||
          room.isFinalizingRound
        ) {
          return;
        }
        recordHostSubmission(entry.botId, entry.targetRound, entry.guess);
      },
      Math.max(0, entry.remainingDelayMs),
    );
  };

  const enqueueBotSubmission = (
    botId: string,
    guess: string,
    targetRound: number,
    expectedToken: number,
    roomCode: string,
    remainingDelayMs: number,
  ): void => {
    const entry: ScheduledBotSubmission = {
      botId,
      guess,
      targetRound,
      expectedToken,
      roomCode,
      remainingDelayMs,
      scheduledAtPerfMs: performance.now(),
      handle: null,
    };
    scheduledBotSubmissions.push(entry);
    if (room && !room.isPaused) {
      scheduleBotEntry(entry);
    }
  };

  const resumeBotTimeouts = (): void => {
    if (!room || role !== "host" || room.phase !== "input" || room.isPaused) return;
    const remainingEntries: ScheduledBotSubmission[] = [];
    for (const entry of scheduledBotSubmissions) {
      if (
        entry.roomCode !== room.code ||
        entry.targetRound !== room.round ||
        entry.expectedToken !== room.roundToken ||
        !room.players[entry.botId] ||
        room.submissions[entry.targetRound]?.[entry.botId]
      ) {
        continue;
      }
      remainingEntries.push(entry);
    }
    scheduledBotSubmissions = remainingEntries;
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle === null) {
        scheduleBotEntry(entry);
      }
    }
  };

  const isAllActiveSubmitted = (targetRoom: RoomState): boolean => {
    const roomEngine = roomEngineLoader.get();
    if (roomEngine) {
      return roomEngine.areAllActiveSubmitted(targetRoom);
    }
    const active = Object.values(targetRoom.players).filter(
      (p) => !p.joinedMidRound && p.connected,
    );
    if (active.length === 0) return false;
    const subs = targetRoom.submissions[targetRoom.round] ?? {};
    return active.every((p) => getOwnRecordValue(subs, p.id) !== undefined);
  };

  const areAllActiveHumansSubmitted = (targetRoom: RoomState): boolean => {
    const activeHumans = Object.values(targetRoom.players).filter(
      (p) => !p.isBot && !p.joinedMidRound && p.connected,
    );
    if (activeHumans.length === 0) return false;
    const subs = targetRoom.submissions[targetRoom.round] ?? {};
    return activeHumans.every((p) => getOwnRecordValue(subs, p.id) !== undefined);
  };

  const scheduleBotSubmissions = (expectedToken: number, overrideDurationSec?: number): void => {
    clearBotTimeouts();
    clearPendingBotGuesses();
    if (!room || role !== "host") return;

    const roomCode = room.code;
    const targetRound = room.round;
    pendingBotGuessesRound = targetRound;
    pendingBotGuessesToken = expectedToken;
    botsFastForwarding = false;

    const existingRoundSubs = room.submissions[targetRound] ?? {};
    const bots = Object.values(room.players).filter(
      (p) => p.isBot && !p.joinedMidRound && !getOwnRecordValue(existingRoundSubs, p.id),
    );
    if (bots.length === 0) return;
    const effectiveDurationSec = overrideDurationSec ?? room.settings.roundDurationSec;

    const scheduleWithDb = (
      activeDb: NameDatabase,
      botsMod: typeof import("@/engine/bots"),
    ): void => {
      if (
        isDisposed() ||
        !room ||
        role !== "host" ||
        room.code !== roomCode ||
        room.phase !== "input" ||
        room.round !== targetRound ||
        room.roundToken !== expectedToken ||
        room.isFinalizingRound
      ) {
        return;
      }

      const normalizer = getActiveNormalizer(activeDb);
      const currentRoundSubs = room.submissions[targetRound] ?? {};
      const alreadyPicked = new Set<string>(
        Object.values(currentRoundSubs).map((s) => normalizer.toDedupeKey(s.normalizedName)),
      );
      bots.forEach((bot, idx) => {
        if (!room || getOwnRecordValue(currentRoundSubs, bot.id)) return;
        const guess = botsMod.pickBotGuess(
          room.constraint,
          bot.botDifficulty ?? room.settings.botDifficulty,
          activeDb,
          alreadyPicked,
          undefined,
          normalizer.country,
        );
        alreadyPicked.add(normalizer.toDedupeKey(guess));
        pendingBotGuesses.set(bot.id, guess);

        const delayMs = botsMod.computeBotDelayMs(effectiveDurationSec, idx, bots.length);
        enqueueBotSubmission(bot.id, guess, targetRound, expectedToken, roomCode, delayMs);
      });

      if (room && !room.isPaused && areAllActiveHumansSubmitted(room)) {
        fastForwardPendingBots();
      }
    };

    const activeCountry = resolveGameCountry(room.settings.country);
    const syncDb = getSyncDb(activeCountry);
    const syncBots = botsLoader.get();
    if (syncDb && syncBots) {
      scheduleWithDb(syncDb, syncBots);
      return;
    }

    void Promise.all([ensureHostDb(activeCountry), botsLoader.load()])
      .then(([loadedDb, botsMod]) => {
        scheduleWithDb(loadedDb, botsMod);
      })
      .catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "country_preload",
          country: resolveGameCountry(room?.settings.country),
          errorKind: classifyErrorKind(err),
        });
        if (!isDisposed() && room && role === "host" && room.code === roomCode) {
          showToast(getNamesDbLoadErrToast());
        }
      });
  };

  const fastForwardPendingBots = (): void => {
    if (
      isDisposed() ||
      !room ||
      role !== "host" ||
      room.phase !== "input" ||
      room.isPaused ||
      room.isFinalizingRound ||
      botsFastForwarding
    ) {
      return;
    }
    if (room.round !== pendingBotGuessesRound || room.roundToken !== pendingBotGuessesToken) {
      return;
    }
    if (!areAllActiveHumansSubmitted(room)) return;

    const roomCode = room.code;
    const targetRound = room.round;
    const expectedToken = room.roundToken;
    const roundSubs = room.submissions[targetRound] ?? {};
    const pendingBots = Object.values(room.players).filter(
      (p) =>
        p.isBot &&
        !p.joinedMidRound &&
        !getOwnRecordValue(roundSubs, p.id) &&
        pendingBotGuesses.has(p.id),
    );
    if (pendingBots.length === 0) return;

    botsFastForwarding = true;
    clearBotTimeouts();

    const stepMs =
      pendingBots.length > 1 ? Math.min(90, Math.floor(260 / (pendingBots.length - 1))) : 0;

    pendingBots.forEach((bot, idx) => {
      const guess = pendingBotGuesses.get(bot.id);
      if (!guess) return;
      const delayMs = 80 + idx * stepMs;
      enqueueBotSubmission(bot.id, guess, targetRound, expectedToken, roomCode, delayMs);
    });
  };

  const flushPendingBotGuesses = (
    activeDb?: NameDatabase | null,
    allowDuringFinalizing = false,
  ): void => {
    if (!room || role !== "host") return;
    if (!allowDuringFinalizing && (room.phase !== "input" || room.isFinalizingRound)) return;
    const botsMod = botsLoader.get();
    if (!botsMod) return;
    const resolvedDb = activeDb ?? getSyncDb(resolveGameCountry(room.settings.country));
    botsMod.flushPendingBotGuessesForRoom(
      room,
      pendingBotGuesses,
      room.round === pendingBotGuessesRound && room.roundToken === pendingBotGuessesToken,
      resolvedDb,
      getActiveNormalizer(resolvedDb),
    );
  };

  const beginInputPhase = (expectedToken: number): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "countdown" || room.roundToken !== expectedToken) return;

    const durationMs = room.settings.roundDurationSec * 1000;
    room.phase = "input";
    room.isPaused = false;
    roundExtensionsUsed = 0;
    room.phaseStartedAt = Date.now();
    room.roundRemainingMs = durationMs;
    room.roundTotalDurationMs = durationMs;
    room.roundEndsAt = room.phaseStartedAt + durationMs;

    playCue("round_start");
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    mountedView?.input?.focusInput();

    startSyncedPhaseTimer("input", durationMs, durationMs, expectedToken);
    scheduleBotSubmissions(expectedToken);
  };

  const pauseRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "input" || room.isFinalizingRound || room.isPaused) return;

    const remainingMs = computeCurrentRemainingMs();
    stopPhaseTimer();
    pauseBotTimeouts();

    room.isPaused = true;
    room.roundRemainingMs = remainingMs;
    room.roundEndsAt = null;

    broadcastHostRoom();
    syncAmbientMusic();
    mountedView?.input?.patchRoom(room);
    mountedView?.input?.updateTimer(
      room.roundRemainingMs,
      room.roundTotalDurationMs || room.settings.roundDurationSec * 1000,
    );
    announcePolite(t("input.roundPausedSr"));
  };

  const resumeRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "input" || room.isFinalizingRound || !room.isPaused) return;

    const remainingMs = Math.max(0, room.roundRemainingMs);
    const totalMs = Math.max(
      1000,
      room.roundTotalDurationMs || room.settings.roundDurationSec * 1000,
    );

    room.isPaused = false;
    room.roundEndsAt = Date.now() + remainingMs;

    if (roomEngineLoader.get()?.areAllActiveSubmitted(room) || remainingMs <= 0) {
      void finalizeRound();
      return;
    }

    startSyncedPhaseTimer("input", remainingMs, totalMs, room.roundToken);
    if (areAllActiveHumansSubmitted(room) && !botsFastForwarding) {
      fastForwardPendingBots();
    } else {
      resumeBotTimeouts();
    }
    broadcastHostRoom();
    syncAmbientMusic();
    mountedView?.input?.patchRoom(room);
    mountedView?.input?.updateTimer(remainingMs, totalMs);
    mountedView?.input?.focusInput();
    announcePolite(t("input.roundResumedSr"));
  };

  const togglePauseRound = (): void => {
    if (!room || role !== "host") return;
    if (room.isPaused) {
      resumeRound();
    } else if (!activeDailyChallenge) {
      pauseRound();
    }
  };

  const applyExtendedPhaseTimer = (
    phase: "input" | "results",
    nextRemainingMs: number,
    nextTotalMs: number,
  ): void => {
    if (!room) return;
    room.roundRemainingMs = nextRemainingMs;
    room.roundTotalDurationMs = nextTotalMs;

    if (!room.isPaused) {
      room.roundEndsAt = Date.now() + nextRemainingMs;
      if (phaseTimerInterval !== null) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = nextRemainingMs;
        timerTotalDurationMs = Math.max(1000, nextTotalMs);
        lastTickWholeSec = Math.ceil(nextRemainingMs / 1000);
      } else {
        startSyncedPhaseTimer(phase, nextRemainingMs, nextTotalMs, room.roundToken);
      }
    } else {
      room.roundEndsAt = null;
      timerTotalDurationMs = Math.max(1000, nextTotalMs);
    }
  };

  const getEffectiveResultsAutoAdvanceSec = (settings: GameSettings): number =>
    resolveResultsAutoAdvanceSec(settings, {
      soloMode: isSoloSession,
      dailyChallenge: Boolean(activeDailyChallenge),
    });

  const syncResultsAutoAdvanceView = (remainingMs: number, totalMs: number): void => {
    if (!room) return;
    broadcastHostRoom();
    mountedView?.results?.patch(room);
    mountedView?.results?.updateAutoAdvanceTimer(remainingMs, totalMs);
  };

  const extendRoundTimer = (): void => {
    if (!room || role !== "host" || activeDailyChallenge) return;
    if (room.phase !== "input" || room.isFinalizingRound) return;
    if (roundExtensionsUsed >= MAX_ROUND_EXTENSIONS) return;

    roundExtensionsUsed += 1;
    const currentRemainingMs = computeCurrentRemainingMs();
    const nextRemainingMs = currentRemainingMs + ROUND_EXTENSION_MS;
    const baseTotalMs =
      room.roundTotalDurationMs > 0
        ? room.roundTotalDurationMs
        : room.settings.roundDurationSec * 1000;
    const nextTotalMs = baseTotalMs + ROUND_EXTENSION_MS;

    applyExtendedPhaseTimer("input", nextRemainingMs, nextTotalMs);

    broadcastHostRoom();
    mountedView?.input?.patchRoom(room);
    mountedView?.input?.updateTimer(nextRemainingMs, nextTotalMs);
  };

  const canAutoAdvanceFromResults = (targetRoom: RoomState): boolean => {
    if (isSoloSession || activeDailyChallenge) return false;
    if (targetRoom.phase !== "results" || targetRoom.scoringError) return false;
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(targetRoom.settings);
    if (autoAdvanceSec <= 0) return false;
    const isFinalRound = targetRoom.round >= targetRoom.settings.roundsCount;
    return isFinalRound || countActivePlayers(targetRoom) >= 2;
  };

  const stopResultsAutoAdvance = (): void => {
    stopPhaseTimer();
    resultsAutoAdvancePauseReason = null;
    if (!room || role !== "host") return;
    room.isPaused = false;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = 0;
    room.roundEndsAt = null;
    syncResultsAutoAdvanceView(0, 0);
  };

  const startResultsAutoAdvanceIfEligible = (): void => {
    if (!room || role !== "host") return;
    if (!canAutoAdvanceFromResults(room)) return;
    if (resultsAutoAdvanceStartedToken === room.roundToken) return;

    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(room.settings);
    const durationMs = autoAdvanceSec * 1000;
    if (durationMs <= 0) return;

    resultsAutoAdvanceStartedToken = room.roundToken;
    resultsAutoAdvancePauseReason = null;
    room.isPaused = false;
    room.roundRemainingMs = durationMs;
    room.roundTotalDurationMs = durationMs;
    room.roundEndsAt = Date.now() + durationMs;

    startSyncedPhaseTimer("results", durationMs, durationMs, room.roundToken);
    syncResultsAutoAdvanceView(durationMs, durationMs);
  };

  const pauseResultsAutoAdvance = (reason?: ResultsAutoAdvancePauseReason): void => {
    if (!room || role !== "host" || room.phase !== "results" || room.isPaused) return;
    if (!canAutoAdvanceFromResults(room)) return;
    if (room.roundTotalDurationMs <= 0 && phaseTimerInterval === null) return;

    const remainingMs = computeCurrentRemainingMs();
    stopPhaseTimer();

    room.isPaused = true;
    room.roundRemainingMs = remainingMs;
    room.roundEndsAt = null;
    resultsAutoAdvancePauseReason = reason ?? null;

    syncResultsAutoAdvanceView(remainingMs, room.roundTotalDurationMs);
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    announcePolite(
      reason === "insights"
        ? t("results.srPausedInsights")
        : reason === "kick"
          ? t("results.srPausedKick")
          : t("results.srPausedManual", { sec: remainingSec }),
    );
  };

  const clearResultsAutoAdvanceKickPauseReason = (): void => {
    if (resultsAutoAdvancePauseReason !== "kick") return;
    resultsAutoAdvancePauseReason = null;
    if (room && role === "host" && room.phase === "results") {
      mountedView?.results?.patch(room);
    }
  };

  const resumeResultsAutoAdvance = (): void => {
    if (!room || role !== "host" || room.phase !== "results" || !room.isPaused) return;
    if (!canAutoAdvanceFromResults(room)) return;

    const remainingMs = Math.max(0, room.roundRemainingMs);
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(room.settings);
    const totalMs = Math.max(1000, room.roundTotalDurationMs || autoAdvanceSec * 1000);

    room.isPaused = false;
    resultsAutoAdvancePauseReason = null;

    if (remainingMs <= 0) {
      advanceFromResults();
      return;
    }

    room.roundEndsAt = Date.now() + remainingMs;
    startSyncedPhaseTimer("results", remainingMs, totalMs, room.roundToken);
    syncResultsAutoAdvanceView(remainingMs, totalMs);
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    announcePolite(t("results.srResumed", { sec: remainingSec }));
  };

  const togglePauseResultsAutoAdvance = (): void => {
    if (!room || role !== "host" || room.phase !== "results") return;
    if (room.isPaused) {
      resumeResultsAutoAdvance();
    } else {
      pauseResultsAutoAdvance();
    }
  };

  const extendResultsAutoAdvance = (): void => {
    if (!room || role !== "host" || room.phase !== "results") return;
    if (!canAutoAdvanceFromResults(room)) return;
    if (room.roundTotalDurationMs <= 0 && phaseTimerInterval === null) return;

    const currentRemainingMs = computeCurrentRemainingMs();
    const nextRemainingMs = currentRemainingMs + RESULTS_AUTO_ADVANCE_EXTENSION_MS;
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(room.settings);
    const baseTotalMs =
      room.roundTotalDurationMs > 0 ? room.roundTotalDurationMs : autoAdvanceSec * 1000;
    const nextTotalMs = baseTotalMs + RESULTS_AUTO_ADVANCE_EXTENSION_MS;

    applyExtendedPhaseTimer("results", nextRemainingMs, nextTotalMs);
    syncResultsAutoAdvanceView(nextRemainingMs, nextTotalMs);
    const remainingSec = Math.max(0, Math.ceil(nextRemainingMs / 1000));
    announcePolite(t("results.srExtended10s", { sec: remainingSec }));
  };

  const maybeAdvanceInputRound = (): void => {
    if (!room) return;
    if (roomEngineLoader.get()?.areAllActiveSubmitted(room)) {
      void finalizeRound();
    } else if (areAllActiveHumansSubmitted(room)) {
      fastForwardPendingBots();
    }
  };

  const stopResultsAutoAdvanceIfIneligible = (targetRoom: RoomState): boolean => {
    if (
      !canAutoAdvanceFromResults(targetRoom) &&
      (phaseTimerInterval !== null || targetRoom.roundTotalDurationMs > 0 || targetRoom.isPaused)
    ) {
      stopResultsAutoAdvance();
      return true;
    }
    return false;
  };

  const syncHostAfterPlayerDeparture = (): void => {
    if (room && room.phase === "results" && stopResultsAutoAdvanceIfIneligible(room)) {
      return;
    }
    broadcastHostRoom();
    patchActiveRoomView();
    if (room && room.phase === "input" && !room.isPaused) {
      maybeAdvanceInputRound();
    }
  };

  const recordHostSubmission = (playerId: string, targetRound: number, rawGuess: string): void => {
    if (!room || role !== "host") return;
    if (
      room.phase !== "input" ||
      room.isFinalizingRound ||
      room.isPaused ||
      room.round !== targetRound ||
      computeCurrentRemainingMs() <= 0
    ) {
      return;
    }

    const player = getOwnRecordValue(room.players, playerId);
    if (!player || player.joinedMidRound) return;

    const roundSubs = room.submissions[targetRound] ?? {};

    const trimmed = String(rawGuess || "")
      .trim()
      .slice(0, 60);
    if (!trimmed) return;

    const normalizer = getActiveNormalizer();
    roundSubs[playerId] = {
      playerId,
      rawName: trimmed,
      normalizedName: normalizer.normalize(trimmed),
      submittedAt: Date.now(),
    };
    room.submissions[targetRound] = roundSubs;
    if (!room.submittedPlayerIds.includes(playerId)) {
      room.submittedPlayerIds = [...room.submittedPlayerIds, playerId];
    }
    pendingBotGuesses.delete(playerId);

    if (playerId === localPlayerId) {
      playCue("submit");
    }

    broadcastHostRoom();
    patchInputRoomView();

    maybeAdvanceInputRound();
  };

  const transitionRoomToResultsPhase = (targetRoom: RoomState): void => {
    targetRoom.isFinalizingRound = false;
    targetRoom.isPaused = false;
    targetRoom.roundRemainingMs = 0;
    targetRoom.roundTotalDurationMs = 0;
    targetRoom.roundEndsAt = null;
    resultsAutoAdvancePauseReason = null;
    targetRoom.phase = "results";
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
  };

  const finalizeRound = async (options?: {
    flushPendingBots?: boolean;
    allowRetry?: boolean;
  }): Promise<void> => {
    if (!room || role !== "host") return;
    if (room.isFinalizingRound) return;
    const canRetryFinalizing =
      room.phase === "finalizing" && (Boolean(room.scoringError) || Boolean(options?.allowRetry));
    if (room.phase !== "input" && !canRetryFinalizing) return;

    const shouldFlushBots = Boolean(options?.flushPendingBots) || pendingFlushBotsOnRetry;
    pendingFlushBotsOnRetry = shouldFlushBots;

    // Immediate mutex lock & phase transition BEFORE any await (fixes #6 P0-4!)
    room.isFinalizingRound = true;
    room.scoringError = null;
    room.isPaused = false;
    room.phase = "finalizing";
    room.roundRemainingMs = 0;
    room.roundEndsAt = null;
    roundExtensionsUsed = 0;
    const token = room.roundToken;
    const targetRound = room.round;
    const roomCode = room.code;
    const isStaleFinalizingRound = (): boolean =>
      isDisposed() ||
      !room ||
      role !== "host" ||
      room.code !== roomCode ||
      room.roundToken !== token ||
      room.round !== targetRound;

    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();
    broadcastHostRoom({ immediateStorage: true });
    patchInputRoomView();

    const activePlayers = Object.values(room.players).filter((p) => !p.joinedMidRound);

    let results: RoundResult[] = [];
    let scoringModForApply: typeof import("@/engine/scoring") | null = null;
    let failureStage: ScoringErrorKind = "db_load_failed";
    try {
      const dbPromise = ensureHostDb(resolveGameCountry(room.settings.country));
      const scoringPromise = scoringLoader.load();
      void scoringPromise.catch(() => {
        // benign-catch: handled when scoringPromise is awaited below
      });
      const activeDb = await dbPromise;
      if (isStaleFinalizingRound()) {
        return;
      }
      failureStage = "scoring_failed";
      const scoringMod = await scoringPromise;
      scoringModForApply = scoringMod;
      if (isStaleFinalizingRound()) {
        return;
      }
      if (shouldFlushBots) {
        flushPendingBotGuesses(activeDb, true);
      }
      const submissions = room.submissions[targetRound] ?? {};
      const roundMultiplier = resolveRoundMultiplier(
        { round: targetRound, settings: room.settings },
        { dailyChallenge: Boolean(activeDailyChallenge) },
      );
      results = await scoringMod.scoreRound(
        activePlayers,
        submissions,
        room.constraint,
        activeDb,
        getActiveCountry(activeDb),
        { multiplier: roundMultiplier },
      );
    } catch (err) {
      reportDiagnostic("ui.round_scoring", err, {
        level: "error",
        failureStage,
        country: resolveGameCountry(room.settings.country),
        phase: "room:finalizing",
        errorKind: classifyErrorKind(err),
      });
      if (isStaleFinalizingRound()) {
        return;
      }
      // Hold in `finalizing` with preserved submissions and broadcast synced error state for recovery
      room.phase = "finalizing";
      room.isFinalizingRound = false;
      room.scoringError = {
        kind: failureStage,
        message:
          failureStage === "db_load_failed"
            ? connectivity.isOffline()
              ? t("se.dbOffline")
              : t("se.db")
            : t("se.calc"),
        occurredAt: Date.now(),
      };
      broadcastHostRoom({ immediateStorage: true });
      mountedView?.input?.patchRoom(room);
      return;
    }

    // Post-await guard: ensure host did not exit, reset, or start another round mid-await
    if (isStaleFinalizingRound()) {
      return;
    }

    pendingFlushBotsOnRetry = false;
    room.scoringError = null;
    scoringModForApply?.applyRoundResultsToRoom(room, targetRound, results);
    transitionRoomToResultsPhase(room);
  };

  const retryFinalizeRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "finalizing" || room.isFinalizingRound || !room.scoringError) return;
    void finalizeRound({ allowRetry: true, flushPendingBots: pendingFlushBotsOnRetry });
  };

  const skipFailedRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "finalizing" || room.isFinalizingRound || !room.scoringError) return;

    const targetRound = room.round;
    pendingFlushBotsOnRetry = false;
    room.scoringError = null;
    const existingSkipped = room.skippedRounds ?? [];
    if (!existingSkipped.includes(targetRound)) {
      room.skippedRounds = [...existingSkipped, targetRound];
    }
    const scoringForSkip = scoringLoader.get();
    if (scoringForSkip) {
      scoringForSkip.applyRoundResultsToRoom(room, targetRound, []);
    } else {
      room.roundResults[targetRound] = [];
    }
    transitionRoomToResultsPhase(room);
  };

  const advanceFromResults = (): void => {
    if (!room || role !== "host" || room.phase !== "results") return;
    stopPhaseTimer();
    room.isPaused = false;
    room.roundEndsAt = null;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = 0;
    resultsAutoAdvancePauseReason = null;
    if (room.round >= room.settings.roundsCount) {
      const activeCountry = room.settings.country ?? DEFAULT_COUNTRY_CODE;
      const scoringMod = scoringLoader.get();
      const targetRoom = room;
      const resolveLocalPodiumStanding = (playerId: string) => {
        const soloPlayer = getOwnRecordValue(targetRoom.players, playerId);
        if (!soloPlayer || !scoringMod) return null;
        const standings = scoringMod.rankLeaderboard(
          Object.values(targetRoom.players),
          undefined,
          targetRoom.settings.country,
        );
        const soloEntry = standings.find((entry) => entry.player.id === playerId);
        return { soloPlayer, soloEntry, scoringMod };
      };
      if (activeDailyChallenge && localPlayerId) {
        const standing = resolveLocalPodiumStanding(localPlayerId);
        if (standing) {
          const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
          const rounds = activeScoring.extractDailyRoundOutcomes(
            room,
            localPlayerId,
            DAILY_ROUNDS_COUNT,
          );
          const roundDetails = activeScoring.extractDailyRoundDetails(
            room,
            localPlayerId,
            DAILY_ROUNDS_COUNT,
          );
          const todayDateKey = getDailyDateKey(undefined, activeCountry);
          const isPlayableDate =
            validateDailyDateKey(activeDailyChallenge.dateKey, undefined, activeCountry) ===
            "valid";
          const isArchive = activeDailyChallenge.dateKey !== todayDateKey;
          if (isPlayableDate) {
            const recorded = activeScoring.recordDailyChallengeResult(
              {
                dateKey: activeDailyChallenge.dateKey,
                puzzleNumber: activeDailyChallenge.puzzleNumber,
                score: soloPlayer.score,
                rank: soloEntry?.rank ?? 1,
                rounds,
                roundDetails,
              },
              undefined,
              activeCountry,
            );
            lastDailyPodiumInfo = {
              dateKey: activeDailyChallenge.dateKey,
              puzzleNumber: activeDailyChallenge.puzzleNumber,
              score: recorded.result.score,
              streak: isArchive ? 0 : getEffectiveDailyStreak(recorded.state, todayDateKey),
              bestStreak: recorded.state.bestStreak,
              rounds: recorded.result.rounds,
              challenger: activeDailyChallenge.challenger ?? null,
              isArchive,
              nextUnplayedDateKey: isArchive
                ? findNextUnplayedDailyDateKey(todayDateKey, recorded.state.history, {
                    excludeDateKey: activeDailyChallenge.dateKey,
                  })
                : null,
            };
          } else {
            const existingState = loadDailyChallengeState(undefined, activeCountry);
            lastDailyPodiumInfo = {
              dateKey: activeDailyChallenge.dateKey,
              puzzleNumber: activeDailyChallenge.puzzleNumber,
              score: soloPlayer.score,
              streak: 0,
              bestStreak: existingState.bestStreak,
              rounds,
              challenger: activeDailyChallenge.challenger ?? null,
              isArchive: true,
              nextUnplayedDateKey: findNextUnplayedDailyDateKey(
                todayDateKey,
                existingState.history,
                { excludeDateKey: activeDailyChallenge.dateKey },
              ),
            };
          }
        }
      } else if (isSoloSession && localPlayerId) {
        const standing = resolveLocalPodiumStanding(localPlayerId);
        if (standing) {
          const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
          const matchRarest = activeScoring.findPlayerRarestValidName(room, localPlayerId);
          lastSoloMatchRarest = matchRarest;
          lastSoloPodiumRecord = activeScoring.recordSoloGameResult(
            {
              won: soloEntry?.rank === 1,
              score: soloPlayer.score,
              rarestName: matchRarest,
            },
            undefined,
            activeCountry,
          );
        }
      }
      if (activeDailyChallenge) {
        clearDailyCheckpoint(activeCountry);
        hasPersistedSoloDailyCheckpoint = false;
        restoredCheckpointOutcomes = [];
      } else if (isSoloSession) {
        clearSoloCheckpoint();
        hasPersistedSoloDailyCheckpoint = false;
        restoredCheckpointOutcomes = [];
      }
      room.phase = "podium";
      room.roundRemainingMs = 0;
      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
      return;
    }
    startRound(room.round + 1);
  };

  const restartSameRoom = (): void => {
    if (!room || role !== "host") return;
    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();
    resultsAutoAdvanceStartedToken = -1;
    resultsRevealCompletedToken = -1;
    resultsAutoAdvancePauseReason = null;
    activeDailyChallenge = null;
    clearPodiumRecords();

    room.roundToken += 1;
    room.isFinalizingRound = false;
    room.scoringError = null;
    room.skippedRounds = [];
    room.isPaused = false;
    roundExtensionsUsed = 0;
    pendingFlushBotsOnRetry = false;
    room.phase = "lobby";
    room.round = 1;
    room.constraint = "none";
    room.usedConstraints = [];
    room.roundConstraints = {};
    room.submissions = {};
    room.submittedPlayerIds = [];
    room.roundResults = {};
    room.rarestOverall = null;
    room.mostCommonOverall = null;
    room.mostConsistentPlayer = null;
    room.totalDuplicateCollisions = 0;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = room.settings.roundDurationSec * 1000;
    room.roundEndsAt = null;
    room.phaseStartedAt = null;
    previousRanks = new Map();

    for (const [id, p] of Object.entries(room.players)) {
      if (!p.isHost && !p.isBot && !p.connected) {
        delete room.players[id];
        continue;
      }
      p.score = 0;
      p.streak = 0;
      p.validRounds = 0;
      p.firstPlaceCount = 0;
      p.bestRarityCount = null;
      p.joinedMidRound = false;
      p.ready = false;
    }

    if (room.spectators) {
      for (const [id, spec] of Object.entries(room.spectators)) {
        if (!spec.connected) {
          delete room.spectators[id];
        }
      }
    }

    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    showToast(isSoloSession ? t("app.readyNewGameSolo") : t("app.readyNewGameParty"));
  };

  /* ------------------------------------------------------------------------ */
  /* Host Room Setup, Host-Plays, Bots, Kick, Custom DB                       */
  /* ------------------------------------------------------------------------ */

  const hostPlayerIdFor = (code: string): string => `host_${code}`;

  const ensureHostPlayer = (targetRoom: RoomState, enabled: boolean, rawNick: string): void => {
    const hId = hostPlayerIdFor(targetRoom.code);
    targetRoom.settings.hostPlays = enabled;

    if (enabled) {
      const existing = getOwnRecordValue(targetRoom.players, hId);
      const desired = rawNick.trim().slice(0, 18) || getDefaultHostNickname();
      hostNickname = desired;
      const roomEngine = roomEngineLoader.get();
      const safeNick = roomEngine
        ? roomEngine.disambiguateNickname(desired, targetRoom.players, hId, getActiveUiLocale())
        : desired;
      targetRoom.players[hId] = existing
        ? {
            ...existing,
            nickname: safeNick,
            avatarEmoji: existing.avatarEmoji ?? shell.getPreferredAvatar().emoji,
            avatarColor: existing.avatarColor ?? shell.getPreferredAvatar().color,
            connected: true,
            isHost: true,
          }
        : {
            id: hId,
            nickname: safeNick,
            score: 0,
            isBot: false,
            isHost: true,
            avatarEmoji: shell.getPreferredAvatar().emoji,
            avatarColor: shell.getPreferredAvatar().color,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
      localPlayerId = hId;
    } else {
      delete targetRoom.players[hId];
      localPlayerId = null;
    }
  };

  const addBotsToRoom = (count: number): void => {
    if (!room || role !== "host") return;
    const applyAddBots = (botsMod: typeof import("@/engine/bots")): void => {
      if (!room || role !== "host") return;
      let added = 0;
      let hitRoomCap = false;
      for (let i = 0; i < count; i += 1) {
        const botCount = Object.values(room.players).filter((p) => p.isBot).length;
        if (botCount >= 6) break;
        if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
          hitRoomCap = true;
          break;
        }
        const bot = botsMod.createBotPlayer(
          room.players,
          room.settings.botDifficulty,
          false,
          room.settings.country,
          getActiveUiLocale(),
        );
        if (!bot) break;
        room.players[bot.id] = bot;
        added += 1;
      }
      if (added > 0) {
        playCue("join");
        broadcastHostRoom();
        mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
      } else if (hitRoomCap) {
        showToast(t("app.roomFullMax", { max: MAX_PLAYERS_PER_ROOM }));
      } else {
        showToast(isSoloSession ? t("app.maxBotsSolo") : t("app.maxBotsParty"));
      }
    };
    const syncBots = botsLoader.get();
    if (syncBots) {
      applyAddBots(syncBots);
      return;
    }
    const targetRoomCode = room.code;
    void botsLoader
      .load()
      .then((botsMod) => {
        if (isDisposed() || !room || role !== "host" || room.code !== targetRoomCode) return;
        applyAddBots(botsMod);
      })
      .catch((err) => {
        reportDiagnostic("ui.bots_load", err, {
          failureStage: "bots_load",
          errorKind: classifyErrorKind(err),
        });
        if (isDisposed() || !room || role !== "host" || room.code !== targetRoomCode) return;
        showToast(t("app.botsLoadErr"));
      });
  };

  const unblockPlayerFromRoom = (playerId: string): boolean => {
    if (!room || role !== "host") return false;
    pruneKickBlocklist();
    const entry = blockedPlayers.get(playerId);
    const hadId = blockedPlayerIds.delete(playerId);
    blockedPlayers.delete(playerId);
    if (entry?.normalizedNickname) {
      const stillBlockedByOther = Array.from(blockedPlayers.values()).some(
        (other) => other.normalizedNickname === entry.normalizedNickname,
      );
      if (!stillBlockedByOther) {
        blockedNicknames.delete(entry.normalizedNickname);
      }
    }
    if (!entry && !hadId) {
      dismissActiveKickUnblockToast(playerId);
      syncBlockedPlayersChrome();
      return false;
    }
    dismissActiveKickUnblockToast(playerId);
    syncBlockedPlayersChrome();
    const label = entry?.nickname ?? t("app.defaultKickedLabel");
    showToast(t("app.playerUnblocked", { name: label }));
    return true;
  };

  const unblockAllPlayersFromRoom = (): void => {
    if (!room || role !== "host") return;
    pruneKickBlocklist();
    const count = blockedPlayers.size;
    clearKickBlocklist();
    syncBlockedPlayersChrome();
    if (count > 0) {
      showToast(count === 1 ? t("app.singleBlockCleared") : t("app.allBlocksCleared", { count }));
    }
  };

  const toggleRoomLock = (): void => {
    if (!room || role !== "host" || isSoloSession) return;
    const nextLocked = !room.isLocked;
    room.isLocked = nextLocked;
    let clearedActiveBlocks = false;
    if (!nextLocked) {
      pruneKickBlocklist();
      clearedActiveBlocks =
        blockedPlayers.size > 0 || blockedPlayerIds.size > 0 || blockedNicknames.size > 0;
      clearKickBlocklist();
    }
    broadcastHostRoom({ immediateStorage: true });
    syncHeaderChrome();
    patchActiveRoomView();
    activeInviteModal?.updateLockState(nextLocked);
    showToast(
      nextLocked
        ? t("app.roomLockedToast")
        : clearedActiveBlocks
          ? t("app.roomUnlockedWithBlocks")
          : t("app.roomUnlockedToast"),
    );
  };

  const toggleAllowSpectators = (): void => {
    if (!room || role !== "host" || isSoloSession) return;
    const nextAllowed = room.settings.allowSpectators === false;
    room.settings = { ...room.settings, allowSpectators: nextAllowed };
    broadcastHostRoom({ immediateStorage: true });
    patchActiveRoomView();
    activeInviteModal?.updateSpectatorsAllowed(nextAllowed);
    showToast(nextAllowed ? t("app.spectatorsEnabled") : t("app.spectatorsDisabled"));
  };

  const toggleHideRoomCode = (): void => {
    hideRoomCode = !hideRoomCode;
    saveHideRoomCodePreference(hideRoomCode);
    if (hideRoomCode) {
      updateUrlRoomParam(null);
    } else if (room && !isSoloSession && role !== "host") {
      updateUrlRoomParam(room.code);
    }
    syncRoomHeaderChrome();
    mountedView?.lobby?.setHideRoomCode?.(hideRoomCode);
    activeInviteModal?.updateHideRoomCode(hideRoomCode);
  };

  const kickPlayerFromRoom = (playerId: string): void => {
    if (!room || role !== "host") return;
    if (isSoloSession && room.phase !== "lobby") return;
    const target = getOwnRecordValue(room.players, playerId);
    if (!target || target.isHost) return;

    delete room.players[playerId];
    pendingBotGuesses.delete(playerId);
    guestUiLocales.delete(playerId);
    const roundSubs = room.submissions[room.round];
    if (roundSubs) {
      delete roundSubs[playerId];
    }
    room.submittedPlayerIds = room.submittedPlayerIds.filter((id) => id !== playerId);

    if (!target.isBot) {
      blockKickedPlayer(target);
      hostTransport?.kickPeer(playerId, t("wk.host"), "HOST_KICKED");
    }

    if (room.phase === "results") {
      if (!stopResultsAutoAdvanceIfIneligible(room)) {
        broadcastHostRoom();
        if (resultsAutoAdvancePauseReason === "kick") {
          clearResultsAutoAdvanceKickPauseReason();
        } else {
          mountedView?.results?.patch(room);
        }
      }
    } else {
      broadcastHostRoom();
      if (room.phase === "lobby") {
        mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus(), getActiveBlockedPlayers());
      } else if (room.phase === "input") {
        mountedView?.input?.patchRoom(room);
        if (!room.isPaused) {
          maybeAdvanceInputRound();
        }
      } else if (room.phase === "podium") {
        mountedView?.podium?.patch(room);
      }
    }
    if (isSoloSession) {
      showToast(t("app.playerRemovedGame", { name: target.nickname }));
    } else if (target.isBot) {
      showToast(t("app.playerRemovedRoom", { name: target.nickname }));
    } else {
      syncBlockedPlayersChrome();
      showToast(t("app.playerRemovedBlocked", { name: target.nickname }), {
        persistAcrossNav: true,
        tag: getKickUnblockToastTag(target.id),
        action: {
          label: t("app.unblock"),
          ariaLabel: t("app.unblockAria", { name: target.nickname }),
          onClick: () => {
            unblockPlayerFromRoom(target.id);
          },
        },
      });
    }
  };

  const isRelayFailoverActive = (): boolean =>
    Boolean(role === "host" && !isSoloSession && hostTransport?.isRelayActive);

  const hasConnectedHumanGuests = (): boolean => {
    if (!room) return false;
    return Object.values(room.players).some((p) => !p.isHost && !p.isBot && p.connected);
  };

  const handleHostSuperseded = (): void => {
    if (isDisposed() || role !== "host" || isSoloSession) return;
    clearHostSessionAndCancel();
    leaveToHome();
    showToast(t("app.hostSupersededToast"));
  };

  const handleManualHostTransfer = (targetPlayerId: string): void => {
    if (isDisposed() || role !== "host" || isSoloSession || !room || !hostTransport?.transferHost) {
      return;
    }
    const target = getOwnRecordValue(room.players, targetPlayerId);
    if (!target || target.isHost || target.isBot || !target.connected) {
      return;
    }
    const roomCode = room.code;
    const wasPlaying = Boolean(room.settings.hostPlays);
    const rejoinNick = (hostNickname || shell.getPreferredNickname() || getDefaultHostNickname())
      .trim()
      .slice(0, 18);
    const rejoinAvatar: PlayerAvatar = { ...shell.getPreferredAvatar() };

    void hostTransport.transferHost(targetPlayerId).then((ok) => {
      if (isDisposed()) return;
      if (!ok) {
        showToast(t("app.hostTransferFailed"));
        return;
      }
      clearHostSessionAndCancel();
      showToast(t("app.hostTransferStarted", { nickname: target.nickname }));
      teardownTransports();
      room = null;
      joinExistingRoom(roomCode, rejoinNick, rejoinAvatar, {
        asSpectator: !wasPlaying,
      });
    });
  };

  const handleHostPromotion = (promotion: HostPromotionPayload): void => {
    if (isDisposed() || screen !== "room" || (role !== "player" && role !== "spectator")) {
      return;
    }
    const bridgeMod = hostTransportBridgeLoader.get();
    if (!bridgeMod) return;
    const hydrated = bridgeMod.hydratePromotedRoomState(promotion, room);
    if (!hydrated) return;

    clearJoinTimeout();
    clearSeatClaimTimeout();
    setReconnectOverlayVisible(false);

    if (clientTransport) {
      clientTransport.dispose();
      clientTransport = null;
    }
    clearPlayerSession();
    clearKickBlocklist();

    const promotedRoom = hydrated.room;
    role = "host";
    room = promotedRoom;
    localPlayerId = promotion.promotedPlayerId;
    hostNickname = hydrated.promotedNickname;
    isSoloSession = false;
    activeDailyChallenge = null;
    resetHostSessionTransientState();
    peerStatus = "connecting";
    previousRanks = buildRankMap(promotedRoom);

    void ensureHostDb(promotedRoom.settings.country).catch((err) => {
      reportDiagnostic("ui.db_preload", err, {
        failureStage: "host_promotion",
        country: promotedRoom.settings.country,
        action: "host_promotion",
        errorKind: classifyErrorKind(err),
      });
    });

    roomEngineLoader.prefetch();
    constraintsLoader.prefetch();
    scoringLoader.prefetch();
    hostStatusBannerLoader.prefetch();
    reactionsLoader.prefetch();

    startDeferredHostTransport((transport) => {
      transport.start(promotedRoom.code, promotion.hostToken, hydrated.relayPlayerSenders);
    });

    if (promotedRoom.phase === "finalizing") {
      promotedRoom.isFinalizingRound = false;
      promotedRoom.scoringError = null;
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = 0;
      roundExtensionsUsed = 0;
      pendingFlushBotsOnRetry = false;
      syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      void finalizeRound({ allowRetry: true });
      return;
    }

    if (promotedRoom.phase === "countdown") {
      const totalMs = Math.max(1, promotedRoom.settings.countdownSec) * 1000;
      const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(promotedRoom));
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      roundExtensionsUsed = 0;
      broadcastHostRoom({ immediateStorage: true });
      syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0) {
        beginInputPhase(promotedRoom.roundToken);
      } else {
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, promotedRoom.roundToken);
      }
      return;
    }

    if (promotedRoom.phase === "input") {
      const baseDurationMs = promotedRoom.settings.roundDurationSec * 1000;
      const totalMs =
        promotedRoom.roundTotalDurationMs > 0 ? promotedRoom.roundTotalDurationMs : baseDurationMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      roundExtensionsUsed = Math.max(
        0,
        Math.min(
          MAX_ROUND_EXTENSIONS,
          Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
        ),
      );
      if (promotedRoom.isPaused) {
        const remainingMs = Math.max(0, Math.min(totalMs, promotedRoom.roundRemainingMs));
        promotedRoom.roundRemainingMs = remainingMs;
        promotedRoom.roundEndsAt = null;
        broadcastHostRoom({ immediateStorage: true });
        syncHeaderChrome();
        syncScreenView();
        mountedView?.input?.updateTimer(remainingMs, totalMs);
        showToast(t("app.hostPromotedSelf"));
        const botWindowSec = Math.max(2, Math.ceil(remainingMs / 1000));
        scheduleBotSubmissions(promotedRoom.roundToken, botWindowSec);
        return;
      }
      const remainingMs = Math.max(0, Math.min(totalMs, computeSyncedRemainingMs(promotedRoom)));
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      broadcastHostRoom({ immediateStorage: true });
      syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0 || isAllActiveSubmitted(promotedRoom)) {
        void finalizeRound({ allowRetry: true });
      } else {
        startSyncedPhaseTimer("input", remainingMs, totalMs, promotedRoom.roundToken);
        const botWindowSec = Math.min(
          Math.ceil(totalMs / 1000),
          Math.max(2, Math.ceil(remainingMs / 1000)),
        );
        scheduleBotSubmissions(promotedRoom.roundToken, botWindowSec);
      }
      return;
    }

    broadcastHostRoom({ immediateStorage: true });
    syncHeaderChrome();
    syncScreenView();
    showToast(t("app.hostPromotedSelf"));
  };

  const createAppHostTransportContext =
    (): import("./hostTransportBridge").AppHostTransportContext => ({
      isDisposed: () => isDisposed(),
      getRoom: () => room,
      getRole: () => role,
      isSoloSession: () => isSoloSession,
      getHostBatchDepth: () => hostBatchDepth,
      setHostBatchDepth: (depth) => {
        hostBatchDepth = depth;
      },
      consumeHostBatchFlags: () => {
        const flags = {
          shouldPersistImmediately: hostBatchPendingImmediateStorage,
          shouldScheduleStorage: hostBatchPendingScheduledStorage,
          shouldPatchView: hostBatchPendingViewPatch,
        };
        resetHostBatchPending();
        return flags;
      },
      persistHostSessionNow,
      scheduleHostStorageSave,
      applyActiveRoomViewPatch,
      getPeerStatus: () => peerStatus,
      setPeerStatus: (status) => {
        peerStatus = status;
      },
      getHostHadConnectionDrop: () => hostHadConnectionDrop,
      setHostHadConnectionDrop: (dropped) => {
        hostHadConnectionDrop = dropped;
      },
      isHostAlertStatus,
      showToast,
      syncHeaderChrome,
      syncHostStatusBanner,
      patchLobbyView: (activeRoom) => {
        mountedView?.lobby?.patch(
          activeRoom,
          getEffectiveRoomPeerStatus(),
          undefined,
          isRelayFailoverActive(),
        );
      },
      hostPlayerIdFor,
      setLocalPlayerId: (id) => {
        localPlayerId = id;
      },
      broadcastHostRoom,
      patchActiveRoomView,
      localizeJoinRejectCode,
      isPlayerBlockedFromRoom,
      getDefaultSpectatorNickname,
      getActiveUiLocale,
      getGuestLocale: (playerId) => guestUiLocales.get(playerId),
      setGuestLocale: (playerId, locale) => {
        guestUiLocales.set(playerId, locale);
      },
      deleteGuestLocale: (playerId) => {
        guestUiLocales.delete(playerId);
      },
      playCue,
      recordHostSubmission,
      dispatchHostReactionBurst,
      syncHostAfterPlayerDeparture,
      onHostSuperseded: () => {
        handleHostSuperseded();
      },
    });

  const startDeferredHostTransport = (startTransport: (transport: HostTransport) => void): void => {
    const transportGen = ++transportGeneration;
    const finishStart = (
      transportMod: typeof import("@/network/hostTransport"),
      bridgeMod: typeof import("./hostTransportBridge"),
      isAsync: boolean,
    ): void => {
      if (
        isDisposed() ||
        transportGen !== transportGeneration ||
        screen !== "room" ||
        role !== "host" ||
        !room ||
        isSoloSession
      ) {
        return;
      }
      const transport = bridgeMod.createAppHostTransportWithBridge(
        transportMod.createHostTransport,
        createAppHostTransportContext(),
      );
      hostTransport = transport;
      startTransport(transport);
      if (isAsync) {
        broadcastHostRoom({ immediateStorage: true });
      }
    };

    const handleLoadError = (err: unknown): void => {
      reportDiagnostic("ui.transport_import", err, {
        level: "error",
        failureStage: "host_transport_import",
        transportMode: "host",
        errorKind: classifyErrorKind(err),
      });
      if (
        isDisposed() ||
        transportGen !== transportGeneration ||
        screen !== "room" ||
        role !== "host"
      ) {
        return;
      }
      peerStatus = "offline";
      syncHostStatusBanner();
      if (room) {
        mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
      }
      showToast(t("app.transportLoadErr"));
    };

    const cachedTransport = hostTransportLoader.get();
    const cachedBridge = hostTransportBridgeLoader.get();
    if (cachedTransport && cachedBridge) {
      finishStart(cachedTransport, cachedBridge, false);
      return;
    }

    prefetchPeerConstructor();
    void Promise.all([hostTransportLoader.load(), hostTransportBridgeLoader.load()])
      .then(([transportMod, bridgeMod]) => {
        finishStart(transportMod, bridgeMod, true);
      })
      .catch(handleLoadError);
  };

  const notifyExistingScreenRecoveryError = (recoveryKey: string): boolean => {
    if (mountedView?.key !== recoveryKey || !mountedView.recovery) {
      return false;
    }
    mountedView.recovery.setBusy(false);
    mountedView.recovery.resetAnnouncement();
    mountedView.recovery.announceError();
    showToast(t("app.screenLoadErr"));
    return true;
  };

  const clearPodiumRecords = (): void => {
    lastDailyPodiumInfo = null;
    lastSoloPodiumRecord = null;
    lastSoloMatchRarest = null;
  };

  const buildRankMap = (targetRoom: RoomState): Map<string, number> => {
    const scoring = scoringLoader.get();
    if (!scoring) return new Map();
    return new Map(
      scoring
        .rankLeaderboard(Object.values(targetRoom.players), undefined, targetRoom.settings.country)
        .map((e) => [e.player.id, e.rank]),
    );
  };

  const resetHostSessionTransientState = (): void => {
    clearPodiumRecords();
    hostDisconnected = false;
    hostHadConnectionDrop = false;
    pendingPlayerSubmitRound = null;
    submittedSoundRound = -1;
  };

  const setHomeJoinError = (error: HomeErrorDescriptor, field: HomeJoinErrorField): string => {
    shell.setHomeJoinState({
      isJoining: false,
      error,
      errorField: field,
      canSpectate: false,
      spectatorCount: 0,
    });
    const errorMessage = resolveHomeErrorMessage(error);
    shell.updateHomeJoinStatus(false, errorMessage, field);
    return errorMessage;
  };

  const relocalizeHostBots = (
    country: GameCountry,
    onAsyncApplied: () => void,
    failureStage: "country_relocalize" | "locale_relocalize",
  ): boolean => {
    if (!room) return false;
    const syncBots = botsLoader.get();
    if (syncBots) {
      room.players = syncBots.relocalizeBotsForCountry(room.players, country, getActiveUiLocale());
      return true;
    }
    if (Object.values(room.players).some((p) => p.isBot)) {
      const targetRoomCode = room.code;
      void botsLoader
        .load()
        .then((botsMod) => {
          if (isDisposed() || !room || role !== "host" || room.code !== targetRoomCode) {
            return;
          }
          if (!Object.values(room.players).some((p) => p.isBot)) {
            return;
          }
          room.players = botsMod.relocalizeBotsForCountry(
            room.players,
            room.settings.country,
            getActiveUiLocale(),
          );
          if (failureStage === "locale_relocalize") {
            syncStoredPlayerNicknames(room);
          }
          broadcastHostRoom();
          onAsyncApplied();
        })
        .catch((err) => {
          reportDiagnostic("ui.bots_load", err, {
            failureStage,
            ...(failureStage === "country_relocalize" ? { country } : {}),
            errorKind: classifyErrorKind(err),
          });
          if (isDisposed() || !room || role !== "host" || room.code !== targetRoomCode) {
            return;
          }
          showToast(t("app.botsLoadErr"));
        });
    }
    return false;
  };

  const patchCurrentPlayerSession = (
    patch: Partial<
      Pick<
        NonNullable<ReturnType<typeof loadPlayerSession>>,
        "avatarEmoji" | "avatarColor" | "nickname"
      >
    >,
  ): void => {
    if (!room) return;
    const currentSession = loadPlayerSession();
    if (currentSession && sanitizeRoomCode(currentSession.roomCode) === room.code) {
      savePlayerSession({
        ...currentSession,
        ...patch,
        savedAt: Date.now(),
      });
    }
  };

  const showSessionLoadRecovery = (recoveryKey: string, onRetry: () => void): void => {
    if (notifyExistingScreenRecoveryError(recoveryKey)) {
      return;
    }
    const hadPreviousView = mountedView !== null || shell.hasMountedHomeView();
    const recoveryView = createScreenRecoveryCard({
      onRetry: () => {
        if (isDisposed()) return;
        recoveryView.setBusy(true);
        onRetry();
      },
      onReturnHome: () => {
        sound.unlock();
        leaveToHome();
      },
      onReloadPage: () => {
        reloadPage();
      },
    });
    unmountCurrentView();
    screenMount.replaceChildren(recoveryView.element);
    mountedView = {
      key: recoveryKey,
      screen: "room",
      phase: "lobby",
      round: 0,
      recovery: recoveryView,
    };
    resetWindowScroll();
    focusMountedScreen(hadPreviousView);
    recoveryView.announceError();
    showToast(t("app.screenLoadErr"));
  };

  const blockOfflinePartyAction = (): boolean => {
    if (!connectivity.isOffline()) return false;
    sound.unlock();
    shell.setHomeOffline(true);
    showToast(t("offP"));
    return true;
  };

  const createHostSession = (options: {
    soloMode: boolean;
    initialNickname?: string;
    dailyChallenge?: {
      dateKey: string;
      puzzleNumber: number;
      country?: GameCountry;
      challenger?: DailyChallengeDeepLink | null;
    };
    preserveFromSolo?: {
      settings: GameSettings;
      nickname: string;
    };
    initialCustomPreset?: RulePresetDeepLink | null;
  }): void => {
    if (!options.soloMode && blockOfflinePartyAction()) return;
    sound.unlock();
    teardownTransports();
    clearKickBlocklist();
    shell.prefetchDeferredEnglishIfNeeded();

    const finishCreateHostSession = (
      roomEngineMod: typeof import("@/engine/room"),
      dailyEngineMod: typeof import("@/engine/daily") | null,
    ): void => {
      const code = roomEngineMod.generateRoomCode();
      const preserved = !options.soloMode ? options.preserveFromSolo : undefined;
      const currentPendingPreset = shell.getPendingRulePreset();
      const presetToApply =
        options.initialCustomPreset ??
        (!options.soloMode &&
        !options.dailyChallenge &&
        !preserved &&
        currentPendingPreset &&
        currentPendingPreset.country === shell.getSelectedHomeCountry()
          ? currentPendingPreset
          : null);
      const sessionCountry: GameCountry = preserved
        ? resolveGameCountry(preserved.settings.country)
        : resolveGameCountry(
            options.dailyChallenge?.country ??
              presetToApply?.country ??
              shell.getSelectedHomeCountry(),
          );

      // Begin loading the active country's names dataset in parallel
      void ensureHostDb(sessionCountry).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_start",
          country: sessionCountry,
          errorKind: classifyErrorKind(err),
        });
        if (!isDisposed() && screen === "room" && role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });

      const savedHostSettings =
        !options.dailyChallenge && !preserved ? loadHostSettings(sessionCountry) : null;

      if (presetToApply) {
        activeLobbyPresetName = presetToApply.name ?? "";
        shell.clearPendingRulePreset();
      } else {
        activeLobbyPresetName = "";
      }

      const initialSettings: Partial<GameSettings> = options.dailyChallenge
        ? {
            country: sessionCountry,
            hostPlays: true,
            roundsCount: DAILY_ROUNDS_COUNT,
            roundDurationSec: 30,
            constraintMode: "classic",
            botDifficulty: "medium",
            finalRoundMultiplier: false,
          }
        : preserved
          ? {
              ...preserved.settings,
              country: sessionCountry,
              customConstraintPool: preserved.settings.customConstraintPool
                ? [...preserved.settings.customConstraintPool]
                : undefined,
              hostPlays: true,
            }
          : {
              ...savedHostSettings,
              country: sessionCountry,
              hostPlays: options.soloMode ? true : (savedHostSettings?.hostPlays ?? false),
              botDifficulty: savedHostSettings?.botDifficulty ?? "medium",
              ...(presetToApply
                ? {
                    constraintMode: "custom" as const,
                    customConstraintPool: [...presetToApply.ruleIds],
                    customConstraintId: presetToApply.ruleIds[0] ?? "none",
                  }
                : {}),
            };
      const newRoom = roomEngineMod.createRoomState(code, initialSettings);

      role = "host";
      room = newRoom;
      screen = "room";
      isSoloSession = options.soloMode;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      if (!options.soloMode) {
        hostStatusBannerLoader.prefetch();
        reactionsLoader.prefetch();
      }
      const newRoomCountry = newRoom.settings.country ?? DEFAULT_COUNTRY_CODE;
      activeDailyChallenge =
        options.dailyChallenge && dailyEngineMod
          ? {
              dateKey: options.dailyChallenge.dateKey,
              puzzleNumber: options.dailyChallenge.puzzleNumber,
              constraints: dailyEngineMod.generateDailyConstraints(
                options.dailyChallenge.dateKey,
                newRoomCountry,
              ),
              challenger: options.dailyChallenge.challenger ?? null,
            }
          : null;
      hasPersistedSoloDailyCheckpoint = false;
      restoredCheckpointOutcomes = [];
      resetHostSessionTransientState();
      peerStatus = options.soloMode ? "offline" : "connecting";
      previousRanks = new Map();

      if (options.soloMode) {
        const providedNick =
          typeof options.initialNickname === "string"
            ? options.initialNickname.trim().slice(0, 18)
            : "";
        const savedProfileNick = loadPlayerProfile().nickname;
        const effectiveSavedNick = providedNick || savedProfileNick || "";
        if (providedNick) {
          shell.setPreferredNickname(providedNick);
          savePlayerProfile({ nickname: providedNick });
        }
        soloNicknameInputValue = effectiveSavedNick;
        const nick = effectiveSavedNick || t("app.defaultPlayerNick");
        ensureHostPlayer(newRoom, true, nick);
        const populateSoloBots = (botsMod: typeof import("@/engine/bots")): void => {
          for (let i = 0; i < 3; i += 1) {
            const bot = botsMod.createBotPlayer(
              newRoom.players,
              newRoom.settings.botDifficulty,
              false,
              newRoom.settings.country,
              getActiveUiLocale(),
            );
            if (bot) {
              newRoom.players[bot.id] = bot;
            }
          }
        };
        const syncBots = botsLoader.get();
        if (syncBots) {
          populateSoloBots(syncBots);
          if (activeDailyChallenge) {
            startRound();
          } else {
            syncScreenView();
          }
        } else {
          const targetRoomCode = newRoom.code;
          if (!activeDailyChallenge) {
            syncScreenView();
          }
          void botsLoader
            .load()
            .then((botsMod) => {
              if (isDisposed() || !room || role !== "host" || room.code !== targetRoomCode) return;
              populateSoloBots(botsMod);
              if (activeDailyChallenge) {
                startRound();
              } else {
                mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
              }
            })
            .catch((err) => {
              reportDiagnostic("ui.bots_load", err, {
                failureStage: "solo_bots_load",
                errorKind: classifyErrorKind(err),
              });
              if (isDisposed() || !room || role !== "host" || room.code !== targetRoomCode) return;
              if (activeDailyChallenge) {
                leaveToHome();
              }
              showToast(t("app.botsLoadErr"));
            });
        }
        return;
      }

      if (preserved) {
        const preservedNick = preserved.nickname.trim().slice(0, 18) || getDefaultHostNickname();
        ensureHostPlayer(newRoom, true, preservedNick);
      } else if (newRoom.settings.hostPlays) {
        const persistedHostNick =
          shell.getPreferredNickname().trim().slice(0, 18) || getDefaultHostNickname();
        ensureHostPlayer(newRoom, true, persistedHostNick);
      } else {
        localPlayerId = null;
        hostNickname = getDefaultHostNickname();
      }

      lobbyScreenLoader.prefetch();
      startDeferredHostTransport((transport) => {
        transport.start(newRoom.code);
      });

      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
      if (preserved) {
        showToast(t("app.partyOpened"));
      }
    };

    const resolveInitialSessionCountry = (): GameCountry => {
      const preserved = !options.soloMode ? options.preserveFromSolo : undefined;
      const currentPendingPreset = shell.getPendingRulePreset();
      const presetToApply =
        options.initialCustomPreset ??
        (!options.soloMode &&
        !options.dailyChallenge &&
        !preserved &&
        currentPendingPreset &&
        currentPendingPreset.country === shell.getSelectedHomeCountry()
          ? currentPendingPreset
          : null);
      return preserved
        ? resolveGameCountry(preserved.settings.country)
        : resolveGameCountry(
            options.dailyChallenge?.country ??
              presetToApply?.country ??
              shell.getSelectedHomeCountry(),
          );
    };

    const proceedCreateHostSession = (): void => {
      const syncRoomEngine = roomEngineLoader.get();
      const syncConstraints = constraintsLoader.get();
      const syncDailyEngine = options.dailyChallenge ? dailyEngineLoader.get() : null;
      if (syncRoomEngine && syncConstraints && (!options.dailyChallenge || syncDailyEngine)) {
        finishCreateHostSession(syncRoomEngine, syncDailyEngine);
        return;
      }

      const sessionGen = ++hostSessionGeneration;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      if (!options.dailyChallenge) {
        lobbyScreenLoader.prefetch();
      }
      if (!options.soloMode) {
        hostTransportLoader.prefetch();
        hostTransportBridgeLoader.prefetch();
        prefetchPeerConstructor();
      }
      void ensureHostDb(initialSessionCountry).catch(() => {
        // benign-catch: best-effort Hop 1 DB preload; finishCreateHostSession attaches diagnostics & toast
      });
      void Promise.all([
        roomEngineLoader.load(),
        constraintsLoader.load(),
        options.dailyChallenge ? dailyEngineLoader.load() : Promise.resolve(null),
      ]).then(
        ([roomEngineMod, _constraintsMod, dailyEngineMod]) => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          finishCreateHostSession(roomEngineMod, dailyEngineMod);
        },
        () => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          showSessionLoadRecovery("recovery:session:create", () => {
            createHostSession(options);
          });
        },
      );
    };

    const initialSessionCountry = resolveInitialSessionCountry();
    if (options.soloMode && connectivity.isOffline() && getSyncDb(initialSessionCountry) === null) {
      const sessionGen = ++hostSessionGeneration;
      void ensureHostDb(initialSessionCountry).then(
        () => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          proceedCreateHostSession();
        },
        (err) => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_startup_guard",
            country: initialSessionCountry,
            errorKind: classifyErrorKind(err),
          });
          if (screen !== "home" || room !== null) {
            leaveToHome();
          }
          const msg = getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    proceedCreateHostSession();
  };

  const resumeHostSession = (saved: SavedHostSession): void => {
    if (blockOfflinePartyAction()) return;
    sound.unlock();
    teardownTransports();

    const finishResumeHostSession = (): void => {
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;
      const restoredRoom = roomEngine.cloneSavedHostRoomForResume(saved.room);
      // Begin loading the restored room's country dataset in parallel
      void ensureHostDb(restoredRoom.settings.country).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_restore",
          country: restoredRoom.settings.country,
          errorKind: classifyErrorKind(err),
        });
        if (!isDisposed() && screen === "room" && role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });
      clearKickBlocklist();

      role = "host";
      room = restoredRoom;
      screen = "room";
      isSoloSession = false;
      activeDailyChallenge = null;
      hasPersistedSoloDailyCheckpoint = false;
      restoredCheckpointOutcomes = [];
      resetHostSessionTransientState();
      peerStatus = "connecting";
      hostNickname = saved.hostNickname || getDefaultHostNickname();
      if (restoredRoom.settings.hostPlays) {
        const defaultHostId = hostPlayerIdFor(restoredRoom.code);
        if (saved.localPlayerId && getOwnRecordValue(restoredRoom.players, saved.localPlayerId)) {
          localPlayerId = saved.localPlayerId;
        } else if (getOwnRecordValue(restoredRoom.players, defaultHostId)) {
          localPlayerId = defaultHostId;
        } else {
          localPlayerId = saved.localPlayerId;
        }
      } else {
        localPlayerId = null;
      }

      scoringLoader.prefetch();
      hostStatusBannerLoader.prefetch();
      reactionsLoader.prefetch();
      previousRanks = buildRankMap(restoredRoom);

      startDeferredHostTransport((transport) => {
        transport.start(
          restoredRoom.code,
          saved.relayHostToken,
          saved.relayPlayerSenders,
          saved.playerReconnectTokens,
        );
      });

      if (restoredRoom.phase === "finalizing") {
        restoredRoom.isFinalizingRound = false;
        restoredRoom.scoringError = null;
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = 0;
        roundExtensionsUsed = 0;
        pendingFlushBotsOnRetry = false;
        syncScreenView();
        void finalizeRound({ allowRetry: true });
        return;
      }

      if (restoredRoom.phase === "countdown") {
        const totalMs = Math.max(1, restoredRoom.settings.countdownSec) * 1000;
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(restoredRoom));
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        roundExtensionsUsed = 0;
        broadcastHostRoom({ immediateStorage: true });
        syncScreenView();
        if (remainingMs <= 0) {
          beginInputPhase(restoredRoom.roundToken);
        } else {
          startSyncedPhaseTimer("countdown", remainingMs, totalMs, restoredRoom.roundToken);
        }
        return;
      }

      if (restoredRoom.phase === "input") {
        const baseDurationMs = restoredRoom.settings.roundDurationSec * 1000;
        const totalMs =
          restoredRoom.roundTotalDurationMs > 0
            ? restoredRoom.roundTotalDurationMs
            : baseDurationMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        roundExtensionsUsed = Math.max(
          0,
          Math.min(
            MAX_ROUND_EXTENSIONS,
            Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
          ),
        );
        if (restoredRoom.isPaused) {
          const remainingMs = Math.max(0, Math.min(totalMs, restoredRoom.roundRemainingMs));
          restoredRoom.roundRemainingMs = remainingMs;
          restoredRoom.roundEndsAt = null;
          broadcastHostRoom({ immediateStorage: true });
          syncScreenView();
          mountedView?.input?.updateTimer(remainingMs, totalMs);
          const botWindowSec = Math.max(2, Math.ceil(remainingMs / 1000));
          scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
          return;
        }
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(restoredRoom));
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        broadcastHostRoom({ immediateStorage: true });
        syncScreenView();
        mountedView?.input?.focusInput();
        if (remainingMs <= 0) {
          void finalizeRound();
        } else {
          startSyncedPhaseTimer("input", remainingMs, totalMs, restoredRoom.roundToken);
          const botWindowSec = Math.min(
            Math.ceil(totalMs / 1000),
            Math.max(2, Math.ceil(remainingMs / 1000)),
          );
          scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
        }
        return;
      }

      roundExtensionsUsed = 0;
      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
    };

    if (roomEngineLoader.get() && constraintsLoader.get()) {
      finishResumeHostSession();
      return;
    }

    const sessionGen = ++hostSessionGeneration;
    hostTransportLoader.prefetch();
    hostTransportBridgeLoader.prefetch();
    prefetchPeerConstructor();
    void ensureHostDb(resolveGameCountry(saved.room.settings.country)).catch(() => {
      // benign-catch: best-effort Hop 1 DB preload; finishResumeHostSession attaches diagnostics & toast
    });
    void Promise.all([roomEngineLoader.load(), constraintsLoader.load()]).then(
      () => {
        if (isDisposed() || sessionGen !== hostSessionGeneration) return;
        finishResumeHostSession();
      },
      () => {
        if (isDisposed() || sessionGen !== hostSessionGeneration) return;
        showSessionLoadRecovery("recovery:session:resume", () => {
          resumeHostSession(saved);
        });
      },
    );
  };

  const resumeSoloDailyCheckpoint = (saved: SavedSoloDailyCheckpoint): void => {
    sound.unlock();
    teardownTransports();
    clearKickBlocklist();
    shell.prefetchDeferredEnglishIfNeeded();

    const finishResumeSoloDaily = (): void => {
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;

      const restoredRoom = roomEngine.cloneSavedHostRoomForResume(saved.room);
      const sessionCountry = resolveGameCountry(restoredRoom.settings.country);
      void ensureHostDb(sessionCountry).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_restore",
          country: sessionCountry,
          errorKind: classifyErrorKind(err),
        });
        if (!isDisposed() && screen === "room" && role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });

      role = "host";
      room = restoredRoom;
      screen = "room";
      isSoloSession = true;
      activeDailyChallenge =
        saved.kind === "daily" && saved.dailyChallenge
          ? {
              dateKey: saved.dailyChallenge.dateKey,
              puzzleNumber: saved.dailyChallenge.puzzleNumber,
              constraints: [...saved.dailyChallenge.constraints],
              challenger: saved.dailyChallenge.challenger ?? null,
            }
          : null;
      restoredCheckpointOutcomes = [...saved.completedRoundOutcomes];
      hasPersistedSoloDailyCheckpoint = true;
      resetHostSessionTransientState();
      peerStatus = "offline";
      hostNickname = saved.hostNickname || t("app.defaultPlayerNick");
      const defaultHostId = hostPlayerIdFor(restoredRoom.code);
      if (getOwnRecordValue(restoredRoom.players, saved.localPlayerId)) {
        localPlayerId = saved.localPlayerId;
      } else if (getOwnRecordValue(restoredRoom.players, defaultHostId)) {
        localPlayerId = defaultHostId;
      } else {
        localPlayerId = Object.values(restoredRoom.players).find((p) => !p.isBot)?.id ?? null;
      }

      scoringLoader.prefetch();
      botsLoader.prefetch();
      previousRanks = restoredRoom.round <= 1 ? new Map() : buildRankMap(restoredRoom);

      if (restoredRoom.phase === "finalizing") {
        restoredRoom.isFinalizingRound = false;
        restoredRoom.scoringError = null;
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = 0;
        roundExtensionsUsed = 0;
        pendingFlushBotsOnRetry = false;
        persistSoloDailyCheckpointNow();
        syncScreenView();
        void finalizeRound({ allowRetry: true });
        return;
      }

      if (restoredRoom.phase === "countdown") {
        const totalMs = Math.max(1, restoredRoom.settings.countdownSec) * 1000;
        const remainingMs = Math.max(
          1000,
          Math.min(totalMs, saved.roundRemainingMs > 0 ? saved.roundRemainingMs : totalMs),
        );
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        roundExtensionsUsed = 0;
        persistSoloDailyCheckpointNow();
        syncScreenView();
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, restoredRoom.roundToken);
        return;
      }

      if (restoredRoom.phase === "input") {
        const baseDurationMs = restoredRoom.settings.roundDurationSec * 1000;
        const totalMs = Math.max(baseDurationMs, restoredRoom.roundTotalDurationMs);
        restoredRoom.roundTotalDurationMs = totalMs;
        roundExtensionsUsed = Math.max(
          0,
          Math.min(
            MAX_ROUND_EXTENSIONS,
            Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
          ),
        );
        const savedRemaining =
          saved.roundRemainingMs > 0
            ? saved.roundRemainingMs
            : restoredRoom.roundRemainingMs > 0
              ? restoredRoom.roundRemainingMs
              : totalMs;
        const remainingMs = Math.max(1000, Math.min(totalMs, savedRemaining));
        // Freeze the round timer on checkpoint restore so background/eviction time never expires the round
        restoredRoom.isPaused = true;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundEndsAt = null;
        persistSoloDailyCheckpointNow();
        syncScreenView();
        mountedView?.input?.updateTimer(remainingMs, totalMs);
        const botWindowSec = Math.min(
          Math.ceil(totalMs / 1000),
          Math.max(2, Math.ceil(remainingMs / 1000)),
        );
        scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
        return;
      }

      // results phase
      restoredRoom.isPaused = false;
      restoredRoom.roundRemainingMs = 0;
      restoredRoom.roundEndsAt = null;
      roundExtensionsUsed = 0;
      persistSoloDailyCheckpointNow();
      syncScreenView();
    };

    const proceedResumeSoloDaily = (): void => {
      if (roomEngineLoader.get() && constraintsLoader.get()) {
        finishResumeSoloDaily();
        return;
      }
      const sessionGen = ++hostSessionGeneration;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      void ensureHostDb(saved.country).catch(() => {
        // benign-catch: best-effort DB preload; finishResumeSoloDaily attaches diagnostics & toast
      });
      void Promise.all([roomEngineLoader.load(), constraintsLoader.load()]).then(
        () => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          finishResumeSoloDaily();
        },
        () => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          showSessionLoadRecovery("recovery:session:resume", () => {
            resumeSoloDailyCheckpoint(saved);
          });
        },
      );
    };

    if (connectivity.isOffline() && getSyncDb(saved.country) === null) {
      const sessionGen = ++hostSessionGeneration;
      void ensureHostDb(saved.country).then(
        () => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          proceedResumeSoloDaily();
        },
        (err) => {
          if (isDisposed() || sessionGen !== hostSessionGeneration) return;
          reportDiagnostic("ui.db_preload", err, {
            failureStage: "offline_startup_guard",
            country: saved.country,
            errorKind: classifyErrorKind(err),
          });
          if (screen !== "home" || room !== null) {
            leaveToHome();
          }
          const msg = getNamesDbLoadErrToast();
          showToast(msg);
          announcePolite(msg);
        },
      );
      return;
    }

    proceedResumeSoloDaily();
  };

  /* ------------------------------------------------------------------------ */
  /* Client (Player) Joining & Sync                                           */
  /* ------------------------------------------------------------------------ */

  const isInvalidReconnectTokenReason = (
    ack: Pick<Extract<HostToClientMessage, { type: "JOIN_ACK" }>, "reasonCode" | "reason">,
  ): boolean => {
    if (ack.reasonCode !== undefined) {
      return ack.reasonCode === "INVALID_REJOIN";
    }
    const reason = ack.reason;
    if (!reason) return false;
    return (
      reason === INVALID_REJOIN_REASON ||
      reason === t("wj.INVALID_REJOIN") ||
      reason.includes("\u05D0\u05E1\u05D9\u05DE\u05D5\u05DF") ||
      reason.toLowerCase().includes("reconnect token") ||
      reason.includes(
        "\u05DC\u05E9\u05D7\u05D6\u05E8 \u05D0\u05EA \u05D4\u05D7\u05D9\u05D1\u05D5\u05E8 \u05D4\u05E7\u05D5\u05D3\u05DD",
      )
    );
  };

  const localizeJoinRejectCode = (code: JoinRejectReasonCode, canSpectate: boolean): string => {
    if (code === "CLAIM_SEAT_REJECTED") return t("we.CLAIM_SEAT_REJECTED");
    if (code === "ROOM_LOCKED") return t(canSpectate ? "wj.ROOM_LOCKED_SPEC" : "wj.ROOM_LOCKED");
    if (code === "ROOM_FULL") {
      return t(canSpectate ? "wj.ROOM_FULL_SPEC" : "wj.ROOM_FULL", { max: MAX_PLAYERS_PER_ROOM });
    }
    if (code === "SPECTATORS_FULL") {
      return t("wj.SPECTATORS_FULL", { max: MAX_SPECTATORS_PER_ROOM });
    }
    return t(`wj.${code}` as TranslationKey);
  };

  const localizeJoinRejectReason = (
    ack: Pick<
      Extract<HostToClientMessage, { type: "JOIN_ACK" }>,
      "reasonCode" | "reason" | "canSpectate"
    >,
  ): string => {
    if (ack.reasonCode && hasTranslationKey(`wj.${ack.reasonCode}`)) {
      return localizeJoinRejectCode(ack.reasonCode, Boolean(ack.canSpectate));
    }
    if (isInvalidReconnectTokenReason(ack)) {
      return t("wj.INVALID_REJOIN");
    }
    return ack.reason || t("we.JOIN_REJECTED");
  };

  const localizeKickReason = (reason?: string, reasonCode?: KickReasonCode): string => {
    if (reasonCode === "HOST_KICKED") return t("wk.host");
    return reason || t("wk.default");
  };

  const localizeWireError = (
    code: string,
    fallbackMessage: string,
    context: "home" | "room",
  ): string => {
    if (code === "UNSUPPORTED") return t("we.CLAIM_SEAT_REJECTED");
    const errKey = `we.${code}`;
    if (hasTranslationKey(errKey)) return t(errKey);
    if (hasTranslationKey(`wj.${code}`)) {
      return localizeJoinRejectCode(code as JoinRejectReasonCode, false);
    }
    return fallbackMessage || t(context === "home" ? "we.homeDef" : "we.roomDef");
  };

  const resolveHomeErrorMessage = (
    error: HomeErrorDescriptor | null = shell.getHomeError(),
  ): string => {
    if (!error) return "";
    switch (error.kind) {
      case "i18n":
        return t(error.key);
      case "joinReject":
        return localizeJoinRejectReason(error.ack);
      case "wireError":
        return localizeWireError(error.code, error.message, "home");
    }
  };

  const joinExistingRoom = (
    rawCode: string,
    rawNickname: string,
    chosenAvatar?: PlayerAvatar,
    options: { allowFreshFallback?: boolean; asSpectator?: boolean } = {},
  ): void => {
    if (connectivity.isOffline()) {
      sound.unlock();
      shell.setHomeOffline(true);
      showToast(setHomeJoinError({ kind: "i18n", key: "offJ" }, null));
      return;
    }
    const allowFreshFallback = options.allowFreshFallback ?? true;
    const asSpectator = Boolean(options.asSpectator);
    sound.unlock();
    const code = sanitizeRoomCode(rawCode);
    const trimmedNickname = rawNickname.trim();
    const nickname =
      asSpectator && trimmedNickname.length < 2 ? getDefaultSpectatorNickname() : trimmedNickname;
    const validChosenAvatar: PlayerAvatar | null =
      chosenAvatar &&
      isValidAvatarEmoji(chosenAvatar.emoji) &&
      isValidAvatarColor(chosenAvatar.color)
        ? { emoji: chosenAvatar.emoji, color: chosenAvatar.color }
        : null;
    const hasExplicitAvatar = validChosenAvatar !== null;
    const activeAvatar: PlayerAvatar = validChosenAvatar ?? { ...shell.getPreferredAvatar() };
    if (hasExplicitAvatar) {
      shell.setPreferredAvatar({ ...activeAvatar });
      savePlayerAvatar(shell.getPreferredAvatar());
    }

    if (!isValidRoomCode(code)) {
      setHomeJoinError({ kind: "i18n", key: "app.invalidRoomCode" }, "room");
      return;
    }
    if (!asSpectator && (nickname.length < 2 || nickname.length > 18)) {
      setHomeJoinError({ kind: "i18n", key: "app.invalidNickname" }, "nick");
      return;
    }

    const persistableJoinNick =
      !asSpectator || trimmedNickname.length >= 2 ? trimmedNickname.slice(0, 18) : "";
    if (persistableJoinNick) {
      shell.setPreferredNickname(persistableJoinNick);
      savePlayerProfile({ nickname: persistableJoinNick });
    }

    teardownTransports();
    shell.setHomeJoinState({
      isJoining: true,
      error: null,
      errorField: null,
      canSpectate: false,
      spectatorCount: 0,
    });
    shell.updateHomeJoinStatus(true, "", null);

    const latestSession = loadPlayerSession();
    const savedSessionRoleMatches = asSpectator
      ? latestSession?.role === "spectator"
      : latestSession?.role !== "spectator";
    const isRejoin = Boolean(
      latestSession &&
        savedSessionRoleMatches &&
        sanitizeRoomCode(latestSession.roomCode) === code &&
        isValidReconnectToken(latestSession.reconnectToken),
    );
    const playerId = isRejoin && latestSession ? latestSession.playerId : generatePlayerId();
    const savedReconnectToken =
      isRejoin && latestSession ? latestSession.reconnectToken : undefined;
    localPlayerId = playerId;
    role = asSpectator ? "spectator" : "player";
    peerStatus = "connecting";

    clearJoinTimeout();
    joinTimeoutHandle = window.setTimeout(() => {
      if (shell.getIsJoining() && screen === "home") {
        shell.setHomeJoinState({ isJoining: false });
        teardownTransports();
        const nextError: HomeErrorDescriptor = { kind: "i18n", key: "app.joinFailedHelp" };
        shell.setHomeJoinState({ error: nextError, errorField: "form" });
        shell.updateHomeJoinStatus(false, resolveHomeErrorMessage(nextError), "form");
      }
    }, JOIN_TIMEOUT_MS);

    const transportGen = ++transportGeneration;
    shell.prefetchDeferredEnglishIfNeeded();
    lobbyScreenLoader.prefetch();
    roomEngineLoader.prefetch();

    const shouldSendAvatar =
      hasExplicitAvatar ||
      Boolean(loadPlayerAvatar()) ||
      Boolean(
        latestSession &&
          isValidAvatarEmoji(latestSession.avatarEmoji) &&
          isValidAvatarColor(latestSession.avatarColor),
      );

    const startClientWithModules = (
      mod: typeof import("@/network/clientTransport"),
      bridgeMod: typeof import("./hostTransportBridge"),
    ): void => {
      if (isDisposed() || transportGen !== transportGeneration || !shell.getIsJoining()) {
        return;
      }
      clientTransport = bridgeMod.createAppClientTransportWithBridge(mod.createClientTransport, {
        code,
        nickname,
        isRejoin,
        allowFreshFallback,
        asSpectator,
        hasExplicitAvatar,
        activeAvatar,
        savedReconnectToken,
        isDisposed: () => isDisposed(),
        getScreen: () => screen,
        setScreen: (next) => {
          screen = next;
        },
        getRoom: () => room,
        getRole: () => role,
        setRole: (next) => {
          role = next;
        },
        getPreferredAvatar: () => shell.getPreferredAvatar(),
        getClientTransport: () => clientTransport,
        setPeerStatus: (status) => {
          peerStatus = status;
        },
        setIsJoining: (joining) => {
          shell.setHomeJoinState({ isJoining: joining });
        },
        setLocalPlayerId: (id) => {
          localPlayerId = id;
        },
        setReconnectOverlayVisible,
        syncReconnectOverlay,
        clearJoinTimeout,
        clearSeatClaimTimeout,
        patchLobbyView: (activeRoom) => {
          mountedView?.lobby?.patch(activeRoom, getEffectiveRoomPeerStatus());
        },
        resetLobbyClaimPending: () => {
          resetActiveClaimPending();
        },
        clearHomeResumeSession: () => {
          shell.clearHomeResumeSession();
        },
        clearHomeDeepLink: () => {
          shell.clearHomeDeepLink({ preserveRoomCode: true });
        },
        isInvalidReconnectTokenReason,
        teardownTransports,
        retryFreshJoin: () => {
          joinExistingRoom(code, nickname, hasExplicitAvatar ? activeAvatar : undefined, {
            allowFreshFallback: false,
            asSpectator,
          });
        },
        updateUrlRoomParam,
        shouldHideRoomCode: () => hideRoomCode,
        clearDeepLinkState: () => {
          shell.clearDeepLinkState();
        },
        setJoinRejectError: (ack) => {
          const nextError: HomeErrorDescriptor = {
            kind: "joinReject",
            ack: {
              reasonCode: ack.reasonCode,
              reason: ack.reason,
              canSpectate: ack.canSpectate,
            },
          };
          const canSpectate = Boolean(ack.canSpectate);
          const spectatorCount =
            typeof ack.spectatorCount === "number" && ack.spectatorCount > 0
              ? ack.spectatorCount
              : 0;
          shell.setHomeJoinState({
            error: nextError,
            errorField: "form",
            canSpectate,
            spectatorCount,
          });
          shell.updateHomeJoinStatus(false, resolveHomeErrorMessage(nextError), "form", {
            canSpectate,
            spectatorCount,
          });
        },
        setWireErrorOnHome: (errCode, message) => {
          setHomeJoinError({ kind: "wireError", code: errCode, message }, "form");
        },
        syncHeaderChrome,
        showToast,
        applyIncomingRoomSync,
        syncScreenView,
        leaveToHome,
        localizeKickReason,
        isReactionPhase,
        pushReactionBurst,
        localizeWireError,
        getActiveUiLocale,
        onHostPromotion: (promotion) => {
          handleHostPromotion(promotion);
        },
      });

      if (asSpectator) {
        clientTransport.connect(
          code,
          playerId,
          nickname,
          isRejoin,
          savedReconnectToken,
          shouldSendAvatar ? activeAvatar : undefined,
          true,
        );
      } else if (shouldSendAvatar) {
        clientTransport.connect(
          code,
          playerId,
          nickname,
          isRejoin,
          savedReconnectToken,
          activeAvatar,
        );
      } else {
        clientTransport.connect(code, playerId, nickname, isRejoin, savedReconnectToken);
      }
    };

    const loadedClientTransport = clientTransportLoader.get();
    const loadedBridge = hostTransportBridgeLoader.get();
    if (
      loadedClientTransport &&
      loadedBridge &&
      (getLocale() !== "en" || isDeferredEnglishCatalogLoaded())
    ) {
      startClientWithModules(loadedClientTransport, loadedBridge);
    } else {
      void Promise.all([clientTransportLoader.load(), hostTransportBridgeLoader.load()])
        .then(([mod, bridgeMod]) => {
          startClientWithModules(mod, bridgeMod);
        })
        .catch((err) => {
          reportDiagnostic("ui.transport_import", err, {
            level: "error",
            failureStage: "client_transport_import",
            transportMode: "client",
            errorKind: classifyErrorKind(err),
          });
          if (isDisposed() || transportGen !== transportGeneration) return;
          clearJoinTimeout();
          shell.setHomeJoinState({ isJoining: false });
          showToast(setHomeJoinError({ kind: "i18n", key: "app.clientLoadErr" }, "form"));
        });
    }
  };

  const getInputTotalDurationMs = (target: RoomState): number =>
    target.roundTotalDurationMs > 0
      ? target.roundTotalDurationMs
      : target.settings.roundDurationSec * 1000;

  const computeSyncedRemainingMs = (incoming: RoomState, serverNow?: number): number => {
    if (incoming.isPaused) {
      return Math.max(0, incoming.roundRemainingMs);
    }
    if (typeof incoming.roundEndsAt === "number" && Number.isFinite(incoming.roundEndsAt)) {
      const now =
        typeof serverNow === "number" && Number.isFinite(serverNow) ? serverNow : Date.now();
      return Math.max(0, incoming.roundEndsAt - now);
    }
    return Math.max(0, incoming.roundRemainingMs);
  };

  const freezePausedInputTimer = (incoming: RoomState, totalMs: number): void => {
    stopPhaseTimer();
    const frozenRemainingMs = Math.min(totalMs, Math.max(0, incoming.roundRemainingMs));
    timerTotalDurationMs = Math.max(1000, totalMs);
    mountedView?.input?.updateTimer(frozenRemainingMs, totalMs);
  };

  const syncIncomingResultsTimer = (incoming: RoomState, serverNow?: number): void => {
    const autoAdvanceSec = resolveResultsAutoAdvanceSec(incoming.settings);
    const hasSyncedTimer =
      autoAdvanceSec > 0 &&
      (incoming.roundRemainingMs > 0 ||
        incoming.roundEndsAt !== null ||
        (incoming.isPaused && incoming.roundTotalDurationMs > 0));

    if (!hasSyncedTimer) {
      stopPhaseTimer();
      mountedView?.results?.updateAutoAdvanceTimer(0, 0);
      return;
    }

    const totalMs = Math.max(1000, incoming.roundTotalDurationMs || autoAdvanceSec * 1000);
    if (incoming.isPaused) {
      stopPhaseTimer();
      const frozenRemainingMs = Math.min(totalMs, Math.max(0, incoming.roundRemainingMs));
      timerTotalDurationMs = totalMs;
      mountedView?.results?.updateAutoAdvanceTimer(frozenRemainingMs, totalMs);
      return;
    }

    const syncedRemainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
    if (phaseTimerInterval === null) {
      startSyncedPhaseTimer("results", syncedRemainingMs, totalMs, incoming.roundToken);
    } else {
      const currentLocalRemainingMs = computeCurrentRemainingMs();
      if (
        totalMs !== timerTotalDurationMs ||
        Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500
      ) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = syncedRemainingMs;
        timerTotalDurationMs = totalMs;
        lastTickWholeSec = Math.ceil(syncedRemainingMs / 1000);
        mountedView?.results?.updateAutoAdvanceTimer(syncedRemainingMs, timerTotalDurationMs);
      }
    }
  };

  const didCoreMatchRulesChange = (prev: GameSettings, next: GameSettings): boolean => {
    if (resolveGameCountry(prev.country) !== resolveGameCountry(next.country)) return true;
    if (prev.constraintMode !== next.constraintMode) return true;
    if (prev.roundsCount !== next.roundsCount) return true;
    if (prev.roundDurationSec !== next.roundDurationSec) return true;
    if ((prev.finalRoundMultiplier !== false) !== (next.finalRoundMultiplier !== false)) {
      return true;
    }
    const prevPoolKey = prev.customConstraintPool
      ? [...new Set(prev.customConstraintPool)].sort().join(",")
      : "";
    const nextPoolKey = next.customConstraintPool
      ? [...new Set(next.customConstraintPool)].sort().join(",")
      : "";
    if (prevPoolKey !== nextPoolKey) return true;
    if (
      (prev.constraintMode === "custom" || next.constraintMode === "custom") &&
      prev.customConstraintId !== next.customConstraintId
    ) {
      return true;
    }
    return false;
  };

  const applyIncomingRoomSync = (incoming: RoomState, serverNow?: number): void => {
    if (room && room.code === incoming.code) {
      // Reject out-of-order stale versions for the same room
      if (incoming.version < room.version) {
        return;
      }
      // Drop duplicate equal-version snapshots once mounted on the same phase, round & role
      if (
        incoming.version === room.version &&
        incoming.updatedAt === room.updatedAt &&
        room.phase === incoming.phase &&
        room.round === incoming.round &&
        mountedView?.screen === "room" &&
        mountedView.key.includes(`:${role}:`)
      ) {
        return;
      }
    }

    const prevRoom = room;
    const prevPhase = prevRoom?.phase ?? null;
    const prevRound = prevRoom?.round ?? 0;

    if (prevRoom && prevRoom.code === incoming.code && role !== "host") {
      const prevHostPlayer = Object.values(prevRoom.players).find((p) => p.isHost);
      const nextHostPlayer = Object.values(incoming.players).find((p) => p.isHost);
      if (
        prevHostPlayer &&
        nextHostPlayer &&
        prevHostPlayer.id !== nextHostPlayer.id &&
        nextHostPlayer.id !== localPlayerId
      ) {
        showToast(t("app.hostChangedToast", { nickname: nextHostPlayer.nickname }));
      }
    }

    const shouldNotifyGuestRulesReset =
      role === "player" &&
      Boolean(localPlayerId) &&
      prevRoom !== null &&
      prevRoom.code === incoming.code &&
      prevRoom.phase === "lobby" &&
      incoming.phase === "lobby" &&
      getOwnRecordValue(prevRoom.players, localPlayerId ?? "")?.ready === true &&
      getOwnRecordValue(incoming.players, localPlayerId ?? "")?.ready !== true &&
      didCoreMatchRulesChange(prevRoom.settings, incoming.settings);

    scoringLoader.prefetch();
    reactionsLoader.prefetch();
    if (room && prevPhase !== "results" && incoming.phase === "results") {
      previousRanks = incoming.round <= 1 ? new Map() : buildRankMap(room);
    }

    room = incoming;
    screen = "room";

    if (role === "player" && localPlayerId) {
      const prevSelfNick = prevRoom
        ? getOwnRecordValue(prevRoom.players, localPlayerId)?.nickname
        : undefined;
      const syncedSelf = getOwnRecordValue(incoming.players, localPlayerId);
      if (syncedSelf && prevSelfNick && syncedSelf.nickname !== prevSelfNick) {
        patchCurrentPlayerSession({ nickname: syncedSelf.nickname });
      }
    }

    let promotedInSync = false;
    if (role === "spectator" && localPlayerId) {
      const promotedSelf = getOwnRecordValue(incoming.players, localPlayerId);
      const stillSpectator = Boolean(getOwnRecordValue(incoming.spectators, localPlayerId));
      if (promotedSelf && !stillSpectator) {
        clearSeatClaimTimeout();
        role = "player";
        promotedInSync = true;
        const currentSession = loadPlayerSession();
        savePlayerSession({
          playerId: localPlayerId,
          roomCode: incoming.code,
          nickname: promotedSelf.nickname,
          role: "player",
          avatarEmoji:
            promotedSelf.avatarEmoji ??
            currentSession?.avatarEmoji ??
            shell.getPreferredAvatar().emoji,
          avatarColor:
            promotedSelf.avatarColor ??
            currentSession?.avatarColor ??
            shell.getPreferredAvatar().color,
          reconnectToken:
            currentSession &&
            sanitizeRoomCode(currentSession.roomCode) === incoming.code &&
            currentSession.playerId === localPlayerId
              ? currentSession.reconnectToken
              : undefined,
          savedAt: Date.now(),
        });
        syncHeaderChrome();
        showToast(
          incoming.phase === "input" || promotedSelf.joinedMidRound
            ? t("app.seatClaimedNextRound")
            : t("app.seatClaimed"),
        );
      }
    }

    if (role === "player" && localPlayerId && !promotedInSync) {
      if (shouldNotifyGuestRulesReset) {
        showToast(t("app.rulesChangedReadyResetGuest"));
      }
      const syncedSelf = getOwnRecordValue(incoming.players, localPlayerId);
      if (syncedSelf?.nickname) {
        const currentSession = loadPlayerSession();
        if (
          currentSession &&
          sanitizeRoomCode(currentSession.roomCode) === incoming.code &&
          currentSession.playerId === localPlayerId &&
          (currentSession.nickname !== syncedSelf.nickname || currentSession.role !== "player")
        ) {
          savePlayerSession({
            ...currentSession,
            nickname: syncedSelf.nickname,
            role: "player",
            savedAt: Date.now(),
          });
        }
      }
    }

    if (
      role === "player" &&
      localPlayerId &&
      pendingPlayerSubmitRound === incoming.round &&
      (incoming.submittedPlayerIds.includes(localPlayerId) ||
        Boolean(getOwnRecordValue(incoming.submissions[incoming.round], localPlayerId)))
    ) {
      pendingPlayerSubmitRound = null;
      if (submittedSoundRound !== incoming.round) {
        submittedSoundRound = incoming.round;
        playCue("submit");
      }
    }

    if (
      role === "spectator" &&
      (!CLAIMABLE_SEAT_PHASES.has(incoming.phase) ||
        Boolean(incoming.isLocked) ||
        Object.keys(incoming.players).length >= MAX_PLAYERS_PER_ROOM)
    ) {
      clearSeatClaimTimeout();
      resetActiveClaimPending();
    }

    const phaseChanged = prevPhase !== incoming.phase || prevRound !== incoming.round;
    const roleViewMismatch = Boolean(
      mountedView?.screen === "room" && !mountedView.key.includes(`:${role}:`),
    );

    if (
      phaseChanged ||
      promotedInSync ||
      roleViewMismatch ||
      !mountedView ||
      mountedView.screen !== "room"
    ) {
      syncScreenView();

      if (
        role === "spectator" &&
        prevPhase === "podium" &&
        incoming.phase === "lobby" &&
        !incoming.isLocked &&
        Object.keys(incoming.players).length < MAX_PLAYERS_PER_ROOM
      ) {
        showToast(t("app.newGameSeatsAvailable"));
      }

      if (incoming.phase === "countdown") {
        const totalMs = Math.max(1, incoming.settings.countdownSec) * 1000;
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, incoming.roundToken);
      } else if (incoming.phase === "input") {
        const totalMs = getInputTotalDurationMs(incoming);
        if (incoming.isPaused) {
          freezePausedInputTimer(incoming, totalMs);
        } else {
          playCue("round_start");
          const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
          startSyncedPhaseTimer("input", remainingMs, totalMs, incoming.roundToken);
          mountedView?.input?.focusInput();
        }
      } else if (incoming.phase === "results") {
        syncIncomingResultsTimer(incoming, serverNow);
      } else {
        stopPhaseTimer();
      }
    } else {
      // Same screen & phase -> patch ONLY dynamic sub-regions (ZERO input focus loss!)
      patchActiveRoomView();
      if (incoming.phase === "countdown") {
        const totalMs = Math.max(1, incoming.settings.countdownSec) * 1000;
        const syncedRemainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));

        if (phaseTimerInterval === null) {
          startSyncedPhaseTimer("countdown", syncedRemainingMs, totalMs, incoming.roundToken);
        } else {
          const currentLocalRemainingMs = computeCurrentRemainingMs();
          if (Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500) {
            timerAnchorPerfMs = performance.now();
            timerAnchorRemainingMs = syncedRemainingMs;
          }
        }
      } else if (incoming.phase === "input") {
        const totalMs = getInputTotalDurationMs(incoming);
        if (incoming.isPaused) {
          freezePausedInputTimer(incoming, totalMs);
        } else {
          const syncedRemainingMs = Math.min(
            totalMs,
            computeSyncedRemainingMs(incoming, serverNow),
          );

          if (phaseTimerInterval === null) {
            startSyncedPhaseTimer("input", syncedRemainingMs, totalMs, incoming.roundToken);
          } else {
            const currentLocalRemainingMs = computeCurrentRemainingMs();
            const normalizedTotalMs = Math.max(1000, totalMs);
            if (
              normalizedTotalMs !== timerTotalDurationMs ||
              Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500
            ) {
              timerAnchorPerfMs = performance.now();
              timerAnchorRemainingMs = syncedRemainingMs;
              timerTotalDurationMs = normalizedTotalMs;
              lastTickWholeSec = Math.ceil(syncedRemainingMs / 1000);
              mountedView?.input?.updateTimer(syncedRemainingMs, timerTotalDurationMs);
            }
          }
        }
      } else if (incoming.phase === "results") {
        syncIncomingResultsTimer(incoming, serverNow);
      }
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Teardown & Navigation                                                    */
  /* ------------------------------------------------------------------------ */

  const teardownTransports = (): void => {
    transportGeneration += 1;
    hostSessionGeneration += 1;
    roundStartGuardGeneration += 1;
    clearBotTimeouts();
    clearPendingBotGuesses();
    guestUiLocales.clear();
    stopPhaseTimer();
    clearJoinTimeout();
    clearSeatClaimTimeout();
    cancelPendingHostStorageSave();
    resetHostBatchPending();
    setReconnectOverlayVisible(false);

    if (hostTransport) {
      hostTransport.dispose();
      hostTransport = null;
    }
    if (clientTransport) {
      clientTransport.dispose();
      clientTransport = null;
    }
  };

  const leaveToHome = (): void => {
    shell.bumpModalGeneration();
    shell.closeActiveModal();
    activeInviteModal = null;
    activeBlockedPlayersModal = null;
    clearKickBlocklist();
    if ((role === "player" || role === "spectator") && clientTransport) {
      clientTransport.leave();
    }
    teardownTransports();
    room = null;
    roundExtensionsUsed = 0;
    resultsRevealCompletedToken = -1;
    screen = "home";
    hasRoomHistoryGuard = false;
    isSoloSession = false;
    activeDailyChallenge = null;
    hasPersistedSoloDailyCheckpoint = false;
    restoredCheckpointOutcomes = [];
    clearPodiumRecords();
    peerStatus = "idle";
    hostHadConnectionDrop = false;
    shell.setHomeJoinState({
      isJoining: false,
      error: null,
      errorField: null,
      canSpectate: false,
      spectatorCount: 0,
    });
    localPlayerId = null;
    previousRanks = new Map();
    syncScreenView();
  };

  const exitRoomToHome = (): void => {
    if (role === "player" || role === "spectator") {
      clearPlayerSession();
    }
    if (role === "host" && isSoloSession) {
      clearActiveSoloDailyCheckpoint();
    } else if (role === "host" && !isSoloSession) {
      if (isRelayFailoverActive() && hasConnectedHumanGuests()) {
        const leavePromise = hostTransport?.leaveRoom?.({ handoff: true });
        if (leavePromise) {
          void leavePromise
            .then((ok) => {
              if (!ok) {
                reportDiagnostic("ui.host_failover", new Error("Host handoff leave failed"), {
                  level: "warn",
                  failureStage: "host_leave",
                  transportMode: "relay",
                  action: "host_leave",
                  recoverable: true,
                });
              }
            })
            .catch((err) => {
              reportDiagnostic("ui.host_failover", err, {
                level: "warn",
                failureStage: "host_leave",
                transportMode: "relay",
                action: "host_leave",
                errorKind: classifyErrorKind(err),
                recoverable: true,
              });
            });
        }
      }
      clearHostSessionAndCancel();
    }
    updateUrlRoomParam(null);
    shell.clearDeepLinkState();
    leaveToHome();
  };

  const requestRoomExit = (): void => {
    if (!room || (isSoloSession && (room.phase === "lobby" || room.phase === "podium"))) {
      exitRoomToHome();
      return;
    }
    if (isDisposed() || screen !== "room" || modalRoot.querySelector("#modal-exit-confirm")) {
      return;
    }
    const willTransferHost = isRelayFailoverActive() && hasConnectedHumanGuests();
    shell.bumpModalGeneration();
    shell.closeActiveModal();
    const modal = openExitConfirmModal(modalRoot, {
      isHost: role === "host",
      soloMode: isSoloSession,
      willTransferHost,
      onConfirm: () => {
        shell.setActiveModal(null, null);
        exitRoomToHome();
      },
      onCancel: clearActiveModalState,
    });
    shell.setActiveModal(modal, () => requestRoomExit());
  };

  const applyActiveRoomViewPatch = (): void => {
    if (!room || !mountedView || mountedView.screen !== "room") return;
    syncHeaderChrome();
    if (room.phase === "lobby" && mountedView.lobby) {
      mountedView.lobby.patch(
        room,
        getEffectiveRoomPeerStatus(),
        role === "host" && !isSoloSession ? getActiveBlockedPlayers() : [],
      );
    } else if ((room.phase === "input" || room.phase === "finalizing") && mountedView.input) {
      mountedView.input.patchRoom(room);
    } else if (room.phase === "results" && mountedView.results) {
      mountedView.results.patch(room);
    } else if (room.phase === "podium" && mountedView.podium) {
      mountedView.podium.patch(room);
    }
  };

  const patchActiveRoomView = (): void => {
    if (hostBatchDepth > 0) {
      hostBatchPendingViewPatch = true;
      return;
    }
    applyActiveRoomViewPatch();
  };

  const patchInputRoomView = (): void => {
    if (!room) return;
    if (hostBatchDepth > 0) {
      hostBatchPendingViewPatch = true;
      return;
    }
    mountedView?.input?.patchRoom(room);
  };

  const acceptDailyChallenge = (challenge: DailyChallengeDeepLink): void => {
    const dateStatus = validateDailyDateKey(challenge.dateKey, undefined, challenge.country);
    if (dateStatus !== "valid") {
      shell.clearPendingDailyChallenge();
      clearUrlDailyParams();
      showToast(t(dateStatus === "future" ? "app.dailyDateFuture" : "app.dailyDatePreLaunch"));
      return;
    }
    shell.setSelectedHomeCountry(challenge.country);
    const dailyStorage = loadDailyChallengeState(undefined, challenge.country);
    if (getDailyResultForDate(dailyStorage, challenge.dateKey)) {
      openTodayDailySummaryModal(challenge.country, {
        dateKey: challenge.dateKey,
        challenger: challenge,
      });
      return;
    }
    shell.clearPendingDailyChallenge();
    clearUrlDailyParams();
    const savedDaily = loadDailyCheckpoint(challenge.country);
    if (savedDaily && savedDaily.dailyChallenge?.dateKey === challenge.dateKey) {
      resumeSoloDailyCheckpoint({
        ...savedDaily,
        dailyChallenge: {
          ...savedDaily.dailyChallenge,
          challenger: savedDaily.dailyChallenge.challenger ?? challenge,
        },
      });
      return;
    }
    createHostSession({
      soloMode: true,
      dailyChallenge: {
        dateKey: challenge.dateKey,
        puzzleNumber: getDailyPuzzleNumber(challenge.dateKey),
        country: challenge.country,
        challenger: challenge,
      },
    });
  };

  const startDailyChallengeSession = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    targetDateKey?: string,
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const dateKey =
      targetDateKey && isValidDailyDateKey(targetDateKey) ? targetDateKey : todayDateKey;
    const dateStatus = validateDailyDateKey(dateKey, undefined, country);
    if (dateStatus !== "valid") {
      showToast(t(dateStatus === "future" ? "app.dailyDateFuture" : "app.dailyDatePreLaunch"));
      return;
    }
    const dailyStorage = loadDailyChallengeState(undefined, country);
    if (getDailyResultForDate(dailyStorage, dateKey)) {
      openTodayDailySummaryModal(country, dateKey);
      return;
    }
    const savedDaily = loadDailyCheckpoint(country);
    if (savedDaily && savedDaily.dailyChallenge?.dateKey === dateKey) {
      resumeSoloDailyCheckpoint(savedDaily);
      return;
    }
    createHostSession({
      soloMode: true,
      dailyChallenge: {
        dateKey,
        puzzleNumber: getDailyPuzzleNumber(dateKey),
        country,
      },
    });
  };

  const syncAmbientMusic = (): void => {
    const isHostOrSolo = screen === "room" && room !== null && (role === "host" || isSoloSession);
    if (!isHostOrSolo || !room || room.isPaused) {
      sound.stopMusic();
      return;
    }
    if (room.phase === "lobby") {
      sound.setMusicTrack("lobby");
    } else if (room.phase === "input") {
      sound.setMusicTrack("input");
    } else {
      sound.stopMusic();
    }
  };

  const syncScreenView = (): void => {
    const shouldPauseAurora = screen !== "home" && room !== null && room.phase !== "lobby";
    auroraLayer.dataset.auroraPaused = shouldPauseAurora ? "true" : "false";
    syncHeaderChrome();
    syncDocumentTitle();
    setRumScreenPhase(screen, room?.phase ?? null);
    swUpdate.setScreenPhase(screen, room?.phase ?? null);
    syncAmbientMusic();

    if (screen === "home" || !room) {
      screenMountGeneration += 1;
      unmountCurrentView();
      shell.showHomeScreen();
      return;
    }

    if (!hasRoomHistoryGuard) {
      pushRoomHistoryGuard();
    }

    // Keep InputView mounted across `input` -> `finalizing` so DOM never flashes
    const effectivePhase: RoundPhase = room.phase === "finalizing" ? "input" : room.phase;
    const viewKey = `room:${room.code}:${effectivePhase}:${room.round}:${role}:${isSoloSession ? "solo" : "party"}`;

    if (mountedView?.key === viewKey) {
      screenMountGeneration += 1;
      patchActiveRoomView();
      return;
    }

    const mountGen = ++screenMountGeneration;

    const toggleLocalPlayerReady = (
      expectedPhase: "lobby" | "podium",
      ready: boolean,
      patchView: (nextRoom: RoomState) => void,
    ): void => {
      if (room?.phase !== expectedPhase) return;
      if (role !== "player" || !localPlayerId || !clientTransport) return;
      const sent = clientTransport.setReady?.(ready);
      if (sent === false) {
        showToast(t("app.readySendFailed"));
        return;
      }
      const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
      if (selfPlayer && !selfPlayer.isHost && !selfPlayer.isBot) {
        selfPlayer.ready = ready;
        patchView(room);
      }
    };

    const finishRoomMount = (nextView: MountedRoomView, element: HTMLElement): void => {
      const hadPreviousView = mountedView !== null || shell.hasMountedHomeView();
      unmountCurrentView();
      screenMount.replaceChildren(element);
      syncSingleKeyShortcutsInTree(screenMount, shell.isSingleKeyShortcutsEnabled());
      mountedView = nextView;
      resetWindowScroll();
      focusMountedScreen(hadPreviousView);
      syncUpdateToastVisibility();
    };

    const isMountCurrent = (): boolean => {
      if (isDisposed() || mountGen !== screenMountGeneration || screen !== "room" || !room) {
        return false;
      }
      const currentEffective: RoundPhase = room.phase === "finalizing" ? "input" : room.phase;
      return currentEffective === effectivePhase;
    };

    const recoveryKey = `recovery:${viewKey}`;

    const handleScreenLoadError = (): void => {
      if (!isMountCurrent() || !room) return;
      if (notifyExistingScreenRecoveryError(recoveryKey)) {
        return;
      }
      const recoveryView = createScreenRecoveryCard({
        onRetry: () => {
          if (isDisposed() || screen !== "room" || !room) return;
          recoveryView.setBusy(true);
          syncScreenView();
        },
        onReturnHome: () => {
          sound.unlock();
          exitRoomToHome();
        },
        onReloadPage: () => {
          reloadPage();
        },
      });
      finishRoomMount(
        {
          key: recoveryKey,
          screen: "room",
          phase: effectivePhase,
          round: room.round,
          recovery: recoveryView,
        },
        recoveryView.element,
      );
      recoveryView.announceError();
      showToast(t("app.screenLoadErr"));
    };

    if (effectivePhase === "lobby") {
      clearShadowGuess();
      const mountLobby = (mod: typeof import("./screens/lobby")): void => {
        if (!isMountCurrent() || !room) return;
        const lobbyView = mod.createLobbyScreen(
          room,
          role,
          localPlayerId,
          getEffectiveRoomPeerStatus(),
          publicBaseUrl,
          isSoloSession ? soloNicknameInputValue : hostNickname,
          {
            onUpdateSettings: (patch: Partial<GameSettings>) => {
              if (!room || role !== "host") return;
              const prevSettings = room.settings;
              const prevCountry = resolveGameCountry(prevSettings.country);
              const nextCountry = resolveGameCountry(patch.country ?? prevSettings.country);
              room.settings = {
                ...prevSettings,
                ...patch,
                country: nextCountry,
              };
              const persistRoomSettings = (settings: GameSettings): void => {
                if (activeDailyChallenge) return;
                if (isSoloSession) {
                  const { hostPlays: _ignoredHostPlays, ...soloPersistableSettings } = settings;
                  saveHostSettings(soloPersistableSettings);
                } else {
                  saveHostSettings(settings);
                }
              };
              if (nextCountry !== prevCountry) {
                const applyPoolReconciliation = (
                  mod: typeof import("@/engine/constraints"),
                  target: RoomState,
                ): void => {
                  const { nextPool } = mod.reconcileCustomConstraintPoolForCountrySwitch(
                    target.settings.customConstraintPool,
                    prevCountry,
                    nextCountry,
                  );
                  target.settings = {
                    ...target.settings,
                    customConstraintPool: nextPool,
                    customConstraintId: nextPool[0] ?? "none",
                  };
                };
                const constraintsMod = constraintsLoader.get();
                if (constraintsMod) {
                  applyPoolReconciliation(constraintsMod, room);
                } else {
                  const targetRoom = room;
                  const expectedPool = room.settings.customConstraintPool;
                  void constraintsLoader
                    .load()
                    .then((loadedMod) => {
                      if (
                        isDisposed() ||
                        room !== targetRoom ||
                        role !== "host" ||
                        resolveGameCountry(room.settings.country) !== nextCountry ||
                        room.settings.customConstraintPool !== expectedPool
                      ) {
                        return;
                      }
                      applyPoolReconciliation(loadedMod, room);
                      persistRoomSettings(room.settings);
                      broadcastHostRoom();
                      mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
                    })
                    .catch(() => {
                      // benign-catch: best-effort async pool reconciliation; startRound retries constraintsLoader.load()
                    });
                }
                relocalizeHostBots(
                  nextCountry,
                  () => {
                    if (room) mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
                  },
                  "country_relocalize",
                );
                shell.setSelectedHomeCountry(nextCountry);
                saveHomeCountry(nextCountry);
                shell.updateUrlCountryParam(nextCountry);
                void ensureHostDb(nextCountry).catch((err) => {
                  reportDiagnostic("ui.db_preload", err, {
                    failureStage: "country_change",
                    country: nextCountry,
                    errorKind: classifyErrorKind(err),
                  });
                  if (!isDisposed() && screen === "room" && role === "host") {
                    showToast(getNamesDbLoadErrToast());
                  }
                });
              }
              if (didCoreMatchRulesChange(prevSettings, room.settings)) {
                let resetGuestReadyCount = 0;
                for (const p of Object.values(room.players)) {
                  if (!p.isHost && !p.isBot && p.connected) {
                    if (p.ready === true) {
                      resetGuestReadyCount += 1;
                    }
                    p.ready = false;
                  }
                }
                if (resetGuestReadyCount > 0) {
                  lobbyView.showRulesResetNotice?.();
                  showToast(t("app.rulesChangedReadyResetHost"));
                }
              }
              if (patch.botDifficulty) {
                for (const p of Object.values(room.players)) {
                  if (p.isBot) p.botDifficulty = patch.botDifficulty;
                }
              }
              if (patch.allowSpectators !== undefined) {
                activeInviteModal?.updateSpectatorsAllowed(patch.allowSpectators !== false);
                showToast(
                  patch.allowSpectators !== false
                    ? t("app.spectatorsEnabled")
                    : t("app.spectatorsDisabled"),
                );
              }
              if (patch.friendlyNicknames !== undefined) {
                const enabled = patch.friendlyNicknames === true;
                if (enabled) {
                  const roomLocale = getActiveUiLocale();
                  const roomEngine = roomEngineLoader.get();
                  for (const p of Object.values(room.players)) {
                    if (p.isHost || p.isBot) continue;
                    const playerLocale = guestUiLocales.get(p.id) ?? roomLocale;
                    if (typeof p.nicknameRerollsRemaining !== "number") {
                      p.nicknameRerollsRemaining = MAX_NICKNAME_REROLLS;
                    }
                    if (!isCuratedFriendlyNickname(p.nickname, playerLocale)) {
                      const candidate = pickUniqueFriendlyNickname(room.players, playerLocale, {
                        excludePlayerId: p.id,
                      });
                      p.nickname = roomEngine
                        ? roomEngine.disambiguateNickname(
                            candidate,
                            room.players,
                            p.id,
                            playerLocale,
                          )
                        : candidate;
                    }
                  }
                  if (room.spectators) {
                    const specNames: string[] = [];
                    for (const spec of Object.values(room.spectators)) {
                      const specLocale = guestUiLocales.get(spec.id) ?? roomLocale;
                      if (!isCuratedFriendlyNickname(spec.nickname, specLocale)) {
                        const candidate = pickUniqueFriendlyNickname(room.players, specLocale, {
                          excludeNicknames: specNames,
                        });
                        spec.nickname = roomEngine
                          ? roomEngine.disambiguateNickname(
                              candidate,
                              room.players,
                              undefined,
                              specLocale,
                            )
                          : candidate;
                      }
                      specNames.push(spec.nickname);
                    }
                  }
                }
                const friendlyNotice = enabled
                  ? t("app.friendlyNicknamesEnabled")
                  : t("app.friendlyNicknamesDisabled");
                showToast(friendlyNotice);
                announcePolite(friendlyNotice);
              }
              if (patch.finalRoundMultiplier !== undefined) {
                showToast(
                  patch.finalRoundMultiplier !== false
                    ? t("app.finalRoundMultiplierEnabled")
                    : t("app.finalRoundMultiplierDisabled"),
                );
              }
              persistRoomSettings(room.settings);
              broadcastHostRoom();
              lobbyView.patch(room, getEffectiveRoomPeerStatus());
            },
            onToggleHostPlays: (enabled, nick) => {
              if (!room || role !== "host") return;
              ensureHostPlayer(room, enabled, nick);
              if (!activeDailyChallenge && !isSoloSession) {
                saveHostSettings(room.settings);
              }
              broadcastHostRoom();
              lobbyView.patch(room, getEffectiveRoomPeerStatus());
            },
            onHostNicknameChange: (nick) => {
              if (!room || role !== "host") return;
              const trimmed = nick.trim().slice(0, 18);
              if (isSoloSession) {
                soloNicknameInputValue = nick.slice(0, 18);
                shell.setPreferredNickname(trimmed);
                savePlayerProfile({ nickname: trimmed || null });
                hostNickname = trimmed || t("app.defaultPlayerNick");
              } else {
                hostNickname = trimmed || getDefaultHostNickname();
              }
              const hId = hostPlayerIdFor(room.code);
              const hostPlayer = getOwnRecordValue(room.players, hId);
              if (hostPlayer) {
                const roomEngine = roomEngineLoader.get();
                hostPlayer.nickname = roomEngine
                  ? roomEngine.disambiguateNickname(
                      hostNickname,
                      room.players,
                      hId,
                      getActiveUiLocale(),
                    )
                  : hostNickname;
                broadcastHostRoom();
                lobbyView.patch(room, getEffectiveRoomPeerStatus());
              }
            },
            onUpdateAvatar: (nextAvatar) => {
              if (room?.phase !== "lobby") return;
              if (!isValidAvatarEmoji(nextAvatar.emoji) || !isValidAvatarColor(nextAvatar.color)) {
                return;
              }
              shell.setPreferredAvatar({ ...nextAvatar });
              savePlayerAvatar(shell.getPreferredAvatar());

              if (role === "host") {
                const hId = hostPlayerIdFor(room.code);
                const hostPlayer = getOwnRecordValue(room.players, hId);
                if (hostPlayer) {
                  hostPlayer.avatarEmoji = nextAvatar.emoji;
                  hostPlayer.avatarColor = nextAvatar.color;
                  broadcastHostRoom();
                  lobbyView.patch(room, getEffectiveRoomPeerStatus());
                }
                return;
              }

              if (role === "player" && localPlayerId && clientTransport) {
                clientTransport.updateAvatar?.(nextAvatar.emoji, nextAvatar.color);
                const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
                if (selfPlayer) {
                  selfPlayer.avatarEmoji = nextAvatar.emoji;
                  selfPlayer.avatarColor = nextAvatar.color;
                  lobbyView.patch(room, getEffectiveRoomPeerStatus());
                }
                patchCurrentPlayerSession({
                  avatarEmoji: nextAvatar.emoji,
                  avatarColor: nextAvatar.color,
                });
              }
            },
            onUpdateNickname: (nextNickname) => {
              if (room?.phase !== "lobby") return;
              if (room.settings.friendlyNicknames === true) return;
              if (role !== "player" || !localPlayerId || !clientTransport) return;
              const trimmed = nextNickname.trim().slice(0, 18);
              if (trimmed.length < 2) return;
              const sent = clientTransport.updateNickname?.(trimmed);
              if (sent === false) return;
              const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
              if (selfPlayer) {
                selfPlayer.nickname = trimmed;
                lobbyView.patch(room, getEffectiveRoomPeerStatus());
              }
              patchCurrentPlayerSession({ nickname: trimmed });
            },
            onRerollNickname: () => {
              if (room?.phase !== "lobby") return;
              if (room.settings.friendlyNicknames !== true) return;
              if (role !== "player" || !localPlayerId || !clientTransport) return;
              const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
              const remaining =
                typeof selfPlayer?.nicknameRerollsRemaining === "number"
                  ? selfPlayer.nicknameRerollsRemaining
                  : MAX_NICKNAME_REROLLS;
              if (remaining <= 0) return;
              clientTransport.rerollNickname?.();
            },
            onToggleReady: (ready) =>
              toggleLocalPlayerReady("lobby", ready, (nextRoom) =>
                lobbyView.patch(nextRoom, getEffectiveRoomPeerStatus()),
              ),
            onClaimSeat: (nextNickname, nextAvatar) => claimOpenSeat(nextNickname, nextAvatar),
            onAddBot: (count) => addBotsToRoom(count),
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
            onTransferHost: (pid) => handleManualHostTransfer(pid),
            onUnblockPlayer: (pid) => {
              unblockPlayerFromRoom(pid);
            },
            onUnblockAllPlayers: () => {
              unblockAllPlayersFromRoom();
            },
            onToggleRoomLock: () => toggleRoomLock(),
            onToggleHideRoomCode: () => toggleHideRoomCode(),
            onStartGame: () => startRound(),
            onSendReaction: isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
            onNotify: showToast,
            onReconnect: handleHostReconnect,
            onSwitchToParty: () => {
              if (!room) {
                createHostSession({ soloMode: false });
                return;
              }
              createHostSession({
                soloMode: false,
                preserveFromSolo: {
                  settings: { ...room.settings },
                  nickname: hostNickname,
                },
              });
            },
          },
          {
            soloMode: isSoloSession,
            blockedPlayers: role === "host" && !isSoloSession ? getActiveBlockedPlayers() : [],
            spectatorAvatar: role === "spectator" ? { ...shell.getPreferredAvatar() } : undefined,
            locale: getActiveUiLocale(),
            initialPresetName: activeLobbyPresetName || undefined,
            relayFailoverActive: isRelayFailoverActive(),
            hideRoomCode,
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "lobby",
            round: room.round,
            lobby: lobbyView,
          },
          lobbyView.element,
        );
        countdownScreenLoader.prefetch();
        inputScreenLoader.prefetch();
      };

      runDeferredModule(lobbyScreenLoader, mountLobby, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "countdown") {
      clearShadowGuess();
      const mountCountdown = (mod: typeof import("./screens/countdown")): void => {
        if (!isMountCurrent() || !room) return;
        const countdownView = mod.createCountdownScreen(
          room,
          Math.max(1, Math.ceil(room.roundRemainingMs / 1000) || room.settings.countdownSec),
          { locale: getActiveUiLocale(), dailyChallenge: Boolean(activeDailyChallenge) },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "countdown",
            round: room.round,
            countdown: countdownView,
          },
          countdownView.element,
        );
        inputScreenLoader.prefetch();
      };

      runDeferredModule(countdownScreenLoader, mountCountdown, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "input") {
      const mountInput = (mod: typeof import("./screens/input"), isAsync: boolean): void => {
        if (!isMountCurrent() || !room) return;
        const inputView = mod.createInputScreen(
          room,
          role,
          localPlayerId,
          {
            onSubmitGuess: (guess) => {
              if (!room) return false;
              const targetRound = room.round;
              if (role === "host" && localPlayerId) {
                recordHostSubmission(localPlayerId, targetRound, guess);
                return true;
              }
              if (role === "player" && clientTransport) {
                const wasAlreadySoundedThisRound = submittedSoundRound === targetRound;
                if (!wasAlreadySoundedThisRound) {
                  pendingPlayerSubmitRound = targetRound;
                }
                return clientTransport.submitGuess(targetRound, guess).then((delivered) => {
                  const playedDuringSync =
                    !wasAlreadySoundedThisRound && submittedSoundRound === targetRound;
                  if (pendingPlayerSubmitRound === targetRound) {
                    pendingPlayerSubmitRound = null;
                  }
                  if (
                    delivered &&
                    !isDisposed() &&
                    room &&
                    room.round === targetRound &&
                    !playedDuringSync
                  ) {
                    submittedSoundRound = targetRound;
                    playCue("submit");
                  }
                  return delivered;
                });
              }
              return false;
            },
            onFinishRoundEarly: () => {
              flushPendingBotGuesses();
              void finalizeRound({ flushPendingBots: true });
            },
            onTogglePause: () => {
              togglePauseRound();
            },
            onExtendTimer: () => {
              extendRoundTimer();
            },
            onRetryScoring: () => {
              retryFinalizeRound();
            },
            onSkipRound: () => {
              skipFailedRound();
            },
            onClaimSeat: () => claimOpenSeat(),
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
          },
          {
            soloMode: isSoloSession,
            dailyChallenge: activeDailyChallenge
              ? {
                  dateKey: activeDailyChallenge.dateKey,
                  puzzleNumber: activeDailyChallenge.puzzleNumber,
                  isArchive:
                    activeDailyChallenge.dateKey !==
                    getDailyDateKey(undefined, resolveGameCountry(room.settings.country)),
                }
              : false,
            locale: getActiveUiLocale(),
            isOffline: () => connectivity.isOffline(),
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "input",
            round: room.round,
            input: inputView,
          },
          inputView.element,
        );
        if (isAsync && room.phase === "input") {
          const totalMs = getInputTotalDurationMs(room);
          inputView.updateTimer(computeCurrentRemainingMs(), totalMs);
          if (!room.isPaused) {
            inputView.focusInput();
          }
        }
        resultsScreenLoader.prefetch();
        if (getCountryMeta(resolveGameCountry(room.settings.country)).hasInsightsData) {
          nameInsightsDataLoader.prefetch();
          nameInsightsCardLoader.prefetch();
        }
      };

      runDeferredModule(inputScreenLoader, mountInput, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "results") {
      const shouldSkipReveal = shell.isLocaleRerender();
      const mountResults = (mod: typeof import("./screens/results")): void => {
        if (!isMountCurrent() || !room) return;
        const resultsView = mod.createResultsScreen(
          room,
          role,
          localPlayerId,
          previousRanks,
          {
            onNextRound: () => advanceFromResults(),
            onPlayCue: playCue,
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
            onSendReaction: isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
            onRevealComplete: () => {
              if (room) {
                resultsRevealCompletedToken = room.roundToken;
              }
              startResultsAutoAdvanceIfEligible();
            },
            onTogglePauseAutoAdvance: () => togglePauseResultsAutoAdvance(),
            onExtendAutoAdvance: () => extendResultsAutoAdvance(),
            onSmartPauseAutoAdvance: (reason) => pauseResultsAutoAdvance(reason),
            onClearAutoAdvanceKickPause: () => clearResultsAutoAdvanceKickPauseReason(),
            onClaimSeat: () => claimOpenSeat(),
          },
          {
            soloMode: isSoloSession,
            dailyChallenge: Boolean(activeDailyChallenge),
            getAutoAdvancePauseReason: () => resultsAutoAdvancePauseReason,
            locale: getActiveUiLocale(),
            skipReveal: shouldSkipReveal,
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "results",
            round: room.round,
            results: resultsView,
          },
          resultsView.element,
        );
        if (room.phase === "results") {
          const totalMs = room.roundTotalDurationMs;
          const remainingMs = computeCurrentRemainingMs();
          if (totalMs > 0 || remainingMs > 0 || room.isPaused) {
            resultsView.patch(room);
            resultsView.updateAutoAdvanceTimer(remainingMs, totalMs);
          }
        }
        if (room.round >= room.settings.roundsCount) {
          podiumScreenLoader.prefetch();
        }
      };

      runDeferredModule(resultsScreenLoader, mountResults, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "podium") {
      clearShadowGuess();
      const mountPodium = (mod: typeof import("./screens/podium")): void => {
        if (!isMountCurrent() || !room) return;
        const shareUrl = sanitizeBaseUrl(publicBaseUrl) || CANONICAL_ORIGIN;
        const podiumCountry = room.settings.country ?? DEFAULT_COUNTRY_CODE;
        const soloCareerStats = isSoloSession
          ? (lastSoloPodiumRecord?.stats ?? loadSoloCareerStats(podiumCountry))
          : null;
        const resolvedDailyPodiumInfo: PodiumDailyChallengeInfo | null = lastDailyPodiumInfo
          ? lastDailyPodiumInfo.isArchive
            ? {
                ...lastDailyPodiumInfo,
                nextUnplayedDateKey: findNextUnplayedDailyDateKey(
                  getDailyDateKey(undefined, podiumCountry),
                  loadDailyChallengeState(undefined, podiumCountry).history,
                  { excludeDateKey: lastDailyPodiumInfo.dateKey },
                ),
              }
            : lastDailyPodiumInfo
          : null;
        const podiumView = mod.createPodiumScreen(
          room,
          role,
          localPlayerId,
          shareUrl,
          {
            onPlayAgain: () => {
              if (activeDailyChallenge) {
                createHostSession({ soloMode: true });
              } else {
                restartSameRoom();
              }
            },
            onReturnHome: () => {
              sound.unlock();
              requestRoomExit();
            },
            onOpenDailyHub: activeDailyChallenge
              ? (initialTab) =>
                  openDailyHubModalForCountry(
                    room?.settings.country ?? DEFAULT_COUNTRY_CODE,
                    initialTab,
                  )
              : undefined,
            onPlayTodayDaily: activeDailyChallenge
              ? () => startDailyChallengeSession(podiumCountry)
              : undefined,
            onPlayNextUnplayed: activeDailyChallenge
              ? (dateKey) => startDailyChallengeSession(podiumCountry, dateKey)
              : undefined,
            onNotify: showToast,
            onPlayCue: (cue) => playCue(cue),
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
            onToggleReady: (ready) =>
              toggleLocalPlayerReady("podium", ready, (nextRoom) => podiumView.patch(nextRoom)),
            onSendReaction: isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
            onInstallClick: () => {
              handleInstallAction();
            },
            onDismissInstallPrompt: () => {
              pwaInstall.dismissPodiumPrompt();
            },
            onOpenBackup: openStatsBackupModal
              ? () => {
                  openStatsBackupModal();
                }
              : undefined,
            onClaimSeat: () => claimOpenSeat(),
          },
          {
            soloMode: isSoloSession,
            locale: getActiveUiLocale(),
            soloCareerStats: activeDailyChallenge ? null : soloCareerStats,
            isNewBestScore:
              isSoloSession && !activeDailyChallenge
                ? Boolean(lastSoloPodiumRecord?.isNewBestScore)
                : false,
            isNewRarestName:
              isSoloSession && !activeDailyChallenge
                ? Boolean(lastSoloPodiumRecord?.isNewRarestName)
                : false,
            soloMatchRarestName:
              isSoloSession && !activeDailyChallenge ? lastSoloMatchRarest : undefined,
            dailyChallenge: resolvedDailyPodiumInfo,
            suppressCelebration: shell.isLocaleRerender(),
            installMode: pwaInstall.getState().mode,
            showInstallPrompt: pwaInstall.getState().canShowPodiumPrompt,
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "podium",
            round: room.round,
            podium: podiumView,
          },
          podiumView.element,
        );
      };

      runDeferredModule(podiumScreenLoader, mountPodium, handleScreenLoadError);
    }
  };

  const syncRoomHeaderChrome = (): void => {
    const inRoom = screen === "room" && room !== null;
    const isLobbyPhase = inRoom && room !== null && room.phase === "lobby";
    const showHeaderRoomPill = inRoom && !isSoloSession && !isLobbyPhase;
    headerRoomPill.hidden = !showHeaderRoomPill;
    const showHeaderLock = inRoom && role === "host" && !isSoloSession && !isLobbyPhase;
    headerLockBtn.hidden = !showHeaderLock;
    shell.syncShortcutsChrome();
    if (isLobbyPhase && activeInviteModal) {
      const modalToClose = activeInviteModal;
      activeInviteModal = null;
      if (shell.getActiveModal() === modalToClose) {
        shell.setActiveModal(null);
      }
      modalToClose.close();
    }
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement &&
      ((headerRoomPill.hidden && headerRoomPill.contains(activeEl)) ||
        (headerLockBtn.hidden && headerLockBtn.contains(activeEl)))
    ) {
      focusMountedScreen(true);
    }
    if (showHeaderLock && room) {
      const locked = Boolean(room.isLocked);
      if (locked !== lastHeaderLockState) {
        lastHeaderLockState = locked;
        const lockLabel = t("nav.lockRoom");
        syncToggleButton(headerLockBtn, {
          pressed: locked,
          ariaLabel: lockLabel,
          title: lockLabel,
        });
        headerLockBtn.dataset.roomLocked = String(locked);
        const lockBase =
          "min-h-[44px] min-w-[44px] px-0 lg:px-3.5 rounded-xl text-xs lg:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition";
        headerLockBtn.className = locked
          ? `${lockBase} bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/55 ring-1 ring-amber-400/40 text-amber-200`
          : `${lockBase} glass-pill hover:bg-slate-800/90 text-slate-200`;
        headerLockBtn.replaceChildren(
          icon(
            locked ? Lock : LockOpen,
            locked ? "w-4 h-4 text-amber-300 shrink-0" : "w-4 h-4 text-slate-300 shrink-0",
          ),
          el("span", {
            className: "hidden lg:inline whitespace-nowrap",
            text: lockLabel,
          }),
        );
      }
    }
    if (inRoom && room && !isSoloSession) {
      headerRoomCodeLabel.textContent = hideRoomCode ? "••••" : room.code;
      headerRoomPill.setAttribute(
        "aria-label",
        hideRoomCode ? t("nav.inviteAria") : t("nav.inviteCodeAria", { code: room.code }),
      );
      headerRoomPill.dataset.roomCodeHidden = String(hideRoomCode);
      headerRoomPill.setAttribute("title", t("nav.inviteTitle"));
      if (hideRoomCode && new URLSearchParams(window.location.search).has("room")) {
        updateUrlRoomParam(null);
      }
      const roomEngine = roomEngineLoader.get();
      const spectatorCount = roomEngine
        ? roomEngine.getConnectedSpectatorCount(room)
        : Object.values(room.spectators ?? {}).filter((s) => s.connected).length;
      headerSpectatorPill.hidden = spectatorCount <= 0;
      if (spectatorCount > 0) {
        headerSpectatorCountLabel.textContent = t("nav.specs", { count: spectatorCount });
        headerSpectatorPill.setAttribute(
          "aria-label",
          spectatorCount === 1
            ? t("nav.specsOneAria")
            : t("nav.specsAria", { count: spectatorCount }),
        );
      } else {
        headerSpectatorCountLabel.textContent = "";
      }
      if (lastAnnouncedSpectatorCount === null) {
        lastAnnouncedSpectatorCount = spectatorCount;
      } else if (lastAnnouncedSpectatorCount !== spectatorCount) {
        lastAnnouncedSpectatorCount = spectatorCount;
        announcePolite(
          spectatorCount === 0
            ? t("nav.specsNoneAria")
            : spectatorCount === 1
              ? t("nav.specsOneAria")
              : t("nav.specsAria", { count: spectatorCount }),
        );
      }
    } else {
      headerRoomCodeLabel.textContent = "";
      headerSpectatorPill.hidden = true;
      headerSpectatorCountLabel.textContent = "";
      lastAnnouncedSpectatorCount = null;
    }
    syncBlockedPlayersChrome();
    syncHostStatusBanner();
  };

  const handleGlobalKeyDown = (
    ev: KeyboardEvent,
    target: HTMLElement | null,
    isEditableTarget: boolean,
  ): void => {
    // Host presentation shortcuts (layout-independent via ev.code)
    if (
      role !== "host" ||
      screen !== "room" ||
      !room ||
      reconnectOverlay ||
      ev.ctrlKey ||
      ev.metaKey ||
      ev.altKey ||
      isEditableTarget
    ) {
      return;
    }

    if (shell.getActiveModal() || modalRoot.querySelector("dialog[open]")) {
      return;
    }

    const singleKeyEnabled = shell.isSingleKeyShortcutsEnabled();
    const isSpaceKey = singleKeyEnabled && !ev.shiftKey && ev.code === "Space";
    const isEnterKey = !ev.shiftKey && (ev.code === "Enter" || ev.code === "NumpadEnter");
    const isInteractiveTriggerFocused = Boolean(
      target?.closest('button, a, summary, [role="button"]'),
    );

    if (room.phase === "lobby") {
      if (isEnterKey && !isInteractiveTriggerFocused) {
        const startBtn = screenMount.querySelector<HTMLButtonElement>("#btn-start-game");
        if (startBtn && !startBtn.disabled) {
          ev.preventDefault();
          startBtn.click();
        }
      }
      return;
    }

    if (room.phase === "input") {
      if (!singleKeyEnabled || activeDailyChallenge) return;
      if (!ev.shiftKey && ev.code === "KeyP") {
        if (!room.isFinalizingRound) {
          ev.preventDefault();
          togglePauseRound();
        }
        return;
      }
      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (!room.isFinalizingRound && roundExtensionsUsed < MAX_ROUND_EXTENSIONS) {
          ev.preventDefault();
          extendRoundTimer();
        }
      }
      return;
    }

    if (room.phase === "results") {
      if ((isSpaceKey || isEnterKey) && !isInteractiveTriggerFocused) {
        if (mountedView?.results?.skipReveal()) {
          ev.preventDefault();
          return;
        }
        const nextRoundBtn = screenMount.querySelector<HTMLButtonElement>("#btn-next-round");
        if (
          resultsRevealCompletedToken === room.roundToken &&
          nextRoundBtn &&
          !nextRoundBtn.disabled
        ) {
          ev.preventDefault();
          advanceFromResults();
        }
        return;
      }

      if (!singleKeyEnabled) return;

      const isResultsAutoAdvanceActive =
        resultsRevealCompletedToken === room.roundToken &&
        canAutoAdvanceFromResults(room) &&
        (room.roundTotalDurationMs > 0 || phaseTimerInterval !== null || Boolean(room.isPaused));

      if (!ev.shiftKey && ev.code === "KeyP") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          togglePauseResultsAutoAdvance();
        }
        return;
      }

      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          extendResultsAutoAdvance();
        }
      }
      return;
    }

    if (room.phase === "podium") {
      if ((isSpaceKey || isEnterKey) && !isInteractiveTriggerFocused) {
        const playAgainBtn = screenMount.querySelector<HTMLButtonElement>("#btn-play-again");
        if (playAgainBtn && !playAgainBtn.disabled) {
          ev.preventDefault();
          playAgainBtn.click();
        }
      }
    }
  };

  const handleBeforeUnload = (ev: BeforeUnloadEvent): void => {
    flushPendingHostStorageSave();
    if (isSoloSession) {
      persistSoloDailyCheckpointNow();
    }
    if (screen === "room" && room !== null && room.phase !== "lobby" && room.phase !== "podium") {
      ev.preventDefault();
    }
  };

  const handlePageHide = (): void => {
    flushPendingHostStorageSave();
    if (isSoloSession) {
      persistSoloDailyCheckpointNow();
    }
  };

  const handlePopState = (): void => {
    if (isDisposed() || screen !== "room" || !hasRoomHistoryGuard) {
      return;
    }
    if (!room || (isSoloSession && (room.phase === "lobby" || room.phase === "podium"))) {
      hasRoomHistoryGuard = false;
      exitRoomToHome();
      return;
    }
    pushRoomHistoryGuard();
    if (!modalRoot.querySelector("#modal-exit-confirm")) {
      requestRoomExit();
    }
  };

  const handleConnectivityChange = (online: boolean): void => {
    if (screen === "room" && room !== null && !isSoloSession) {
      if (!online && role === "host") {
        hostHadConnectionDrop = true;
      } else if (online && role === "host" && hostTransport) {
        hostHadConnectionDrop = true;
        hostTransport.reconnect();
      } else if (online && (role === "player" || role === "spectator") && clientTransport) {
        const { state, reason } = clientTransport.reconnectState;
        if (state === "reconnecting" || (state === "offline" && reason !== "room_closed")) {
          clientTransport.reconnect();
        }
      }
      mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
      syncHostStatusBanner();
    }
  };

  const handlePwaInstallChange = (
    installState: ReturnType<PwaInstallController["getState"]>,
  ): void => {
    mountedView?.podium?.setInstallPromptState(installState.mode, installState.canShowPodiumPrompt);
  };

  const handleLocaleChange = (helpers: {
    readDraft: (selector: string) => string;
    restoreDraft: (selector: string, value: string) => void;
    runLocaleRerender: (fn: () => void) => void;
  }): void => {
    const draftGuess = helpers.readDraft("#inp-guess");
    const shadowGuessEl = root.querySelector<HTMLInputElement>("#inp-shadow-guess");
    const draftShadowGuess = shadowGuessEl ? shadowGuessEl.value : null;
    const customPresetNameEl = root.querySelector<HTMLInputElement>("#inp-custom-preset-name");
    const draftCustomPresetName = customPresetNameEl ? customPresetNameEl.value : null;
    const hostNickEl = root.querySelector<HTMLInputElement>("#inp-host-nick");
    const draftHostNick =
      hostNickEl && (hostNickEl.value === "" || !relocalizeDefaultNickname(hostNickEl.value))
        ? hostNickEl.value
        : null;
    const guestNickEl = root.querySelector<HTMLInputElement>("#inp-guest-nick");
    const draftGuestNick = guestNickEl ? guestNickEl.value : null;
    const specNickEl = root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick");
    const draftSpecNick = specNickEl ? specNickEl.value : null;

    const nextDefaultHostNick = relocalizeDefaultNickname(hostNickname);
    if (nextDefaultHostNick) {
      hostNickname = nextDefaultHostNick;
    }

    const rerenderForLocale = (): void => {
      unmountCurrentView();
      helpers.runLocaleRerender(() => {
        syncScreenView();
      });
    };

    if (role === "host" && room) {
      let roomPlayersChanged = false;
      const hId = hostPlayerIdFor(room.code);
      const hostPlayer = getOwnRecordValue(room.players, hId);
      if (hostPlayer) {
        const nextPlayerDefaultNick = relocalizeDefaultNickname(hostPlayer.nickname);
        if (nextPlayerDefaultNick && nextPlayerDefaultNick !== hostPlayer.nickname) {
          const roomEngine = roomEngineLoader.get();
          hostPlayer.nickname = roomEngine
            ? roomEngine.disambiguateNickname(
                nextPlayerDefaultNick,
                room.players,
                hId,
                getActiveUiLocale(),
              )
            : nextPlayerDefaultNick;
          roomPlayersChanged = true;
        }
      }

      if (
        Object.values(room.players).some((p) => p.isBot) &&
        relocalizeHostBots(
          room.settings.country,
          () => {
            if (
              room &&
              screen === "room" &&
              (room.phase === "results" || room.phase === "podium")
            ) {
              rerenderForLocale();
            } else {
              patchActiveRoomView();
            }
          },
          "locale_relocalize",
        )
      ) {
        roomPlayersChanged = true;
      }

      if (roomPlayersChanged) {
        syncStoredPlayerNicknames(room);
        broadcastHostRoom();
      }
    }

    lastHeaderLockState = null;
    if (screen === "room") {
      if (mountedView?.recovery) {
        syncHeaderChrome();
        syncDocumentTitle();
      } else {
        rerenderForLocale();
      }
    }

    if (draftGuess) helpers.restoreDraft("#inp-guess", draftGuess);
    if (draftShadowGuess !== null) {
      if (!root.querySelector<HTMLInputElement>("#inp-shadow-guess")) {
        root.querySelector<HTMLButtonElement>("#btn-edit-shadow-guess")?.click();
      }
      helpers.restoreDraft("#inp-shadow-guess", draftShadowGuess);
    }
    if (draftCustomPresetName !== null) {
      helpers.restoreDraft("#inp-custom-preset-name", draftCustomPresetName);
    }
    if (draftHostNick !== null) helpers.restoreDraft("#inp-host-nick", draftHostNick);
    if (draftGuestNick !== null) {
      if (!root.querySelector<HTMLInputElement>("#inp-guest-nick")) {
        root.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.click();
      }
      helpers.restoreDraft("#inp-guest-nick", draftGuestNick);
    }
    if (draftSpecNick !== null) helpers.restoreDraft("#inp-spectator-claim-nick", draftSpecNick);

    if (reconnectOverlay && latestReconnectOverlayState) {
      const overlayState = latestReconnectOverlayState;
      reconnectOverlay.close();
      reconnectOverlay = null;
      setReconnectOverlayVisible(true, {
        state: overlayState.status === "offline" ? "offline" : overlayState.status,
        attempt: overlayState.attempt ?? 0,
        maxAttempts: overlayState.maxAttempts ?? 3,
        reason: overlayState.reason ?? null,
      });
    }
  };

  // Keep variable referenced for host disconnect state inspection
  void hostDisconnected;

  const hasActiveUnpersistedSession = (): boolean =>
    !isDisposed() &&
    screen === "room" &&
    room !== null &&
    (isSoloSession || activeDailyChallenge !== null) &&
    !hasPersistedSoloDailyCheckpoint;

  const hasActiveRoomSession = (): boolean => !isDisposed() && screen === "room" && room !== null;

  const dispose = (): void => {
    screenMountGeneration += 1;
    transportGeneration += 1;
    hostSessionGeneration += 1;
    reconnectOverlayWanted = false;
    latestReconnectOverlayState = null;
    cancelPendingHostStorageSave();
    clearBlockedPlayersExpiryTimer();
    stopActiveConfetti();
    sound.stopMusic();
    activeInviteModal = null;
    activeBlockedPlayersModal = null;
    unmountCurrentView();
    reactionOverlay?.dispose();
    reactionOverlay = null;
    hostStatusBanner?.element.remove();
    hostStatusBanner = null;
    teardownTransports();
  };

  return {
    createHostSession,
    resumeHostSession,
    resumeSoloDailyCheckpoint,
    joinExistingRoom,
    startDailyChallengeSession,
    acceptDailyChallenge,
    requestRoomExit,
    openInviteModalForCurrentRoom,
    openBlockedPlayersModalForCurrentRoom,
    toggleRoomLock,
    clearHostSessionAndCancel,
    isInRoom: () => screen === "room" && room !== null,
    getRoomSnapshot: () => ({
      phase: room?.phase ?? null,
      round: room?.round ?? 0,
      roundsCount: room?.settings.roundsCount ?? 0,
      isSoloSession,
      isDailyChallenge: activeDailyChallenge !== null,
      country: room ? resolveGameCountry(room.settings.country) : null,
      role: screen === "room" && room !== null ? role : null,
    }),
    getDefaultDbCount: () => dbByCountry.get(DEFAULT_COUNTRY_CODE)?.getCount() ?? null,
    hasReconnectOverlay: () => Boolean(reconnectOverlay),
    hasRecoveryView: () => Boolean(mountedView?.recovery),
    hasActiveUnpersistedSession,
    hasActiveRoomSession,
    resolveHomeErrorMessage: (error) => resolveHomeErrorMessage(error),
    syncRoomHeaderChrome,
    syncRoomView: syncScreenView,
    handleGlobalKeyDown,
    handleBeforeUnload,
    handlePageHide,
    handlePopState,
    handleConnectivityChange,
    handlePwaInstallChange,
    handleLocaleChange,
    dispose,
  };
}
