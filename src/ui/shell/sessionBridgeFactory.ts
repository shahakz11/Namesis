/**
 * Session bridge factory for the Namesis shell.
 *
 * Owns:
 * - Assembly of the 68-property `AppShellContext` bridge passed to `sessionController`
 * - Mode-specific lazy chunk prefetch helpers (Solo, Daily, Host Party, Join Party, Deep-Link Join)
 * - Generation-guarded `withSession` / `startDaily` loaders
 */

import type { SoundController } from "@/audio";
import { t } from "@/i18n";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import { DEFAULT_COUNTRY_CODE, type GameCountry, type PlayerAvatar, type UiLocale } from "@/types";
import { announcePolite } from "../announcer";
import type { ConnectivityController } from "../connectivity";
import { type LazyModuleLoader, runDeferredModule } from "../lazyLoader";
import {
  botsLoader,
  constraintsLoader,
  dailyEngineLoader,
  databaseLoader,
  matchRecorderLoader,
  roomEngineLoader,
  scoringLoader,
} from "../loaders/engineLoaders";
import {
  clientTransportLoader,
  countdownScreenLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  inputScreenLoader,
  lobbyScreenLoader,
  peerJsLoader,
} from "../loaders/entryScreenLoaders";
import type { PwaInstallController } from "../pwaInstall";
import type { HomeScreenView } from "../screens/home";
import type { AppShellContext, HomeErrorDescriptor, SessionController } from "../sessionController";
import type { HomeJoinErrorField } from "../sessionTypes";
import type { SwUpdateCoordinator } from "../swUpdate";
import type { ModalLaunchersController } from "./modalLaunchers";
import type { OfflinePackReadinessByCountry } from "./offlinePack";
import type { ToastController } from "./toastController";
import { clearUrlDailyParams, updateUrlCountryParam, updateUrlRoomParam } from "./urlAndTitle";

type SessionControllerModule = {
  createSessionController: (shell: AppShellContext) => SessionController;
};

type PrefetchKind = "solo" | "daily" | "host" | "join" | "deep";

interface SessionLoadOpts {
  isJoiningAction?: boolean;
  markSeen?: boolean;
  prefetch?: () => void;
}

interface ShellState {
  cc: GameCountry;
  join: boolean;
  err: HomeErrorDescriptor | null;
  errF: HomeJoinErrorField;
  spec: boolean;
  specN: number;
  av: PlayerAvatar;
  nick: string;
  code: string;
  deep: boolean;
  dead: boolean;
  pack: OfflinePackReadinessByCountry;
}

interface HeaderChrome {
  headerRoomPill: HTMLButtonElement;
  headerRoomCodeLabel: HTMLSpanElement;
  headerLockBtn: HTMLButtonElement;
  headerSpectatorPill: HTMLElement;
  headerSpectatorCountLabel: HTMLSpanElement;
  headerBlockedPlayersBtn: HTMLButtonElement;
  headerBlockedPlayersLabel: HTMLSpanElement;
  hostShortcutsBtn: HTMLButtonElement;
  isFullscreenSupported: () => boolean;
  isSingleKeyShortcutsEnabled: () => boolean;
  syncHostShortcutsButton: () => void;
  syncHeaderChrome: () => void;
  syncHeaderStatusStrip: () => void;
}

interface DeepLinksRef {
  daily: unknown;
  preset: RulePresetDeepLink | null;
  clearSolo: () => void;
  clearPreset: () => void;
}

interface HomeViewRef {
  view: () => HomeScreenView | null;
  unmount: () => void;
  sync: () => void;
}

interface SessionBridgeDeps {
  st: ShellState;
  root: HTMLElement;
  auroraLayer: HTMLElement;
  screenMount: HTMLElement;
  toastRegion: HTMLElement;
  modalRoot: HTMLElement;
  hdr: HeaderChrome;
  toast: ToastController;
  conn: ConnectivityController;
  sound: SoundController;
  pwaInstall: PwaInstallController;
  swUpdate: SwUpdateCoordinator;
  modals: ModalLaunchersController;
  links: DeepLinksRef;
  idle: { prefetchDeferredEnglishIfNeeded: () => void };
  home: HomeViewRef;
  localeCoord: { isRerendering: () => boolean };
  reloadPage: () => void;
  publicBaseUrl: string;
  getActiveUiLocale: () => UiLocale;
  isDisposed: () => boolean;
  getOfflinePackReadiness: () => OfflinePackReadinessByCountry;
  getPreferredNickname: () => string;
  setPreferredAvatar: (avatar: PlayerAvatar) => void;
  focusMountedScreen: (shouldFocus: boolean) => void;
  resetWindowScroll: () => void;
  syncDocumentTitle: () => void;
  syncUpdateToastVisibility: () => void;
}

interface SessionBridgeController {
  ctx: AppShellContext;
  get: () => SessionController | null;
  bumpGen: () => void;
  prefetch: (kind: PrefetchKind, country?: GameCountry) => void;
  withSession: (action: (ctrl: SessionController) => void, opts?: SessionLoadOpts) => void;
  startDaily: (country?: GameCountry, targetDateKey?: string, markSeen?: boolean) => void;
  dispose: () => void;
}

const NO_SPECTATORS = { canSpectate: false, spectatorCount: 0 } as const;

function prefetchAll(...loaders: readonly { prefetch: () => void }[]): void {
  for (const l of loaders) l.prefetch();
}

