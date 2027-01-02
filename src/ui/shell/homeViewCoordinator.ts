/**
 * Home screen view coordinator for the Namesis shell.
 *
 * Owns:
 * - `sync`, `unmount`, and `rerender` lifecycle for the Home screen
 * - Storage reads for saved sessions, checkpoints, daily history, solo stats,
 *   preferences, and player profile used to build Home screen view models
 * - First-visit inline rarity strip eligibility and dismissal
 * - All Home screen user-action callbacks
 */

import { NAMES_DB_COUNT } from "@/data/namesMeta";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import {
  clearDailyCheckpoint,
  clearSoloCheckpoint,
  loadDailyCheckpoint,
  loadSoloCheckpoint,
} from "@/network/storage/checkpoints";
import { getBrowserStorage } from "@/network/storage/core";
import {
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import { saveHostSettings } from "@/network/storage/hostSettings";
import {
  hasPriorGameplayHistory,
  hasSeenHowToPlay,
  loadHideRoomCodePreference,
  markHowToPlaySeen,
  saveHomeCountry,
} from "@/network/storage/preferences";
import { loadPlayerProfile, savePlayerAvatar, savePlayerProfile } from "@/network/storage/profile";
import {
  clearHostSession,
  clearPlayerSession,
  loadHostSession,
  loadPlayerSession,
} from "@/network/storage/sessions";
import { loadSoloCareerStats } from "@/network/storage/soloStats";
import { setRumScreenPhase } from "@/telemetry/bootBridge";
import {
  type DailyChallengeDeepLink,
  type GameCountry,
  type PlayerAvatar,
  resolveGameCountry,
  type SoloChallengeDeepLink,
} from "@/types";
import { sanitizeRoomCode } from "@/typesValidators";
import type { PwaInstallController } from "../pwaInstall";
import { createHomeScreen, type HomeScreenView } from "../screens/home";
import type { SessionController } from "../sessionController";
import type { HomeJoinErrorField } from "../sessionTypes";
import type { SwUpdateCoordinator } from "../swUpdate";
import type { OfflinePackReadinessByCountry } from "./offlinePack";
import {
  clearUrlDailyParams,
  clearUrlPresetParams,
  updateUrlCountryParam,
  updateUrlRoomParam,
} from "./urlAndTitle";

interface HomeShellState {
  cc: GameCountry;
  join: boolean;
  errF: HomeJoinErrorField;
  spec: boolean;
  specN: number;
  av: PlayerAvatar;
  nick: string;
  code: string;
  deep: boolean;
  pack: OfflinePackReadinessByCountry;
}

interface HomeDeepLinks {
  readonly hasAnyDeepLink: boolean;
  daily: DailyChallengeDeepLink | null;
  solo: SoloChallengeDeepLink | null;
  preset: RulePresetDeepLink | null;
  presetSaved: boolean;
  clearSolo: () => void;
  clearPreset: () => void;
}

interface HomeSessionBridge {
  get: () => SessionController | null;
  withSession: (
    action: (ctrl: SessionController) => void,
    opts?: { isJoiningAction?: boolean; markSeen?: boolean; prefetch?: () => void },
  ) => void;
  startDaily: (country?: GameCountry, targetDateKey?: string, markSeen?: boolean) => void;
  prefetch: (kind: "solo" | "daily" | "host" | "join" | "deep", country?: GameCountry) => void;
}

interface HomeModalActions {
  openTodayDailySummaryModal: (country: GameCountry) => void;
  openDailyHubModalForCountry: (country: GameCountry) => void;
  handleInstallAction: () => void;
  openPrivacyNoticeModal: () => void;
  openHowToPlayModalForCurrentContext: () => void;
}

interface HomeViewCoordinatorDeps {
  st: HomeShellState;
  root: HTMLElement;
  auroraLayer: HTMLElement;
  screenMount: HTMLElement;
  pwaInstall: PwaInstallController;
  swUpdate: SwUpdateCoordinator;
  conn: { isOffline: () => boolean };
  hdr: { syncHeaderChrome: () => void };
  toast: { showToast: (message: string) => void; handleScreenUnmount: () => void };
  links: HomeDeepLinks;
  bridge: HomeSessionBridge;
  modals: HomeModalActions;
  errMsg: () => string;
  syncDocumentTitle: () => void;
  syncUpdateToastVisibility: () => void;
  resetWindowScroll: () => void;
  focusMountedScreen: (shouldFocus: boolean) => void;
  syncPrefetch: (country: GameCountry) => void;
}

interface HomeViewCoordinator {
  sync: () => void;
  unmount: () => void;
  rerender: () => void;
  view: () => HomeScreenView | null;
}

function summarizeCheckpoint(
  cp: NonNullable<ReturnType<typeof loadSoloCheckpoint> | ReturnType<typeof loadDailyCheckpoint>>,
) {
  return {
    phase: cp.room.phase,
    round: Math.max(1, cp.room.round),
    roundsCount: cp.room.settings.roundsCount,
    score: cp.room.players[cp.localPlayerId]?.score ?? 0,
    roundRemainingMs: cp.roundRemainingMs,
  };
}

export function createHomeViewCoordinator(d: HomeViewCoordinatorDeps): HomeViewCoordinator {
  const { st, links, bridge, modals } = d;
  const hadPriorHistory = hasPriorGameplayHistory();
  let view: HomeScreenView | null = null;

  const shouldShowRarityStrip = (): boolean =>
    !links.hasAnyDeepLink &&
    getBrowserStorage("localStorage") !== null &&
    !hasSeenHowToPlay() &&
    !(hadPriorHistory || hasPriorGameplayHistory());

  const unmount = (): void => {
    if (!view) return;
    view.dispose?.();
    view = null;
    d.toast.handleScreenUnmount();
  };

  const rerender = (): void => {
    if (!bridge.get()?.isInRoom()) {
      unmount();
      sync();
    }
  };

  const runUser = (
    action: (ctrl: SessionController) => void,
    kind: "solo" | "daily" | "host" | "join",
    country?: GameCountry,
    isJoiningAction = false,
  ): void =>
    bridge.withSession(action, {
      markSeen: true,
      isJoiningAction,
      prefetch: () => bridge.prefetch(kind, country ?? st.cc),
    });

  const startTodayDaily = (): void => bridge.startDaily(st.cc);

  const sync = (): void => {
    d.auroraLayer.dataset.auroraPaused = "false";
    d.hdr.syncHeaderChrome();
    d.syncDocumentTitle();
    setRumScreenPhase("home", null);
    d.swUpdate.setScreenPhase("home", null);

    if (view) {
      view.setOffline(d.conn.isOffline());
      view.setOfflinePackReadiness(st.pack);
      view.updateJoinStatus(st.join, d.errMsg(), st.errF, {
        canSpectate: st.spec,
        spectatorCount: st.specN,
      });
      return;
    }

    const { deep: isDeepLinked, cc: country, pack: offlinePackReadiness } = st;
    const hadMountedView = d.screenMount.childElementCount > 0;
    const savedHost = !isDeepLinked ? loadHostSession() : null;
    const resumeHostSession = savedHost
      ? {
          roomCode: sanitizeRoomCode(savedHost.roomCode),
          phase: savedHost.room.phase,
          round: savedHost.room.round,
          roundsCount: savedHost.room.settings.roundsCount,
          playerCount: Object.keys(savedHost.room.players).length,
        }
      : null;
    const savedPlayer = loadPlayerSession();
    const resumeSession =
      !isDeepLinked &&
      savedPlayer &&
      (!savedHost ||
        sanitizeRoomCode(savedPlayer.roomCode) !== sanitizeRoomCode(savedHost.roomCode))
        ? {
            roomCode: sanitizeRoomCode(savedPlayer.roomCode),
            nickname: savedPlayer.nickname,
          }
        : null;
    const todayKey = getDailyDateKey(undefined, country);
    const dailyStorage = loadDailyChallengeState(undefined, country);
    const todayResult = getDailyResultForDate(dailyStorage, todayKey);
    const dailyCp = !isDeepLinked ? loadDailyCheckpoint(country) : null;
    const dailyBase = dailyCp?.dailyChallenge
      ? { ...summarizeCheckpoint(dailyCp), completedOutcomes: dailyCp.completedRoundOutcomes }
      : null;
    const isTodayCp = dailyCp?.dailyChallenge?.dateKey === todayKey;
    const homeDailyState = {
      dateKey: todayKey,
      puzzleNumber: getDailyPuzzleNumber(todayKey),
      currentStreak: getEffectiveDailyStreak(dailyStorage, todayKey),
      bestStreak: dailyStorage.bestStreak,
      streakFreezes: dailyStorage.streakFreezes,
      streakFreezeProgress: dailyStorage.streakFreezeProgress,
      todayResult,
      inProgress: !todayResult && isTodayCp ? dailyBase : null,
      archiveInProgress:
        dailyBase && dailyCp?.dailyChallenge && !isTodayCp
          ? {
              ...dailyBase,
              dateKey: dailyCp.dailyChallenge.dateKey,
              puzzleNumber: dailyCp.dailyChallenge.puzzleNumber,
            }
          : null,
      country,
    };
    const soloCp = !isDeepLinked ? loadSoloCheckpoint(country) : null;
    const soloCheckpoint = soloCp
      ? { ...summarizeCheckpoint(soloCp), country: soloCp.country }
      : null;
    const activePendingDaily =
      !isDeepLinked && links.daily?.country === country ? links.daily : null;
    const activePendingSolo = !isDeepLinked && links.solo?.country === country ? links.solo : null;
    const latestProfile = loadPlayerProfile();
    const pwaState = d.pwaInstall.getState();
    const homeView = createHomeScreen(
      {
        initialRoomCode: st.code || (savedPlayer ? sanitizeRoomCode(savedPlayer.roomCode) : ""),
        initialNickname: savedPlayer?.nickname || st.nick || latestProfile.nickname || "",
        initialAvatar: st.av,
        isDeepLinked,
        hideRoomCode: loadHideRoomCodePreference(),
        isJoining: st.join,
        errorMessage: d.errMsg(),
        errorField: st.errF,
        canSpectate: st.spec,
        spectatorCount: st.specN,
        resumeSession,
        resumeHostSession,
        soloCheckpoint,
        soloCareerStats: loadSoloCareerStats(country),
        dailyChallenge: homeDailyState,
        pendingDailyChallenge: activePendingDaily,
        pendingDailyChallengeCompleted: activePendingDaily
          ? Boolean(getDailyResultForDate(dailyStorage, activePendingDaily.dateKey))
          : false,
        pendingSoloChallenge: activePendingSolo,
        pendingRulePreset: !isDeepLinked ? links.preset : null,
        pendingRulePresetSaved: links.presetSaved,
        dbCount: bridge.get()?.getDefaultDbCount() ?? NAMES_DB_COUNT,
        selectedCountry: country,
        isOffline: d.conn.isOffline(),
        offlinePackReady: offlinePackReadiness[country],
        offlinePackReadiness,
        installMode: pwaState.canInstallOnHome ? pwaState.mode : "none",
        showRarityStrip: shouldShowRarityStrip(),
      },
      {
        onSoloQuickPlay: (nickname) =>
          runUser(
            (c) => c.createHostSession({ soloMode: true, initialNickname: nickname }),
            "solo",
          ),
        onResumeSoloCheckpoint: () => {
          const latest = loadSoloCheckpoint(st.cc);
          if (latest) {
            runUser(
              (c) => c.resumeSoloDailyCheckpoint(latest),
              "solo",
              resolveGameCountry(latest.country),
            );
          } else {
            rerender();
          }
        },
        onDiscardSoloCheckpoint: () => {
          clearSoloCheckpoint(st.cc);
          rerender();
        },
        onStartDailyChallenge: startTodayDaily,
        onResumeDailyChallenge: startTodayDaily,
        onResumeArchiveDailyChallenge: (dateKey) => bridge.startDaily(st.cc, dateKey),
        onDiscardDailyCheckpoint: () => {
          clearDailyCheckpoint(st.cc);
          rerender();
        },
        onAcceptDailyChallenge: (ch) =>
          runUser((c) => c.acceptDailyChallenge(ch), "daily", ch.country),
        onDismissDailyChallenge: () => {
          links.daily = null;
          clearUrlDailyParams();
          rerender();
        },
        onAcceptSoloChallenge: (ch) =>
          runUser((c) => c.acceptSoloChallenge(ch), "daily", ch.country),
        onDismissSoloChallenge: () => {
          links.clearSolo();
          rerender();
        },
        onHostImportedPreset: (preset) => {
          st.cc = preset.country;
          runUser(
            (c) => c.createHostSession({ soloMode: false, initialCustomPreset: preset }),
            "host",
            preset.country,
          );
        },
        onImportedPresetSaveResult: (saved, toastMessage) => {
          if (saved) {
            links.presetSaved = true;
            clearUrlPresetParams();
          }
          if (toastMessage) d.toast.showToast(toastMessage);
        },
        onDismissImportedPreset: () => {
          links.clearPreset();
          rerender();
        },
        onViewDailySummary: () => modals.openTodayDailySummaryModal(st.cc),
        onOpenDailyHub: () => modals.openDailyHubModalForCountry(st.cc),
        onDailyRollover: rerender,
        onCreateHostRoom: () => runUser((c) => c.createHostSession({ soloMode: false }), "host"),
        onCountryChange: (next) => {
          const nextCountry = resolveGameCountry(next);
          if (nextCountry === st.cc) return;
          st.cc = nextCountry;
          saveHomeCountry(nextCountry);
          saveHostSettings({ country: nextCountry });
          updateUrlCountryParam(nextCountry);
          d.syncPrefetch(nextCountry);
          if (!bridge.get()?.isInRoom()) {
            unmount();
            sync();
            d.root
              .querySelector<HTMLButtonElement>(
                `#btn-home-country-trigger, #btn-home-country-${nextCountry}`,
              )
              ?.focus();
          }
        },
        onJoinRoom: (code, nick, avatar, joinOpts) =>
          runUser(
            (c) => c.joinExistingRoom(code, nick, avatar, { asSpectator: joinOpts?.asSpectator }),
            "join",
            undefined,
            true,
          ),
        onNicknameChange: (nickname) => {
          const trimmed = nickname.trim().slice(0, 18);
          if (!trimmed) return;
          st.nick = trimmed;
          savePlayerProfile({ nickname: trimmed });
        },
        onAvatarChange: (avatar) => {
          st.av = { ...avatar };
          savePlayerAvatar(st.av);
        },
        onNotify: d.toast.showToast,
        onClearDeepLink: () => {
          st.deep = false;
          st.code = "";
          updateUrlRoomParam(null);
        },
        onResumeSession: (code, nick) =>
          runUser((c) => c.joinExistingRoom(code, nick), "join", undefined, true),
        onDismissResumeSession: () => {
          clearPlayerSession();
          st.code = "";
        },
        onResumeHostSession: () => {
          const latest = loadHostSession();
          if (latest) {
            runUser(
              (c) => c.resumeHostSession(latest),
              "host",
              resolveGameCountry(latest.room.settings.country),
            );
          } else {
            sync();
          }
        },
        onDismissResumeHostSession: () => {
          const ctrl = bridge.get();
          if (ctrl) ctrl.clearHostSessionAndCancel();
          else clearHostSession();
        },
        onInstallClick: modals.handleInstallAction,
        onOpenPrivacyNotice: modals.openPrivacyNoticeModal,
        onDismissRarityStrip: markHowToPlaySeen,
        onOpenHowToPlay: modals.openHowToPlayModalForCurrentContext,
      },
    );
    d.screenMount.replaceChildren(homeView.element);
    view = homeView;
    d.resetWindowScroll();
    d.focusMountedScreen(hadMountedView);
    homeView.focusPrimaryInput();
    d.syncUpdateToastVisibility();
  };

  return {
    sync,
    unmount,
    rerender,
    view: () => view,
  };
}
