/**
 * Shared types, sliced AppShellContext sub-interfaces, mutable session state,
 * constants, and pure helpers for `src/ui/session/` sub-controllers.
 */

import type { SoundController } from "@/audio";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import type { SoloChallengeConstraintMode } from "@/engine/soloSeedFormat";
import type { TranslationKey } from "@/i18n";
import { t } from "@/i18n";
import type { ClientTransport } from "@/network/clientTransport";
import type { HostTransport } from "@/network/hostTransport";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import type { SavedSoloDailyCheckpoint } from "@/network/storage/checkpoints";
import type { loadPlayerSession, SavedHostSession } from "@/network/storage/sessions";
import type { SoloMatchRecordResult } from "@/network/storage/soloStats";
import type { DailyChallengeDeepLink, SoloChallengeDeepLink, SoloRarestNameRecord } from "@/types";
import {
  type AppRole,
  type AppScreen,
  type ConstraintId,
  type GameCountry,
  type GameSettings,
  type HostToClientMessage,
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isValidReconnectToken,
  type PeerStatus,
  type PlayerAvatar,
  type RoomState,
  type RoundPhase,
  resolveGameCountry,
  type UiLocale,
} from "@/types";
import { sanitizeRoomCode } from "@/typesValidators";
import type { ScreenRecoveryCardView } from "../components/screenRecoveryCard";
import type { ConnectivityController } from "../connectivity";
import type { ModalHandle } from "../exitConfirmDialog";
import type { LazyModuleLoader } from "../lazyLoader";
import type { PwaInstallController } from "../pwaInstall";
import type { CountdownView } from "../screens/countdown";
import type { InputView } from "../screens/input";
import type { LobbyView } from "../screens/lobby";
import type { PodiumDailyChallengeInfo, PodiumView } from "../screens/podium";
import type { ResultsView } from "../screens/results";
import type { ActiveRoundTimerState, HomeJoinErrorField } from "../sessionTypes";
import type { OfflinePackReadinessByCountry } from "../shell/offlinePack";
import type { ToastController } from "../shell/toastController";
import type { SwUpdateCoordinator } from "../swUpdate";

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
  soloChallenge?: SoloChallengeDeepLink | null;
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
  getOfflinePackReadiness?: () => OfflinePackReadinessByCountry;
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
  clearPendingSoloChallenge: () => void;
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
  openDeferredModal: <T>(options: {
    loader: LazyModuleLoader<T>;
    guard?: () => boolean;
    open: (mod: T) => ModalHandle | null;
    reopenForLocale?: () => void;
    preserveSoloPauseOnReplace?: boolean;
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
  acceptSoloChallenge: (challenge: SoloChallengeDeepLink) => void;
  requestRoomExit: () => void;
  openInviteModalForCurrentRoom: () => void;
  openBlockedPlayersModalForCurrentRoom: () => void;
  toggleRoomLock: () => void;
  clearHostSessionAndCancel: () => void;
  isInRoom: () => boolean;
  getRoomSnapshot: () => RoomSnapshot;
  getActiveRoundTimerState: () => ActiveRoundTimerState | null;
  pauseSoloRoundForModal: () => boolean;
  resumeSoloRoundFromModal: () => boolean;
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
  setOfflinePackReadiness: (readiness: OfflinePackReadinessByCountry) => void;
  handlePwaInstallChange: (installState: ReturnType<PwaInstallController["getState"]>) => void;
  handleLocaleChange: (helpers: {
    readDraft: (selector: string) => string;
    restoreDraft: (selector: string, value: string) => void;
    runLocaleRerender: (fn: () => void) => void;
  }) => void;
  dispose: () => void;
}

/* -------------------------------------------------------------------------- */
/* Internal Sub-Interfaces Sliced from AppShellContext                        */
/* -------------------------------------------------------------------------- */

export interface SessionDomRefs {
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
}

export interface SessionServices {
  toastController: ToastController;
  connectivity: ConnectivityController;
  sound: SoundController;
  pwaInstall: PwaInstallController;
  swUpdate: SwUpdateCoordinator;
  reloadPage: () => void;
  publicBaseUrl: string;
  isDisposed: () => boolean;
  getActiveUiLocale: () => UiLocale;
  getOfflinePackReadiness?: () => OfflinePackReadinessByCountry;
  isSingleKeyShortcutsEnabled: () => boolean;
}

export interface SessionProfileBridge {
  getSelectedHomeCountry: () => GameCountry;
  setSelectedHomeCountry: (country: GameCountry) => void;
  getPreferredAvatar: () => PlayerAvatar;
  setPreferredAvatar: (avatar: PlayerAvatar) => void;
  getPreferredNickname: () => string;
  setPreferredNickname: (nickname: string) => void;
  clearPendingDailyChallenge: () => void;
  clearPendingSoloChallenge: () => void;
  getPendingRulePreset: () => RulePresetDeepLink | null;
  clearPendingRulePreset: () => void;
  prefetchDeferredEnglishIfNeeded: () => void;
  updateUrlCountryParam: (country: GameCountry | null) => void;
  updateUrlRoomParam: (roomCode: string | null) => void;
  clearUrlDailyParams: () => void;
}

export interface SessionHomeBridge {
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
}

export interface SessionChromeBridge {
  focusMountedScreen: (shouldFocus: boolean) => void;
  resetWindowScroll: () => void;
  syncHeaderChrome: () => void;
  syncHeaderStatusStrip: () => void;
  syncDocumentTitle: () => void;
  syncUpdateToastVisibility: (forceRefreshCopy?: boolean) => void;
  syncShortcutsChrome: () => void;
  handleInstallAction: () => void;
}

export interface SessionModalBridge {
  closeActiveModal: () => void;
  openDeferredModal: AppShellContext["openDeferredModal"];
  getActiveModal: () => ModalHandle | null;
  setActiveModal: (modal: ModalHandle | null, reopenForLocale?: (() => void) | null) => void;
  clearActiveModalState: () => void;
  bumpModalGeneration: () => void;
  openTodayDailySummaryModal: AppShellContext["openTodayDailySummaryModal"];
  openDailyHubModalForCountry: AppShellContext["openDailyHubModalForCountry"];
  openStatsBackupModal?: AppShellContext["openStatsBackupModal"];
}

interface SlicedAppShellContext {
  dom: SessionDomRefs;
  services: SessionServices;
  profile: SessionProfileBridge;
  home: SessionHomeBridge;
  chrome: SessionChromeBridge;
  modals: SessionModalBridge;
}

export function sliceAppShellContext(shell: AppShellContext): SlicedAppShellContext {
  return {
    dom: {
      root: shell.root,
      auroraLayer: shell.auroraLayer,
      screenMount: shell.screenMount,
      toastRegion: shell.toastRegion,
      modalRoot: shell.modalRoot,
      headerRoomPill: shell.headerRoomPill,
      headerRoomCodeLabel: shell.headerRoomCodeLabel,
      headerLockBtn: shell.headerLockBtn,
      headerSpectatorPill: shell.headerSpectatorPill,
      headerSpectatorCountLabel: shell.headerSpectatorCountLabel,
      headerBlockedPlayersBtn: shell.headerBlockedPlayersBtn,
      headerBlockedPlayersLabel: shell.headerBlockedPlayersLabel,
    },
    services: {
      toastController: shell.toastController,
      connectivity: shell.connectivity,
      sound: shell.sound,
      pwaInstall: shell.pwaInstall,
      swUpdate: shell.swUpdate,
      reloadPage: shell.reloadPage,
      publicBaseUrl: shell.publicBaseUrl,
      isDisposed: () => shell.isDisposed(),
      getActiveUiLocale: shell.getActiveUiLocale,
      getOfflinePackReadiness: shell.getOfflinePackReadiness,
      isSingleKeyShortcutsEnabled: shell.isSingleKeyShortcutsEnabled,
    },
    profile: {
      getSelectedHomeCountry: shell.getSelectedHomeCountry,
      setSelectedHomeCountry: shell.setSelectedHomeCountry,
      getPreferredAvatar: shell.getPreferredAvatar,
      setPreferredAvatar: shell.setPreferredAvatar,
      getPreferredNickname: shell.getPreferredNickname,
      setPreferredNickname: shell.setPreferredNickname,
      clearPendingDailyChallenge: shell.clearPendingDailyChallenge,
      clearPendingSoloChallenge: shell.clearPendingSoloChallenge,
      getPendingRulePreset: shell.getPendingRulePreset,
      clearPendingRulePreset: shell.clearPendingRulePreset,
      prefetchDeferredEnglishIfNeeded: shell.prefetchDeferredEnglishIfNeeded,
      updateUrlCountryParam: shell.updateUrlCountryParam,
      updateUrlRoomParam: shell.updateUrlRoomParam,
      clearUrlDailyParams: shell.clearUrlDailyParams,
    },
    home: {
      clearDeepLinkState: shell.clearDeepLinkState,
      clearHomeDeepLink: shell.clearHomeDeepLink,
      clearHomeResumeSession: shell.clearHomeResumeSession,
      setHomeOffline: shell.setHomeOffline,
      getIsJoining: shell.getIsJoining,
      getHomeError: shell.getHomeError,
      setHomeJoinState: shell.setHomeJoinState,
      updateHomeJoinStatus: shell.updateHomeJoinStatus,
      isLocaleRerender: shell.isLocaleRerender,
      hasMountedHomeView: shell.hasMountedHomeView,
      unmountHomeView: shell.unmountHomeView,
      showHomeScreen: shell.showHomeScreen,
    },
    chrome: {
      focusMountedScreen: shell.focusMountedScreen,
      resetWindowScroll: shell.resetWindowScroll,
      syncHeaderChrome: shell.syncHeaderChrome,
      syncHeaderStatusStrip: shell.syncHeaderStatusStrip,
      syncDocumentTitle: shell.syncDocumentTitle,
      syncUpdateToastVisibility: shell.syncUpdateToastVisibility,
      syncShortcutsChrome: shell.syncShortcutsChrome,
      handleInstallAction: shell.handleInstallAction,
    },
    modals: {
      closeActiveModal: shell.closeActiveModal,
      openDeferredModal: shell.openDeferredModal,
      getActiveModal: shell.getActiveModal,
      setActiveModal: shell.setActiveModal,
      clearActiveModalState: shell.clearActiveModalState,
      bumpModalGeneration: shell.bumpModalGeneration,
      openTodayDailySummaryModal: shell.openTodayDailySummaryModal,
      openDailyHubModalForCountry: shell.openDailyHubModalForCountry,
      openStatsBackupModal: shell.openStatsBackupModal,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Shared Mutable Session State                                               */
/* -------------------------------------------------------------------------- */

interface ActiveDailyChallenge {
  dateKey: string;
  puzzleNumber: number;
  constraints: readonly ConstraintId[];
  challenger?: DailyChallengeDeepLink | null;
}

interface ActiveSoloChallenge {
  seed: string;
  country: GameCountry;
  roundsCount: 3 | 5 | 7;
  constraintMode: SoloChallengeConstraintMode;
  constraints: readonly ConstraintId[];
  challenger?: SoloChallengeDeepLink | null;
}

export interface MountedRoomView {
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

export interface PhaseMountContext {
  viewKey: string;
  isSeatClaimRemount: boolean;
  isMountCurrent: () => boolean;
  finishRoomMount: (nextView: MountedRoomView, element: HTMLElement) => void;
  handleScreenLoadError: () => void;
  toggleLocalPlayerReady: (
    expectedPhase: "lobby" | "podium",
    ready: boolean,
    patchView: (nextRoom: RoomState) => void,
  ) => void;
}

export interface SessionState {
  screen: AppScreen;
  role: AppRole;
  room: RoomState | null;
  localPlayerId: string | null;
  hostNickname: string;
  isSoloSession: boolean;
  activeDailyChallenge: ActiveDailyChallenge | null;
  activeSoloChallenge: ActiveSoloChallenge | null;
  hasPersistedSoloDailyCheckpoint: boolean;
  restoredCheckpointOutcomes: DailyRoundOutcome[];
  lastDailyPodiumInfo: PodiumDailyChallengeInfo | null;
  soloNicknameInputValue: string;
  lastSoloPodiumRecord: SoloMatchRecordResult | null;
  lastSoloMatchRarest: SoloRarestNameRecord | null;
  peerStatus: PeerStatus;
  hostDisconnected: boolean;
  hostHadConnectionDrop: boolean;
  previousRanks: Map<string, number>;
  hasRoomHistoryGuard: boolean;
  activeLobbyPresetName: string;
  hostTransport: HostTransport | null;
  clientTransport: ClientTransport | null;
  guestUiLocales: Map<string, UiLocale>;
  pendingPlayerSubmitRound: number | null;
  submittedSoundRound: number;
  mountedView: MountedRoomView | null;
  roundStartGuardGeneration: number;
  pendingFlushBotsOnRetry: boolean;
}

export function createInitialSessionState(): SessionState {
  return {
    screen: "home",
    role: "host",
    room: null,
    localPlayerId: null,
    hostNickname: getDefaultHostNickname(),
    isSoloSession: false,
    activeDailyChallenge: null,
    activeSoloChallenge: null,
    hasPersistedSoloDailyCheckpoint: false,
    restoredCheckpointOutcomes: [],
    lastDailyPodiumInfo: null,
    soloNicknameInputValue: "",
    lastSoloPodiumRecord: null,
    lastSoloMatchRarest: null,
    peerStatus: "idle",
    hostDisconnected: false,
    hostHadConnectionDrop: false,
    previousRanks: new Map(),
    hasRoomHistoryGuard: false,
    activeLobbyPresetName: "",
    hostTransport: null,
    clientTransport: null,
    guestUiLocales: new Map(),
    pendingPlayerSubmitRound: null,
    submittedSoundRound: -1,
    mountedView: null,
    roundStartGuardGeneration: 0,
    pendingFlushBotsOnRetry: false,
  };
}

/* -------------------------------------------------------------------------- */
/* Shared Constants & Pure Helpers                                            */
/* -------------------------------------------------------------------------- */

export const JOIN_TIMEOUT_MS = 18_000;
export const ROUND_EXTENSION_MS = 15_000;
export const MAX_ROUND_EXTENSIONS = 3;
export const HOST_STORAGE_DEBOUNCE_MS = 250;
export const KICK_BLOCKLIST_TTL_MS = 5 * 60 * 1000;

export const CLAIMABLE_SEAT_PHASES = new Set<RoomState["phase"]>([
  "lobby",
  "input",
  "results",
  "podium",
]);

export function getDefaultHostNickname(): string {
  return t("role.host");
}

export function getDefaultSpectatorNickname(): string {
  return t("role.spectator");
}

export function hostPlayerIdFor(code: string): string {
  return `host_${code}`;
}

export function isReactionPhase(phase: RoundPhase | null | undefined): boolean {
  return phase === "lobby" || phase === "results" || phase === "podium";
}

export function isActiveMatchPhaseForBlockedSheet(phase: RoundPhase | null | undefined): boolean {
  return phase === "input" || phase === "finalizing" || phase === "results" || phase === "podium";
}

export function countActivePlayers(targetRoom: RoomState): number {
  return Object.values(targetRoom.players).filter((p) => p.connected || p.isBot).length;
}

export function didCoreMatchRulesChange(prev: GameSettings, next: GameSettings): boolean {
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
}

export interface JoinExistingRoomOptions {
  allowFreshFallback?: boolean;
  asSpectator?: boolean;
  rejoinPlayerId?: string;
  rejoinReconnectToken?: string;
}

export function resolveJoinCredentials(
  code: string,
  asSpectator: boolean,
  options: JoinExistingRoomOptions,
  loadLatestSession: typeof loadPlayerSession,
): {
  isRejoin: boolean;
  playerId: string;
  savedReconnectToken: string | undefined;
  latestSession: ReturnType<typeof loadPlayerSession>;
} {
  const explicitRejoinId =
    typeof options.rejoinPlayerId === "string" &&
    isSafeIdentifier(options.rejoinPlayerId, 2, 64) &&
    !isReservedLocalPlayerId(options.rejoinPlayerId)
      ? options.rejoinPlayerId
      : undefined;
  const explicitRejoinToken =
    explicitRejoinId && isValidReconnectToken(options.rejoinReconnectToken)
      ? options.rejoinReconnectToken
      : undefined;
  if (explicitRejoinId && explicitRejoinToken) {
    return {
      isRejoin: true,
      playerId: explicitRejoinId,
      savedReconnectToken: explicitRejoinToken,
      latestSession: null,
    };
  }
  const latestSession = loadLatestSession();
  const savedSessionRoleMatches = asSpectator
    ? latestSession?.role === "spectator"
    : latestSession?.role !== "spectator";
  const isRejoin = Boolean(
    latestSession &&
      savedSessionRoleMatches &&
      sanitizeRoomCode(latestSession.roomCode) === code &&
      isValidReconnectToken(latestSession.reconnectToken),
  );
  return {
    isRejoin,
    playerId: isRejoin && latestSession ? latestSession.playerId : generatePlayerId(),
    savedReconnectToken: isRejoin && latestSession ? latestSession.reconnectToken : undefined,
    latestSession,
  };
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