function prefetchNamesDb(country: GameCountry): void {
  const db = databaseLoader.get();
  if (db?.getLoadedNameDatabase(country)) return;
  void (
    db
      ? db.loadNameDatabaseForCountry(country)
      : databaseLoader.load().then((m) => m.loadNameDatabaseForCountry(country))
  ).catch(() => {
    // benign-catch: best-effort country names database prefetch; session creation surfaces load errors
  });
}

export function createSessionBridge(
  d: SessionBridgeDeps,
  loader: LazyModuleLoader<SessionControllerModule>,
): SessionBridgeController {
  const { st, hdr, modals, links } = d;
  const hv = () => d.home.view();
  let ctrl: SessionController | null = null;
  let loadGen = 0;

  const ctx: AppShellContext = {
    ...d,
    ...hdr,
    ...modals,
    toastController: d.toast,
    connectivity: d.conn,
    syncShortcutsChrome: hdr.syncHostShortcutsButton,
    getSelectedHomeCountry: () => st.cc,
    setSelectedHomeCountry: (country) => {
      st.cc = country;
    },
    getPreferredAvatar: () => st.av,
    setPreferredNickname: (nick) => {
      st.nick = nick;
    },
    clearPendingDailyChallenge: () => {
      links.daily = null;
    },
    clearPendingSoloChallenge: links.clearSolo,
    getPendingRulePreset: () => links.preset,
    clearPendingRulePreset: links.clearPreset,
    prefetchDeferredEnglishIfNeeded: d.idle.prefetchDeferredEnglishIfNeeded,
    updateUrlCountryParam,
    clearDeepLinkState: () => {
      st.deep = false;
      st.code = "";
    },
    clearHomeDeepLink: (o) => hv()?.clearDeepLink(o),
    clearHomeResumeSession: () => hv()?.clearResumeSession(),
    setHomeOffline: (offline) => hv()?.setOffline(offline),
    getIsJoining: () => st.join,
    getHomeError: () => st.err,
    setHomeJoinState: (next) => {
      if (next.isJoining !== undefined) st.join = next.isJoining;
      if (next.error !== undefined) st.err = next.error;
      if (next.errorField !== undefined) st.errF = next.errorField;
      if (next.canSpectate !== undefined) st.spec = next.canSpectate;
      if (next.spectatorCount !== undefined) st.specN = next.spectatorCount;
    },
    updateHomeJoinStatus: (j, msg, field, o) => hv()?.updateJoinStatus(j, msg, field, o),
    isLocaleRerender: () => d.localeCoord.isRerendering(),
    hasMountedHomeView: () => hv() !== null,
    unmountHomeView: () => d.home.unmount(),
    showHomeScreen: () => d.home.sync(),
    updateUrlRoomParam,
    clearUrlDailyParams,
  };

  const prefetch = (kind: PrefetchKind, country: GameCountry = st.cc): void => {
    if (kind === "deep") {
      prefetchAll(loader, clientTransportLoader, hostTransportBridgeLoader, peerJsLoader);
      return;
    }
    if (kind === "join") {
      prefetchAll(
        clientTransportLoader,
        hostTransportBridgeLoader,
        lobbyScreenLoader,
        roomEngineLoader,
        peerJsLoader,
      );
      return;
    }
    prefetchAll(
      roomEngineLoader,
      constraintsLoader,
      botsLoader,
      scoringLoader,
      matchRecorderLoader,
      ...(kind === "solo"
        ? [dailyEngineLoader, lobbyScreenLoader]
        : kind === "daily"
          ? [dailyEngineLoader, countdownScreenLoader, inputScreenLoader]
          : [lobbyScreenLoader, hostTransportLoader, hostTransportBridgeLoader, peerJsLoader]),
    );
    prefetchNamesDb(country);
  };

  const withSession = (action: (c: SessionController) => void, opts?: SessionLoadOpts): void => {
    if (opts?.markSeen) markHowToPlaySeen();
    if (st.dead) return;
    if (ctrl) {
      action(ctrl);
      return;
    }
    const gen = ++loadGen;
    const cold = loader.get() === null;
    if (opts?.isJoiningAction && cold && !d.conn.isOffline()) {
      st.join = true;
      st.err = null;
      st.errF = null;
      st.spec = false;
      st.specN = 0;
      hv()?.updateJoinStatus(true, "", null, NO_SPECTATORS);
    }
    if (cold) opts?.prefetch?.();
    runDeferredModule(
      loader,
      (mod) => {
        if (st.dead || gen !== loadGen) return;
        if (!ctrl) ctrl = mod.createSessionController(ctx);
        action(ctrl);
      },
      (err) => {
        if (st.dead || gen !== loadGen) return;
        const msg = t("app.screenLoadErr");
        if (opts?.isJoiningAction) {
          st.join = false;
          st.err = { kind: "i18n", key: "app.screenLoadErr" };
          st.errF = "form";
          hv()?.updateJoinStatus(false, msg, "form", NO_SPECTATORS);
        }
        reportDiagnostic("ui.session_controller_load", err, {
          failureStage: "chunk_load",
          errorKind: classifyErrorKind(err),
        });
        d.toast.showToast(msg);
        announcePolite(msg);
      },
    );
  };

  return {
    ctx,
    get: () => ctrl,
    bumpGen: () => {
      loadGen += 1;
    },
    prefetch,
    withSession,
    startDaily: (
      country: GameCountry = DEFAULT_COUNTRY_CODE,
      targetDateKey?: string,
      markSeen = true,
    ) => {
      withSession((c) => c.startDailyChallengeSession(country, targetDateKey), {
        markSeen,
        prefetch: () => prefetch("daily", country),
      });
    },
    dispose: () => {
      loadGen += 1;
      ctrl?.dispose();
      ctrl = null;
    },
  };
}
