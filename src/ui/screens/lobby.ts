/**
 * Lobby Screen (`room.phase === "lobby"`).
 *
 * Thin coordinator composing sub-modules under `./lobby/`:
 * - `modePresets.ts`: mode preset metadata & badge formatters
 * - `playerRoster.ts`: player roster, blocked players banner, inline guest editing, kick & host transfer
 * - `hostSettingsPanel.ts`: host player tools, country/mode selectors, settings groups & switches
 * - `customRuleDrawer.ts`: custom rule-pool checklist & saved rule presets CRUD/share UI
 * - `spectatorSeatClaimCard.ts`: spectator seat-claim form & validation sync
 */

import {
  Check,
  ChevronLeft,
  Clock,
  Play,
  RefreshCw,
  ShieldCheck,
  Users,
  Wifi,
  WifiOff,
  Zap,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import * as constraintsMod from "@/engine/constraints";
import { getConstraintById, normalizeCustomConstraintPool } from "@/engine/constraints";
import { t, type UiLocale } from "@/i18n";
import {
  type AppRole,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_PLAYER_AVATAR,
  type GameSettings,
  type PeerStatus,
  type PlayerAvatar,
  type ReactionEmoji,
  type RoomState,
  resolveGameCountry,
  resolveResultsAutoAdvanceSec,
} from "@/types";
import { announcePolite } from "../announcer";
import { isolateUiLocaleText } from "../bidi";
import {
  type AvatarControlGroupView,
  createAvatarControlGroup,
} from "../components/avatarControlGroup";
import type { BlockedPlayerInfo } from "../components/blockedPlayersList";
import { createInvitePanel } from "../components/invitePanel";
import { createReactionTray } from "../components/reactions";
import { createRecoveryActionButton } from "../components/recoveryBanner";
import {
  decorativeIcon,
  el,
  formatCount,
  icon,
  renderCountryLabel,
  shortcutKeycap,
  syncActionButton,
  syncToggleButton,
} from "../dom";
import { constraintsLoader } from "../loaders/engineLoaders";
import type { ToastOptions } from "../shell/toastController";
import { createHostSettingsPanel } from "./lobby/hostSettingsPanel";
import {
  formatCustomModeBadgeText,
  getLobbyModePresets,
  resolveLobbyMode,
} from "./lobby/modePresets";
import { createPlayerRoster, resolveEditableAvatar } from "./lobby/playerRoster";
import { createSpectatorSeatClaimCard } from "./lobby/spectatorSeatClaimCard";

export { normalizeCustomConstraintPool } from "@/engine/constraints";
export type { BlockedPlayerInfo } from "../components/blockedPlayersList";
export { getLobbyModePresets, resolveLobbyMode } from "./lobby/modePresets";

interface LobbyCallbacks {
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onToggleHostPlays: (enabled: boolean, nickname: string) => void;
  onHostNicknameChange: (nickname: string) => void;
  onUpdateAvatar?: (avatar: PlayerAvatar) => void;
  onUpdateNickname?: (nickname: string) => void;
  onRerollNickname?: () => void;
  onToggleReady?: (ready: boolean) => void;
  onClaimSeat?: (nickname: string, avatar?: PlayerAvatar) => boolean | undefined;
  onAddBot: (count: number) => void;
  onKickPlayer: (playerId: string) => void;
  onTransferHost?: (playerId: string) => void;
  onUnblockPlayer?: (playerId: string) => void;
  onUnblockAllPlayers?: () => void;
  onToggleRoomLock?: () => void;
  onToggleHideRoomCode?: () => void;
  onStartGame: () => void;
  onSendReaction?: (emoji: ReactionEmoji) => void;
  onNotify: (message: string, options?: ToastOptions) => void;
  onSwitchToParty?: () => void;
  onReconnect?: () => void;
}

interface LobbyOptions {
  soloMode?: boolean;
  blockedPlayers?: readonly BlockedPlayerInfo[];
  spectatorAvatar?: PlayerAvatar;
  locale?: UiLocale;
  initialPresetName?: string;
  relayFailoverActive?: boolean;
  hideRoomCode?: boolean;
}

export interface LobbyView {
  element: HTMLElement;
  patch: (
    room: RoomState,
    peerStatus: PeerStatus,
    blockedPlayers?: readonly BlockedPlayerInfo[],
    relayFailoverActive?: boolean,
  ) => void;
  setHideRoomCode?: (hidden: boolean) => void;
  resetClaimPending?: () => void;
  showRulesResetNotice?: () => void;
  dispose: () => void;
}

const SCROLL_PADDING_BOTTOM_VAR = "--namesis-sticky-bar-offset";
const SCROLL_PADDING_BOTTOM_BUFFER_PX = 16;
const SCROLL_PADDING_BOTTOM_FALLBACK = "calc(7.5rem + env(safe-area-inset-bottom, 0px))";

const READY_COUNTER_BASE_CLASS =
  "inline-flex items-center justify-center gap-2 px-4 min-h-[54px] rounded-full border text-sm font-bold whitespace-nowrap shadow-md shrink-0 transition-colors";
const READY_COUNTER_WAITING_CLASS = "bg-slate-900/90 border-slate-600/60 text-slate-200";
const READY_COUNTER_ALL_READY_CLASS = "bg-emerald-950/90 border-emerald-500/40 text-emerald-300";

function renderPeerBadgeContent(
  badge: HTMLElement,
  reconnectSlot: HTMLElement,
  status: PeerStatus,
  isHost: boolean,
  onReconnect?: () => void,
): string {
  badge.replaceChildren();
  reconnectSlot.replaceChildren();
  let dotClass = "bg-amber-400 animate-pulse";
  let badgeTone = "border-amber-400/35 bg-amber-500/15 text-amber-200";
  let label = isHost ? t("lobby.peer.initHost") : t("lobby.peer.initGuest");
  let IconNode = Wifi;
  let iconExtraClass = "";

  switch (status) {
    case "ready":
      dotClass = "bg-emerald-400";
      badgeTone = "border-emerald-400/35 bg-emerald-500/15 text-emerald-200";
      label = isHost ? t("lobby.peer.readyHost") : t("lobby.peer.readyGuest");
      IconNode = Wifi;
      break;
    case "reconnecting":
      dotClass = "bg-amber-400 animate-pulse";
      badgeTone = "border-amber-400/40 bg-amber-500/15 text-amber-200";
      label = t("lobby.peer.reconnecting");
      IconNode = isHost ? RefreshCw : Wifi;
      iconExtraClass = isHost ? " animate-spin" : "";
      break;
    case "offline":
      dotClass = "bg-slate-400";
      badgeTone = "border-slate-500/45 bg-slate-800/70 text-slate-200";
      label = t("lobby.peer.offline");
      IconNode = WifiOff;
      break;
    case "error":
      dotClass = "bg-rose-400";
      badgeTone = "border-rose-400/45 bg-rose-500/15 text-rose-200";
      label = t("lobby.peer.error");
      IconNode = WifiOff;
      break;
    default:
      break;
  }

  const showReconnectBtn = Boolean(
    isHost && onReconnect && (status === "offline" || status === "error"),
  );

  badge.className = `inline-flex flex-wrap items-center justify-center gap-2 px-3.5 py-1.5 rounded-full border text-xs font-bold ${badgeTone}`;
  badge.append(
    el("span", { className: `w-2 h-2 rounded-full shrink-0 ${dotClass}` }),
    icon(IconNode, `w-3.5 h-3.5 shrink-0${iconExtraClass}`),
    el("span", { text: label }),
  );

  reconnectSlot.hidden = !showReconnectBtn;
  if (showReconnectBtn && onReconnect) {
    reconnectSlot.append(
      createRecoveryActionButton({
        id: "btn-lobby-reconnect",
        label: t("lobby.peer.reconnectBtn"),
        variant: "danger",
        shape: "pill",
        size: "md",
        iconNode: RefreshCw,
        className: "w-full max-w-[240px] sm:w-auto px-5",
        onClick: () => {
          onReconnect();
        },
      }),
    );
  }

  return label;
}

export function createLobbyScreen(
  initialRoom: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  initialPeerStatus: PeerStatus,
  initialBaseUrl: string,
  initialHostNickname: string,
  callbacks: LobbyCallbacks,
  options?: LobbyOptions,
): LobbyView {
  if (!constraintsLoader.get()) {
    constraintsLoader.register(constraintsMod);
  }
  const isHost = role === "host";
  const uiLocale = options?.locale;
  const isSpectator = role === "spectator";
  const soloMode = Boolean(options?.soloMode && isHost);
  let currentRoom = initialRoom;
  let currentHideRoomCode = Boolean(options?.hideRoomCode);
  const currentBaseUrl = initialBaseUrl;

  // Multiplayer invite card & QR (omitted completely in solo mode)
  let peerStatusBadge: HTMLElement | null = null;
  let peerReconnectSlot: HTMLElement | null = null;
  let invitePanel: ReturnType<typeof createInvitePanel> | null = null;
  let inviteCard: HTMLElement | null = null;
  let lastPeerStatus: PeerStatus | null = null;

  if (!soloMode) {
    peerStatusBadge = el("div", { id: "peer-status-badge" });
    peerReconnectSlot = el("div", {
      className: "w-full flex flex-wrap items-center justify-center",
      attrs: { hidden: true },
    });
    renderPeerBadgeContent(
      peerStatusBadge,
      peerReconnectSlot,
      initialPeerStatus,
      isHost,
      callbacks.onReconnect,
    );
    lastPeerStatus = initialPeerStatus;

    const peerStatusStack = el(
      "div",
      { className: "w-full flex flex-col items-center gap-2.5" },
      peerStatusBadge,
      peerReconnectSlot,
    );

    invitePanel = createInvitePanel({
      roomCode: initialRoom.code,
      baseUrl: currentBaseUrl,
      country: initialRoom.settings.country,
      onNotify: callbacks.onNotify,
      canToggleLock: isHost && !soloMode,
      isLocked: Boolean(initialRoom.isLocked),
      onToggleLock: callbacks.onToggleRoomLock,
      hideRoomCode: currentHideRoomCode,
      onToggleHideRoomCode: callbacks.onToggleHideRoomCode,
      ids: {
        roomCode: "lobby-room-code",
        qrImg: "lobby-qr-img",
        qrRevealBtn: "btn-lobby-reveal-qr",
        localWarning: "qr-local-warning",
        copyLinkBtn: "btn-copy-invite",
        shareLinkBtn: "btn-share-invite",
        whatsappBtn: "btn-invite-whatsapp",
        telegramBtn: "btn-invite-telegram",
        xBtn: "btn-invite-x",
        lockToggleBtn: "btn-lobby-room-lock",
        hideCodeToggleBtn: "btn-lobby-hide-room-code",
      },
    });

    inviteCard = el(
      "section",
      {
        className:
          "glass-card-highlight rounded-3xl p-5 sm:p-6 flex flex-col items-center text-center gap-4",
      },
      peerStatusStack,
      invitePanel.element,
    );
  }

  // Role-specific settings card
  const hostSettingsPanel = isHost
    ? createHostSettingsPanel({
        initialRoom,
        soloMode,
        initialHostNickname,
        initialBaseUrl,
        uiLocale,
        initialPresetName: options?.initialPresetName,
        onUpdateSettings: callbacks.onUpdateSettings,
        onToggleHostPlays: callbacks.onToggleHostPlays,
        onHostNicknameChange: callbacks.onHostNicknameChange,
        onAddBot: callbacks.onAddBot,
        onNotify: callbacks.onNotify,
      })
    : null;

  let playerSettingsSummary: HTMLElement | null = null;
  let guestReadyBtn: HTMLButtonElement | null = null;
  let spectatorSeatClaimCard: ReturnType<typeof createSpectatorSeatClaimCard> | null = null;
  let settingsCard: HTMLElement;

  if (hostSettingsPanel) {
    settingsCard = hostSettingsPanel.settingsCard;
  } else {
    playerSettingsSummary = el("div", {
      className: "flex flex-wrap items-center justify-center gap-2",
    });

    if (isSpectator) {
      spectatorSeatClaimCard = createSpectatorSeatClaimCard({
        initialRoom,
        localPlayerId,
        initialPeerStatus,
        spectatorAvatar: options?.spectatorAvatar,
        settingsSummarySlot: playerSettingsSummary,
        onClaimSeat: callbacks.onClaimSeat,
      });
      settingsCard = spectatorSeatClaimCard.element;
    } else {
      guestReadyBtn = el("button", {
        id: "btn-toggle-ready",
        className:
          "w-full min-h-[48px] rounded-2xl border font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]",
        text: t("lobby.guest.ready"),
        attrs: {
          type: "button",
          "aria-pressed": "false",
        },
        on: {
          click: () => {
            if (guestReadyBtn?.disabled) return;
            const self = localPlayerId ? currentRoom.players[localPlayerId] : undefined;
            const nextReady = !(self?.ready === true);
            callbacks.onToggleReady?.(nextReady);
          },
        },
      });
      settingsCard = el(
        "section",
        { className: "glass-card rounded-3xl p-5 space-y-4" },
        el("h2", {
          className: "text-base font-black text-white text-center",
          text: t("lobby.guest.waitingHost"),
        }),
        guestReadyBtn,
        playerSettingsSummary,
      );
    }
  }

  // Start CTA (Host only, pinned in sticky bottom bar for both solo and multiplayer hosts)
  const startHelper = el("p", {
    className: "text-xs text-center text-slate-300",
    text: soloMode ? t("lobby.needOneBot") : t("lobby.needTwoPlayers"),
  });

  const startBtn = el(
    "button",
    {
      id: "btn-start-game",
      className:
        "flex-1 min-h-[54px] rounded-2xl btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-lg px-6 inline-flex items-center justify-center gap-2.5",
      attrs: { type: "button", "aria-keyshortcuts": "Enter" },
      on: {
        click: () => {
          hostSettingsPanel?.flushHostNickChange();
          callbacks.onStartGame();
        },
      },
    },
    icon(Play, "w-5 h-5"),
    el("span", { text: t("lobby.startGame") }),
    shortcutKeycap("Enter", "on-accent"),
  );

  const readyCounterText = el("span", {
    text: t("lobby.readyCounter", { ready: 0, total: 0 }),
    dataset: { readyCounterText: "true" },
  });

  const readyCounterIconSlot = el(
    "span",
    {
      className: "inline-flex items-center justify-center shrink-0",
      dataset: { readyCounterIcon: "waiting" },
    },
    icon(Clock, "w-4 h-4 text-slate-400 shrink-0"),
  );

  const readyCounterPill = el(
    "div",
    {
      id: "lobby-ready-counter",
      className: `hidden ${READY_COUNTER_BASE_CLASS} ${READY_COUNTER_WAITING_CLASS}`,
      dataset: { readyCounter: "true", readyState: "waiting" },
    },
    readyCounterIconSlot,
    readyCounterText,
  );
  readyCounterPill.hidden = true;

  const stickyStartBar = isHost
    ? el(
        "footer",
        {
          id: "lobby-start-bar",
          className:
            "fixed bottom-0 inset-x-0 z-30 bg-slate-950/85 backdrop-blur-xl border-t border-white/10 px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]",
        },
        el(
          "div",
          {
            className: soloMode
              ? "w-full max-w-lg mx-auto space-y-1.5"
              : "w-full max-w-5xl mx-auto space-y-1.5",
          },
          startHelper,
          el("div", { className: "flex items-center gap-3" }, startBtn, readyCounterPill),
        ),
      )
    : null;

  let disposed = false;
  let startBarResizeObserver: ResizeObserver | null = null;
  let scrollPaddingRafId: number | null = null;
  let lastScrollPaddingValue: string | null = null;

  const syncScrollPaddingBottom = (): void => {
    if (disposed || !stickyStartBar) return;
    const rectHeight = stickyStartBar.getBoundingClientRect().height;
    const barHeight = rectHeight > 0 ? rectHeight : stickyStartBar.offsetHeight;
    const nextValue =
      barHeight > 0
        ? `${Math.ceil(barHeight) + SCROLL_PADDING_BOTTOM_BUFFER_PX}px`
        : SCROLL_PADDING_BOTTOM_FALLBACK;
    if (nextValue === lastScrollPaddingValue) return;
    lastScrollPaddingValue = nextValue;
    document.documentElement.style.setProperty(SCROLL_PADDING_BOTTOM_VAR, nextValue);
  };

  if (stickyStartBar) {
    syncScrollPaddingBottom();
    if (typeof ResizeObserver === "function") {
      startBarResizeObserver = new ResizeObserver(() => {
        syncScrollPaddingBottom();
      });
      startBarResizeObserver.observe(stickyStartBar);
    }
    if (typeof requestAnimationFrame === "function") {
      scrollPaddingRafId = requestAnimationFrame(() => {
        scrollPaddingRafId = null;
        syncScrollPaddingBottom();
      });
    }
  }

  // Player roster & moderation sub-module
  const playerRoster = createPlayerRoster({
    initialRoom,
    isHost,
    isSpectator,
    soloMode,
    localPlayerId,
    initialPeerStatus,
    uiLocale,
    blockedPlayers: options?.blockedPlayers,
    relayFailoverActive: options?.relayFailoverActive,
    hostPlayerTools: hostSettingsPanel?.hostPlayerTools ?? null,
    getFocusFallbacks: () =>
      soloMode
        ? [
            hostSettingsPanel?.addOneBotBtn ?? null,
            hostSettingsPanel?.hostNickInput ?? null,
            startBtn,
          ]
        : [hostSettingsPanel?.addOneBotBtn ?? null, hostSettingsPanel?.hostPlaysSwitch ?? null],
    onUpdateAvatar: callbacks.onUpdateAvatar,
    onUpdateNickname: callbacks.onUpdateNickname,
    onRerollNickname: callbacks.onRerollNickname,
    onKickPlayer: callbacks.onKickPlayer,
    onTransferHost: callbacks.onTransferHost,
    onUnblockPlayer: callbacks.onUnblockPlayer,
    onUnblockAllPlayers: callbacks.onUnblockAllPlayers,
    onNotify: callbacks.onNotify,
  });

  // Main Layout
  let main: HTMLElement;
  let soloAvatarControls: AvatarControlGroupView | null = null;
  const reactionTray =
    !soloMode && callbacks.onSendReaction
      ? createReactionTray(callbacks.onSendReaction, {
          id: "lobby-reaction-tray",
        })
      : null;

  if (soloMode) {
    const initialSoloPlayer = Object.values(initialRoom.players).find((p) => p.isHost) ?? null;
    const initialSoloAvatar: PlayerAvatar = initialSoloPlayer
      ? resolveEditableAvatar(initialSoloPlayer)
      : { ...DEFAULT_PLAYER_AVATAR };

    soloAvatarControls = createAvatarControlGroup({
      previewId: "solo-avatar-preview",
      toggleId: "btn-solo-avatar-toggle",
      randomId: "btn-solo-avatar-random",
      pickerId: "solo-avatar-picker",
      initialValue: initialSoloAvatar,
      toggleBorderClass: "border-slate-700/75",
      onChange: (next) => {
        callbacks.onUpdateAvatar?.(next);
      },
      onError: (message) => {
        callbacks.onNotify?.(message);
      },
    });

    const soloSetupCard = el(
      "section",
      {
        id: "solo-setup-card",
        className: "glass-card rounded-3xl p-4 flex flex-col gap-3",
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2" },
        el("h1", {
          className: "text-base sm:text-lg font-black text-white tracking-tight",
          text: t("lobby.solo.heading"),
        }),
        el("span", {
          className:
            "text-xs font-bold text-indigo-200 bg-indigo-500/15 border border-indigo-400/30 px-2.5 py-0.5 rounded-full shrink-0",
          text: t("lobby.solo.badge"),
        }),
      ),
      el(
        "div",
        { className: "space-y-1.5" },
        el("label", {
          className: "block text-xs font-bold text-slate-300",
          text: t("lobby.solo.nickLabel"),
          attrs: { for: "inp-host-nick" },
        }),
        el(
          "div",
          { className: "flex items-center gap-2" },
          soloAvatarControls.toggleBtn,
          hostSettingsPanel?.hostNickInput ?? null,
          soloAvatarControls.randomBtn,
        ),
      ),
      soloAvatarControls.picker,
      el(
        "div",
        { className: "flex flex-col gap-2" },
        el(
          "div",
          { className: "flex items-center justify-between gap-2" },
          el("span", {
            className: "text-xs font-bold text-slate-300",
            text: t("lobby.solo.opponents"),
          }),
          playerRoster.soloBotsCountHint,
        ),
        el(
          "div",
          { className: "flex items-center gap-2 flex-wrap" },
          playerRoster.playerList,
          hostSettingsPanel?.addOneBotBtn ?? null,
        ),
      ),
    );

    const switchToPartyBtn = callbacks.onSwitchToParty
      ? el(
          "button",
          {
            id: "btn-switch-to-party",
            className:
              "w-full min-h-[56px] glass-card hover:bg-slate-800/80 border border-white/15 rounded-2xl px-4 py-3 flex items-center justify-between gap-3 text-start transition group",
            attrs: { type: "button" },
            on: {
              click: () => {
                hostSettingsPanel?.flushHostNickChange();
                callbacks.onSwitchToParty?.();
              },
            },
          },
          el(
            "div",
            { className: "flex items-center gap-3 text-start min-w-0" },
            el(
              "span",
              {
                className:
                  "w-10 h-10 rounded-xl bg-indigo-500/15 border border-indigo-400/25 flex items-center justify-center text-indigo-300 shrink-0",
              },
              icon(Users, "w-5 h-5"),
            ),
            el(
              "div",
              { className: "min-w-0" },
              el("div", {
                className: "text-sm font-bold text-white leading-snug",
                text: t("lobby.switchToPartyTitle"),
              }),
              el("div", {
                className: "text-xs text-slate-300 mt-0.5 leading-snug",
                text: t("lobby.switchToPartyDesc"),
              }),
            ),
          ),
          icon(
            ChevronLeft,
            "w-5 h-5 text-slate-400 group-hover:text-white transition-colors shrink-0 ltr:scale-x-[-1]",
          ),
        )
      : null;

    main = el(
      "div",
      {
        className:
          "relative z-10 flex-1 w-full max-w-lg mx-auto px-4 pt-1 pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)] flex flex-col gap-2.5",
      },
      soloSetupCard,
      settingsCard,
      switchToPartyBtn,
      stickyStartBar,
    );
  } else {
    const lobbyHeading = el("h1", {
      className: "lg:col-span-12 text-xl sm:text-2xl font-black text-white tracking-tight",
      text: t("lobby.heading"),
    });

    const rightColumn = isSpectator
      ? el(
          "div",
          { className: "space-y-5" },
          settingsCard,
          reactionTray?.element ?? null,
          playerRoster.playersCard,
        )
      : el(
          "div",
          { className: "space-y-5" },
          playerRoster.playersCard,
          reactionTray?.element ?? null,
          settingsCard,
        );

    const inviteColumn = el("div", { className: "lg:col-span-5" }, inviteCard);
    const rightColumnWrapper = el("div", { className: "lg:col-span-7" }, rightColumn);

    main = el(
      "div",
      {
        className: `relative z-10 flex-1 w-full max-w-5xl mx-auto px-4 pt-2 ${isHost ? "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]" : "pb-10"} grid grid-cols-1 lg:grid-cols-12 gap-5 items-start`,
      },
      lobbyHeading,
      ...(isSpectator ? [rightColumnWrapper, inviteColumn] : [inviteColumn, rightColumnWrapper]),
      stickyStartBar,
    );
  }

  let lastCanStart: boolean | null = null;
  let lastStartHelperVisible: boolean | null = null;
  let lastReadyCounterAllReady: boolean | null = null;
  let rulesResetNoticeVisible = false;
  let lastReadyCounterKey: string | null = null;
  let lastSettingsSummarySignature: string | null = null;
  let prevMembership = new Map<string, { nickname: string; isBot: boolean }>(
    Object.values(initialRoom.players).map((p) => [p.id, { nickname: p.nickname, isBot: p.isBot }]),
  );

  const announceMembershipDelta = (room: RoomState): boolean => {
    const nextPlayers = Object.values(room.players);
    const nextMembership = new Map<string, { nickname: string; isBot: boolean }>(
      nextPlayers.map((p) => [p.id, { nickname: p.nickname, isBot: p.isBot }]),
    );

    const joined: Array<{ nickname: string; isBot: boolean }> = [];
    const left: Array<{ nickname: string; isBot: boolean }> = [];

    for (const [id, info] of nextMembership) {
      if (!prevMembership.has(id)) {
        joined.push(info);
      }
    }
    for (const [id, info] of prevMembership) {
      if (!nextMembership.has(id)) {
        left.push(info);
      }
    }

    prevMembership = nextMembership;

    if (joined.length === 0 && left.length === 0) return false;

    if (soloMode) {
      const botCount = nextPlayers.filter((p) => p.isBot).length;
      const botCountText = formatCount(botCount, t("lobby.sr.botOne"), t("lobby.sr.botOther"));
      if (joined.length > 0 && left.length === 0) {
        announcePolite(
          joined.length === 1
            ? t("lobby.sr.botAddedOne", { countText: botCountText })
            : t("lobby.sr.botAddedMany", { added: joined.length, countText: botCountText }),
        );
      } else if (left.length > 0 && joined.length === 0) {
        announcePolite(
          left.length === 1
            ? t("lobby.sr.botRemovedOne", { countText: botCountText })
            : t("lobby.sr.botRemovedMany", { removed: left.length, countText: botCountText }),
        );
      } else {
        announcePolite(t("lobby.sr.botsUpdated", { countText: botCountText }));
      }
      return true;
    }

    const totalCount = nextPlayers.length;
    const totalCountText = formatCount(
      totalCount,
      t("lobby.sr.playerOne"),
      t("lobby.sr.playerOther"),
    );
    const singleJoined = joined.length === 1 ? joined[0] : undefined;
    const singleLeft = left.length === 1 ? left[0] : undefined;
    if (singleJoined && left.length === 0) {
      announcePolite(
        t("lobby.sr.playerJoined", { nickname: singleJoined.nickname, countText: totalCountText }),
      );
    } else if (joined.length > 1 && left.length === 0) {
      announcePolite(
        t("lobby.sr.playersJoined", { joined: joined.length, countText: totalCountText }),
      );
    } else if (singleLeft && joined.length === 0) {
      announcePolite(
        t("lobby.sr.playerLeft", { nickname: singleLeft.nickname, countText: totalCountText }),
      );
    } else if (left.length > 1 && joined.length === 0) {
      announcePolite(t("lobby.sr.playersLeft", { left: left.length, countText: totalCountText }));
    } else {
      announcePolite(t("lobby.sr.playersUpdated", { countText: totalCountText }));
    }
    return true;
  };

  const patch = (
    room: RoomState,
    peerStatus: PeerStatus,
    blockedPlayers?: readonly BlockedPlayerInfo[],
    nextRelayFailoverActive?: boolean,
  ): void => {
    currentRoom = room;

    if (!soloMode) {
      invitePanel?.update(
        room.code,
        currentBaseUrl,
        Boolean(room.isLocked),
        undefined,
        room.settings.country,
        currentHideRoomCode,
      );
      if (peerStatusBadge && peerReconnectSlot && peerStatus !== lastPeerStatus) {
        lastPeerStatus = peerStatus;
        const statusLabel = renderPeerBadgeContent(
          peerStatusBadge,
          peerReconnectSlot,
          peerStatus,
          isHost,
          callbacks.onReconnect,
        );
        announcePolite(statusLabel);
      }
    }

    playerRoster.sync(room, peerStatus, blockedPlayers, nextRelayFailoverActive);
    const membershipAnnounced = announceMembershipDelta(room);

    if (soloMode && soloAvatarControls) {
      const soloPlayer = Object.values(room.players).find((p) => p.isHost);
      if (soloPlayer) {
        soloAvatarControls.setValue(resolveEditableAvatar(soloPlayer));
      }
    }

    const players = Object.values(room.players);
    if (reactionTray) {
      reactionTray.element.hidden = players.length === 0;
    }
    const botCount = players.filter((p) => p.isBot).length;
    const connectedCount = players.filter((p) => p.connected || p.isBot).length;
    const activeMode = resolveLobbyMode(room.settings.constraintMode);

    if (hostSettingsPanel) {
      hostSettingsPanel.sync(room, botCount);

      const roomCountry: CountryCode = room.settings.country ?? DEFAULT_COUNTRY_CODE;
      const customPoolCount = normalizeCustomConstraintPool(
        room.settings.customConstraintPool,
        roomCountry,
      ).length;
      const hasValidCustomPool = activeMode !== "custom" || customPoolCount > 0;
      const humanGuests = players.filter((p) => !p.isHost && !p.isBot && p.connected);
      const readyGuestsCount = humanGuests.filter((p) => p.ready === true).length;
      const showReadyCounter = !soloMode && humanGuests.length > 0;
      const allGuestsReady = showReadyCounter && readyGuestsCount === humanGuests.length;
      if (readyGuestsCount > 0 || !showReadyCounter) {
        rulesResetNoticeVisible = false;
      }
      const readyCounterKey = showReadyCounter ? `${readyGuestsCount}/${humanGuests.length}` : "";
      readyCounterPill.hidden = !showReadyCounter;
      readyCounterPill.className = `${showReadyCounter ? "" : "hidden "}${READY_COUNTER_BASE_CLASS} ${allGuestsReady ? READY_COUNTER_ALL_READY_CLASS : READY_COUNTER_WAITING_CLASS}`;
      readyCounterPill.dataset["readyState"] = allGuestsReady ? "all-ready" : "waiting";
      if (allGuestsReady !== lastReadyCounterAllReady) {
        lastReadyCounterAllReady = allGuestsReady;
        readyCounterIconSlot.dataset["readyCounterIcon"] = allGuestsReady ? "all-ready" : "waiting";
        readyCounterIconSlot.replaceChildren(
          allGuestsReady
            ? icon(Check, "w-4 h-4 text-emerald-400 shrink-0")
            : icon(Clock, "w-4 h-4 text-slate-400 shrink-0"),
        );
      }

      if (showReadyCounter) {
        const readyLabel = t("lobby.readyCounter", {
          ready: readyGuestsCount,
          total: humanGuests.length,
        });
        readyCounterText.textContent = readyLabel;
        if (
          lastReadyCounterKey !== null &&
          lastReadyCounterKey !== readyCounterKey &&
          !membershipAnnounced
        ) {
          announcePolite(readyLabel);
        }
      }
      lastReadyCounterKey = readyCounterKey;

      const canStart = connectedCount >= 2 && hasValidCustomPool;
      startBtn.disabled = !canStart;
      const showRulesResetNotice = canStart && rulesResetNoticeVisible && showReadyCounter;
      if (connectedCount < 2) {
        startHelper.textContent = soloMode ? t("lobby.needOneBot") : t("lobby.needTwoPlayers");
      } else if (!hasValidCustomPool) {
        startHelper.textContent = t("lobby.needCustomRule");
      } else if (showRulesResetNotice) {
        startHelper.textContent = t("lobby.readyResetNotice");
      }
      const nextHelperVisible = !canStart || showRulesResetNotice;
      startHelper.hidden = !nextHelperVisible;
      const canStartChanged = lastCanStart !== null && canStart !== lastCanStart;
      const helperVisibilityChanged =
        lastStartHelperVisible !== null && nextHelperVisible !== lastStartHelperVisible;
      lastCanStart = canStart;
      lastStartHelperVisible = nextHelperVisible;
      if (!startBarResizeObserver && (canStartChanged || helperVisibilityChanged)) {
        syncScrollPaddingBottom();
      }
    } else if (playerSettingsSummary) {
      if (guestReadyBtn) {
        const selfPlayer = localPlayerId ? room.players[localPlayerId] : undefined;
        const isReady = Boolean(selfPlayer?.ready);
        const isPeerReady = peerStatus === "ready";
        guestReadyBtn.disabled = !isPeerReady;
        if (!isPeerReady) {
          syncActionButton(guestReadyBtn, { ariaLabel: null });
          const offlineLabel =
            peerStatus === "connecting" || peerStatus === "idle"
              ? t("lobby.guest.readyConnecting")
              : t("lobby.guest.readyReconnecting");
          guestReadyBtn.replaceChildren(
            icon(RefreshCw, "w-4 h-4 animate-spin shrink-0"),
            el("span", { text: offlineLabel }),
          );
          guestReadyBtn.className =
            "w-full min-h-[48px] rounded-2xl border border-slate-600/50 bg-slate-800/70 text-slate-300 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition opacity-65 cursor-not-allowed";
        } else {
          syncToggleButton(guestReadyBtn, { pressed: isReady });
          guestReadyBtn.replaceChildren(
            el("span", { text: t("lobby.guest.ready") }),
            ...(isReady ? [icon(Check, "w-4 h-4 text-emerald-300 shrink-0")] : []),
          );
          guestReadyBtn.className = isReady
            ? "w-full min-h-[48px] rounded-2xl border border-emerald-400/50 bg-emerald-500/20 hover:bg-emerald-500/25 text-emerald-200 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99] shadow-[0_0_20px_rgba(16,185,129,0.2)]"
            : "w-full min-h-[48px] rounded-2xl border border-emerald-500/35 bg-emerald-950/50 hover:bg-emerald-900/60 text-emerald-100 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]";
        }
      }

      spectatorSeatClaimCard?.sync(room, peerStatus);

      const activeCountry = resolveGameCountry(room.settings.country);
      const customPool =
        activeMode === "custom"
          ? normalizeCustomConstraintPool(room.settings.customConstraintPool, activeCountry)
          : [];
      const autoAdvanceSec = resolveResultsAutoAdvanceSec(room.settings, { soloMode });
      const finalRoundDouble = room.settings.finalRoundMultiplier !== false;
      const friendlyNicknamesOn = room.settings.friendlyNicknames === true;
      const nextSettingsSummarySignature = `${activeCountry}|${activeMode}|${room.settings.roundsCount}|${room.settings.roundDurationSec}|${autoAdvanceSec}|${finalRoundDouble ? 1 : 0}|${friendlyNicknamesOn ? 1 : 0}|${customPool.join(",")}`;
      if (nextSettingsSummarySignature !== lastSettingsSummarySignature) {
        lastSettingsSummarySignature = nextSettingsSummarySignature;
        const countryMeta = getCountryMeta(activeCountry);
        const modePreset = getLobbyModePresets(activeCountry)[activeMode];
        const customRuleLabels = customPool.map(
          (id) => getConstraintById(id, activeCountry, uiLocale).label,
        );
        const guestBadgeText =
          activeMode === "custom"
            ? formatCustomModeBadgeText(customPool.length)
            : modePreset.guestBadge;
        const pills = [
          t("lobby.summary.rounds", { count: room.settings.roundsCount }),
          t("lobby.summary.secPerRound", { sec: room.settings.roundDurationSec }),
          ...(autoAdvanceSec > 0 ? [t("lobby.summary.autoAdvance", { sec: autoAdvanceSec })] : []),
        ];
        const shownRuleLabels =
          customRuleLabels.length <= 4 ? customRuleLabels : customRuleLabels.slice(0, 4);
        const customSummaryLine =
          activeMode === "custom" && customRuleLabels.length > 0
            ? el(
                "p",
                {
                  id: "guest-custom-rules-summary",
                  className: "w-full text-center text-xs text-slate-300 mt-1 leading-relaxed",
                  attrs: { title: customRuleLabels.join(" • ") },
                },
                t("lobby.summary.activeRulesPrefix"),
                isolateUiLocaleText(shownRuleLabels.join(" • "), uiLocale),
                customRuleLabels.length > 4
                  ? t("lobby.summary.andMore", { count: customRuleLabels.length - 4 })
                  : null,
              )
            : null;

        playerSettingsSummary.replaceChildren(
          el(
            "span",
            {
              id: "guest-country-badge",
              className:
                "px-3 py-1 rounded-full border border-sky-400/40 bg-sky-500/15 text-sky-200 text-xs font-bold",
              dataset: {
                guestCountryBadge: "true",
                country: activeCountry,
              },
            },
            renderCountryLabel(countryMeta),
          ),
          el(
            "span",
            {
              id: "guest-mode-badge",
              className: `px-3 py-1 rounded-full border text-xs font-bold ${modePreset.guestBadgeClass}`,
              attrs:
                activeMode === "custom" && customRuleLabels.length > 0
                  ? { title: customRuleLabels.join(" • ") }
                  : undefined,
              dataset: {
                guestModeBadge: "true",
                constraintMode: activeMode,
                ...(activeMode === "custom" ? { customRuleCount: String(customPool.length) } : {}),
              },
            },
            guestBadgeText,
            ...(activeMode !== "custom" && modePreset.glyph
              ? [" ", decorativeIcon(modePreset.glyph)]
              : []),
          ),
          ...pills.map((label) =>
            el("span", {
              className:
                "px-3 py-1 rounded-full bg-slate-800/80 border border-slate-700 text-xs font-bold text-slate-200",
              text: label,
            }),
          ),
          ...(finalRoundDouble
            ? [
                el(
                  "span",
                  {
                    id: "guest-final-round-multiplier-badge",
                    className:
                      "inline-flex items-center gap-1 px-3 py-1 rounded-full border border-amber-400/50 bg-amber-400/15 text-amber-200 text-xs font-bold",
                    dataset: { finalRoundMultiplier: "true" },
                  },
                  icon(Zap, "w-3.5 h-3.5 text-amber-300 shrink-0"),
                  el(
                    "span",
                    {},
                    t("lobby.summary.finalRoundMultiplierPrefix"),
                    el("bdi", { attrs: { dir: "ltr" }, text: "2×" }),
                  ),
                ),
              ]
            : []),
          ...(friendlyNicknamesOn
            ? [
                el(
                  "span",
                  {
                    id: "guest-friendly-nicknames-badge",
                    className:
                      "inline-flex items-center gap-1 px-3 py-1 rounded-full border border-emerald-400/50 bg-emerald-500/15 text-emerald-200 text-xs font-bold",
                    dataset: { friendlyNicknames: "true" },
                  },
                  icon(ShieldCheck, "w-3.5 h-3.5 text-emerald-300 shrink-0"),
                  el("span", { text: t("lobby.friendlyNicknamesBadge") }),
                ),
              ]
            : []),
          ...(customSummaryLine ? [customSummaryLine] : []),
        );
      }
    }
  };

  patch(initialRoom, initialPeerStatus);

  return {
    element: main,
    patch,
    setHideRoomCode: (hidden: boolean) => {
      currentHideRoomCode = hidden;
      if (!soloMode) {
        invitePanel?.update(
          currentRoom.code,
          currentBaseUrl,
          Boolean(currentRoom.isLocked),
          undefined,
          currentRoom.settings.country,
          currentHideRoomCode,
        );
      }
    },
    resetClaimPending: () => {
      spectatorSeatClaimCard?.resetClaimPending();
    },
    showRulesResetNotice: () => {
      if (!isHost || soloMode) return;
      rulesResetNoticeVisible = true;
    },
    dispose: () => {
      disposed = true;
      soloAvatarControls?.dispose();
      if (scrollPaddingRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollPaddingRafId);
        scrollPaddingRafId = null;
      }
      startBarResizeObserver?.disconnect();
      startBarResizeObserver = null;
      lastScrollPaddingValue = null;
      if (stickyStartBar) {
        document.documentElement.style.removeProperty(SCROLL_PADDING_BOTTOM_VAR);
      }
      hostSettingsPanel?.dispose();
      playerRoster.dispose();
      spectatorSeatClaimCard?.dispose();
      reactionTray?.dispose();
      invitePanel?.dispose();
    },
  };
}
