/**
 * Lobby Screen (`room.phase === "lobby"`).
 *
 * Implements targeted in-place DOM patching for:
 * - `#peer-status-badge` (live PeerJS connection indicator — fixes #6 P1-9)
 * - `#player-list` (player roster, bot badges, 44px kick buttons — never blurs inputs!)
 * - Settings summary & Start button state
 * - QR code (bundled `qrcode` library, zero CDN) + localhost warning + Copy/Share Invite Link
 * - Host-Also-Plays toggle + editable host nickname (zero ghost player!)
 */

import {
  Bot,
  Check,
  ChevronLeft,
  Clock,
  Crown,
  Eye,
  Lock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryCalibration, stripBotSuffix } from "@/engine/calibration";
import * as constraintsMod from "@/engine/constraints";
import {
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getConstraintById,
  getConstraintsForCountry,
  getSpicyActiveConstraintIds,
  normalizeCustomConstraintPool,
} from "@/engine/constraints";
import { getLocale, getLocaleDir, t, tLocale, type UiLocale } from "@/i18n";
import { MAX_NICKNAME_REROLLS } from "@/i18n/friendlyNicknames";
import {
  buildRulePresetUrl,
  deleteRulePreset,
  loadRulePresets,
  MAX_RULE_PRESET_NAME_LENGTH,
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  type RulePresetCollisionPolicy,
  type SavedRulePreset,
  saveRulePreset,
} from "@/network/rulePresets";
import { detectSafeBaseUrl } from "@/network/url";

import {
  type AppRole,
  type BotDifficulty,
  type ConstraintDefinition,
  type ConstraintId,
  type ConstraintMode,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_PLAYER_AVATAR,
  GAME_COUNTRIES,
  type GameCountry,
  type GameSettings,
  getFallbackAvatar,
  getOwnRecordValue,
  getRandomAvatar,
  isValidAvatarColor,
  isValidAvatarEmoji,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type Player,
  type PlayerAvatar,
  type ReactionEmoji,
  type ResultsAutoAdvanceSec,
  type RoomState,
  type RoundDurationSec,
  type RoundsCount,
  resolveGameCountry,
  resolveResultsAutoAdvanceSec,
} from "@/types";
import { announceAssertive, announcePolite } from "../announcer";
import { applyUiLocaleAttributes, isolateUiLocaleText } from "../bidi";
import {
  createPlayerAvatarBadge,
  describeAvatar,
  formatAvatarTriggerLabel,
} from "../components/avatarBadge";
import {
  type AvatarControlGroupView,
  createAvatarControlGroup,
  getAvatarPickerLoadErrorMessage,
} from "../components/avatarControlGroup";
import type { AvatarPickerView } from "../components/avatarPicker";
import {
  type BlockedPlayerInfo,
  createBlockedPlayersListController,
} from "../components/blockedPlayersList";
import { createInvitePanel } from "../components/invitePanel";
import {
  createKickConfirmationController,
  createKickPlayerControls,
  KICK_ARMED_ROW_CLASS,
} from "../components/kickPlayerButton";
import { createRadioPillGroup, type RadioPillGroupView } from "../components/radioPillGroup";
import { createReactionTray } from "../components/reactions";
import { createRecoveryActionButton } from "../components/recoveryBanner";
import {
  decorativeIcon,
  el,
  focusFirstAvailable,
  formatCount,
  icon,
  renderCountryLabel,
  replaceChildrenPreservingFocus,
  setDisabledPreservingFocus,
  setFieldError,
  shareOrCopy,
  shortcutKeycap,
  syncActionButton,
  syncToggleButton,
  transferFocusIfContained,
} from "../dom";
import { avatarPickerLoader } from "../loaders/componentLoaders";
import { constraintsLoader } from "../loaders/engineLoaders";
import {
  createShareActionRow,
  type ShareActionRowHandle,
  type ShareIntentPayload,
} from "../shareIntents";
import type { ToastOptions } from "../toastController";

function formatPlayersHeading(count: number, maxPlayers?: number): string {
  return maxPlayers != null
    ? t("lobby.playersHeadingWithMax", { count, max: maxPlayers })
    : t("lobby.playersHeading", { count });
}

export type { BlockedPlayerInfo } from "../components/blockedPlayersList";

interface HostNickInputOptions {
  className: string;
  placeholder: string;
  initialValue: string;
  extraAttrs?: Record<string, string | number | boolean | null | undefined>;
  onInput: (value: string) => void;
  onBlur: () => void;
}

function createHostNickInput(options: HostNickInputOptions): HTMLInputElement {
  const input = el("input", {
    id: "inp-host-nick",
    className: options.className,
    attrs: {
      type: "text",
      lang: getLocale(),
      autocomplete: "nickname",
      enterkeyhint: "done",
      maxlength: "18",
      ...options.extraAttrs,
      placeholder: options.placeholder,
      value: options.initialValue,
    },
    on: {
      input: () => {
        options.onInput(input.value);
      },
      keydown: (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          options.onBlur();
          input.blur();
        }
      },
      blur: () => {
        options.onBlur();
      },
    },
  });
  return input;
}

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

function getDifficultyLabel(difficulty: BotDifficulty): string {
  if (difficulty === "easy") return t("lobby.diffEasy");
  if (difficulty === "hard") return t("lobby.diffHard");
  return t("lobby.diffMedium");
}

type LobbyConstraintMode = "classic" | "spicy" | "none" | "custom";

interface LobbyModePreset {
  label: string;
  guestBadge: string;
  tierLabel: string;
  glyph?: string;
  tierClass: string;
  guestBadgeClass: string;
  preview: string;
}

const LOBBY_MODE_ORDER: readonly LobbyConstraintMode[] = ["classic", "spicy", "none", "custom"];

export function getLobbyModePresets(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  lang: UiLocale = getLocale(),
): Readonly<Record<LobbyConstraintMode, LobbyModePreset>> {
  const isUS = country === "US";
  const tr = (key: Parameters<typeof tLocale>[1]) => tLocale(lang, key);
  return {
    classic: {
      label: tr("lobby.mode.classic.label"),
      guestBadge: tr("lobby.mode.classic.guestBadge"),
      tierLabel: tr(isUS ? "lobby.mode.classic.usTier" : "lobby.mode.classic.ilTier"),
      tierClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
      guestBadgeClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
      preview: tr(isUS ? "lobby.mode.classic.usPreview" : "lobby.mode.classic.ilPreview"),
    },
    spicy: {
      label: tr("lobby.mode.spicy.label"),
      guestBadge: tr("lobby.mode.spicy.guestBadge"),
      tierLabel: tr(isUS ? "lobby.mode.spicy.usTier" : "lobby.mode.spicy.ilTier"),
      glyph: "🌶️",
      tierClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
      guestBadgeClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
      preview: tr(isUS ? "lobby.mode.spicy.usPreview" : "lobby.mode.spicy.ilPreview"),
    },
    none: {
      label: tr("lobby.mode.none.label"),
      guestBadge: tr("lobby.mode.none.guestBadge"),
      tierLabel: tr("lobby.mode.none.tier"),
      tierClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
      guestBadgeClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
      preview: tr(isUS ? "lobby.mode.none.usPreview" : "lobby.mode.none.ilPreview"),
    },
    custom: {
      label: tr("lobby.mode.custom.label"),
      guestBadge: tr("lobby.mode.custom.guestBadge"),
      tierLabel: tr(isUS ? "lobby.mode.custom.usTier" : "lobby.mode.custom.ilTier"),
      tierClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
      guestBadgeClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
      preview: tr(isUS ? "lobby.mode.custom.usPreview" : "lobby.mode.custom.ilPreview"),
    },
  };
}

export function resolveLobbyMode(mode: ConstraintMode): LobbyConstraintMode {
  if (mode === "spicy" || mode === "none" || mode === "custom") return mode;
  return "classic";
}

export { normalizeCustomConstraintPool } from "@/engine/constraints";

function formatCustomModeBadgeText(count: number): string {
  if (count <= 0) return t("lobby.mode.custom.label");
  const countLabel = formatCount(count, t("lobby.customRuleOne"), t("lobby.customRuleOther"));
  return t("lobby.customBadgeWithCount", { countLabel });
}

function getPlayerListSignature(room: RoomState): string {
  return Object.values(room.players)
    .map(
      (p) =>
        `${p.id}|${p.nickname}|${p.isHost ? 1 : 0}|${p.isBot ? 1 : 0}|${p.avatarEmoji ?? ""}|${p.avatarColor ?? ""}|${p.botEmoji ?? ""}|${p.botTag ?? ""}|${p.connected ? 1 : 0}|${p.ready ? 1 : 0}|${p.nicknameRerollsRemaining ?? ""}`,
    )
    .join("\n");
}

function resolveEditableAvatar(player: Player): PlayerAvatar {
  const fallback = getFallbackAvatar(player.id);
  return {
    emoji: isValidAvatarEmoji(player.avatarEmoji) ? player.avatarEmoji : fallback.emoji,
    color: isValidAvatarColor(player.avatarColor) ? player.avatarColor : fallback.color,
  };
}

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
    // Live Peer Status Pill (read-only) + dedicated sibling reconnect button slot
    peerStatusBadge = el("div", {
      id: "peer-status-badge",
    });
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
      {
        className: "w-full flex flex-col items-center gap-2.5",
      },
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

  // Players Roster (patched in-place via `#player-list`)
  const playerCountHeading = el("h2", {
    className: "text-lg font-black text-white",
    text: formatPlayersHeading(Object.keys(initialRoom.players).length),
    attrs: { tabindex: "-1" },
  });

  const playerList = el("ul", {
    id: "player-list",
    className: soloMode ? "contents" : "space-y-2",
  });

  const soloBotsCountHint = soloMode
    ? el("span", {
        className: "text-xs font-semibold text-slate-400",
      })
    : null;

  const LOBBY_AVATAR_BADGE_BASE_LABEL = t("lobby.avatarChange");

  let isLobbyPickerOpen = false;
  let lobbyAvatarPicker: AvatarPickerView | null = null;
  let isEditingGuestNick = false;
  let guestNickDraft = "";
  let guestNickError: string | null = null;
  let lastFriendlySelfNickname: string | null =
    initialRoom.settings.friendlyNicknames === true && localPlayerId
      ? (initialRoom.players[localPlayerId]?.nickname ?? null)
      : null;

  const blockedPlayersBanner = el("div", {
    id: "lobby-blocked-players-banner",
    className: "rounded-2xl bg-amber-500/10 border border-amber-400/30 p-3 space-y-2.5",
    attrs: {
      hidden: true,
      role: "region",
      "aria-label": t("lobby.blocked.regionAria"),
    },
  });

  const blockedPlayersController = createBlockedPlayersListController({
    initialBlockedPlayers: options?.blockedPlayers ?? [],
    variant: "banner",
    unblockAllButtonId: "btn-unblock-all-players",
    maxRefreshMs: 15_000,
    minRefreshMs: 0,
    onEmpty: () => {
      if (!blockedPlayersBanner.hidden) {
        transferFocusIfContained(blockedPlayersBanner, playerCountHeading);
      }
      blockedPlayersBanner.hidden = true;
      blockedPlayersBanner.replaceChildren();
    },
    onRender: (headerRow, rowsList) => {
      blockedPlayersBanner.hidden = false;
      replaceChildrenPreservingFocus(
        blockedPlayersBanner,
        el("div", { className: "space-y-2" }, headerRow, rowsList),
        {
          itemSelector: "button[data-unblock-player-id]",
          fallbacks: [playerCountHeading],
        },
      );
    },
    onUnblockPlayer: callbacks.onUnblockPlayer,
    onUnblockAllPlayers: callbacks.onUnblockAllPlayers,
  });

  const renderBlockedPlayersBanner = (blockedPlayers?: readonly BlockedPlayerInfo[]): void => {
    if (!isHost || soloMode) {
      blockedPlayersController.dispose();
      blockedPlayersBanner.hidden = true;
      blockedPlayersBanner.replaceChildren();
      return;
    }
    if (disposed) {
      return;
    }
    if (blockedPlayers !== undefined) {
      blockedPlayersController.update(blockedPlayers);
    } else {
      blockedPlayersController.render();
    }
  };

  const TRANSFER_ARMED_ROW_CLASS =
    "bg-amber-950/20 border-amber-400/50 shadow-[0_0_16px_rgba(245,158,11,0.12)]";

  let relayFailoverActive = Boolean(options?.relayFailoverActive);
  let transferArmedPlayerId: string | null = null;
  let autoFailoverPillRef: HTMLElement | null = null;

  const isTransferEligiblePlayer = (player: Player): boolean =>
    Boolean(
      isHost &&
        !soloMode &&
        relayFailoverActive &&
        callbacks.onTransferHost &&
        !player.isHost &&
        !player.isBot &&
        player.connected,
    );

  const isFocusInsideTransferArmedRow = (playerId: string): boolean => {
    if (typeof document === "undefined" || !(document.activeElement instanceof Node)) {
      return false;
    }
    const armedRow = playerList.querySelector(`[data-lobby-player-id="${playerId}"]`);
    return Boolean(armedRow?.contains(document.activeElement));
  };

  const cancelTransferArm = (cancelOptions?: { restoreFocus?: boolean }): void => {
    if (transferArmedPlayerId === null) return;
    const prevId = transferArmedPlayerId;
    transferArmedPlayerId = null;
    renderPlayerList(currentRoom);
    if (cancelOptions?.restoreFocus) {
      playerList
        .querySelector<HTMLButtonElement>(`[data-transfer-host-player-id="${prevId}"]`)
        ?.focus();
    }
  };

  const armTransferHost = (playerId: string): void => {
    kickConfirmController.reset();
    transferArmedPlayerId = playerId;
    renderPlayerList(currentRoom);
    playerList
      .querySelector<HTMLButtonElement>(`[data-confirm-transfer-host-id="${playerId}"]`)
      ?.focus();
  };

  const handleTransferDocumentPointerDown = (ev: Event): void => {
    if (transferArmedPlayerId === null) return;
    const armedRow = playerList.querySelector(`[data-lobby-player-id="${transferArmedPlayerId}"]`);
    if (armedRow && ev.target instanceof Node && armedRow.contains(ev.target)) {
      return;
    }
    cancelTransferArm({ restoreFocus: false });
  };

  const handleTransferDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape" || transferArmedPlayerId === null) return;
    if (typeof document !== "undefined" && document.querySelector("dialog[open]")) {
      return;
    }
    const focusInsideRow = isFocusInsideTransferArmedRow(transferArmedPlayerId);
    const activeTag =
      typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement.tagName
        : "";
    if (!focusInsideRow && (activeTag === "INPUT" || activeTag === "TEXTAREA")) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    cancelTransferArm({ restoreFocus: focusInsideRow });
  };

  if (isHost && !soloMode && typeof document !== "undefined") {
    document.addEventListener("pointerdown", handleTransferDocumentPointerDown);
    document.addEventListener("keydown", handleTransferDocumentKeyDown);
  }

  const kickConfirmController = createKickConfirmationController({
    enabled: isHost && !soloMode,
    container: playerList,
    getArmedRow: (playerId) => playerList.querySelector(`[data-lobby-player-id="${playerId}"]`),
    onStateChange: (change) => {
      if (change.reason === "arm") {
        transferArmedPlayerId = null;
      }
      renderPlayerList(currentRoom, change.focusConfirmForId, change.focusKickForId);
    },
  });

  const isEditableSelf = (player: Player): boolean =>
    !isSpectator && (player.id === localPlayerId || (isHost && player.isHost));

  const renderPlayerList = (
    room: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
  ): void => {
    const players: Player[] = Object.values(room.players);
    kickConfirmController.reconcile(players);
    if (transferArmedPlayerId !== null) {
      const target = players.find((p) => p.id === transferArmedPlayerId);
      if (!target || !isTransferEligiblePlayer(target)) {
        transferArmedPlayerId = null;
      }
    }

    if (soloMode) {
      const calibration = getCountryCalibration(room.settings.country);
      const bots = players.filter((p) => p.isBot);
      if (soloBotsCountHint) {
        soloBotsCountHint.textContent = t("lobby.solo.botsCount", { count: bots.length });
      }
      const fragment = document.createDocumentFragment();
      for (const bot of bots) {
        const removeBtn = el(
          "button",
          {
            className:
              "min-h-[44px] min-w-[44px] -me-1 rounded-full text-slate-400 hover:text-rose-200 hover:bg-rose-500/20 inline-flex items-center justify-center transition",
            attrs: {
              type: "button",
              "aria-label": t("lobby.solo.removeBotAria", { nickname: bot.nickname }),
            },
            dataset: { kickBtn: "true" },
            on: { click: () => callbacks.onKickPlayer(bot.id) },
          },
          icon(X, "w-3.5 h-3.5"),
        );

        fragment.appendChild(
          el(
            "li",
            {
              className:
                "inline-flex items-center gap-1.5 min-h-[44px] bg-slate-900/85 border border-slate-700/75 rounded-full ps-2 pe-1 text-xs font-bold text-slate-100",
            },
            createPlayerAvatarBadge(bot, { size: "xs", className: "rounded-full" }),
            el("span", {
              className: "text-xs font-bold text-slate-100 max-w-[110px] truncate",
              text: uiLocale
                ? stripBotSuffix(bot.nickname, uiLocale)
                : bot.nickname.replace(calibration.botSuffixPattern, ""),
            }),
            removeBtn,
          ),
        );
      }
      replaceChildrenPreservingFocus(playerList, fragment, {
        itemSelector: 'button[data-kick-btn="true"]',
        fallbacks: [addOneBotBtn, hostNickInput, startBtn],
      });
      return;
    }

    playerCountHeading.textContent = formatPlayersHeading(
      players.length,
      isSpectator ? MAX_PLAYERS_PER_ROOM : undefined,
    );

    const activeGuestNickInput =
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLInputElement &&
      document.activeElement.id === "inp-guest-nick"
        ? document.activeElement
        : null;
    const savedGuestNickSelection = activeGuestNickInput
      ? {
          start: activeGuestNickInput.selectionStart,
          end: activeGuestNickInput.selectionEnd,
          direction: activeGuestNickInput.selectionDirection ?? undefined,
        }
      : null;

    const fragment = document.createDocumentFragment();

    if (players.length === 0) {
      isLobbyPickerOpen = false;
      isEditingGuestNick = false;
      guestNickDraft = "";
      guestNickError = null;
      fragment.appendChild(
        el("li", {
          className:
            "rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/40 px-4 py-5 text-center text-sm text-slate-300",
          text: t("lobby.emptyPlayers"),
        }),
      );
    } else {
      let hasEditableSelf = false;
      for (const player of players) {
        const isMe = isEditableSelf(player);
        if (isMe) hasEditableSelf = true;

        const badges: HTMLElement[] = [];
        if (isMe) {
          badges.push(
            el("span", {
              className:
                "px-2 py-0.5 rounded-full bg-indigo-500/25 border border-indigo-400/40 text-indigo-200 text-[11px] font-bold",
              text: t("lobby.badge.you"),
            }),
          );
        }
        if (player.isHost) {
          badges.push(
            el("span", {
              className:
                "px-2 py-0.5 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-200 text-[11px] font-bold",
              text: t("lobby.badge.host"),
            }),
          );
        }
        if (player.isBot) {
          badges.push(
            el("span", {
              className:
                "px-2 py-0.5 rounded-full bg-violet-500/20 border border-violet-400/40 text-violet-200 text-[11px] font-bold",
              text: t("lobby.badge.bot"),
            }),
          );
        }
        if (!player.connected && !player.isBot) {
          badges.push(
            el("span", {
              className:
                "px-2 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/40 text-rose-200 text-[11px] font-bold",
              text: t("lobby.badge.disconnected"),
            }),
          );
        }
        if (player.ready && player.connected && !player.isHost && !player.isBot) {
          badges.push(
            el(
              "span",
              {
                className:
                  "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/35 text-emerald-300 text-[11px] font-bold",
                dataset: { readyBadge: "true" },
              },
              decorativeIcon("✓"),
              " ",
              el("span", { text: t("lobby.badge.ready") }),
            ),
          );
        }

        const closeLobbyPicker = (): void => {
          if (!isLobbyPickerOpen) return;
          isLobbyPickerOpen = false;
          renderPlayerList(currentRoom);
          playerList.querySelector<HTMLButtonElement>("#btn-lobby-avatar-badge")?.focus();
        };

        const toggleLobbyPicker = (): void => {
          isLobbyPickerOpen = !isLobbyPickerOpen;
          renderPlayerList(currentRoom);
          if (isLobbyPickerOpen) {
            if (lobbyAvatarPicker) {
              lobbyAvatarPicker.focusSelected();
            } else if (!avatarPickerLoader.get()) {
              void avatarPickerLoader
                .load()
                .then(() => {
                  if (disposed || !isLobbyPickerOpen) return;
                  renderPlayerList(currentRoom);
                  lobbyAvatarPicker?.focusSelected();
                })
                .catch(() => {
                  // benign-catch: avatar picker chunk failure handled via user notification
                  if (!disposed && isLobbyPickerOpen) {
                    isLobbyPickerOpen = false;
                    renderPlayerList(currentRoom);
                    const errMsg = getAvatarPickerLoadErrorMessage();
                    if (callbacks.onNotify) {
                      callbacks.onNotify(errMsg);
                    } else {
                      announcePolite(errMsg);
                    }
                  }
                });
            }
          }
        };

        const editableAvatar = isMe ? resolveEditableAvatar(player) : null;
        const avatarBadge = createPlayerAvatarBadge(player, { size: "md" });
        const avatarNode =
          isMe && editableAvatar
            ? el(
                "button",
                {
                  id: "btn-lobby-avatar-badge",
                  className:
                    "min-h-[44px] min-w-[44px] rounded-xl inline-flex items-center justify-center shrink-0 hover:scale-[1.04] transition",
                  attrs: {
                    type: "button",
                    "aria-label": formatAvatarTriggerLabel(
                      editableAvatar,
                      LOBBY_AVATAR_BADGE_BASE_LABEL,
                    ),
                    "aria-expanded": String(isLobbyPickerOpen),
                    "aria-controls": "lobby-avatar-picker",
                    title: t("lobby.avatarChange"),
                  },
                  on: {
                    click: () => toggleLobbyPicker(),
                    keydown: (ev) => {
                      if (ev.key === "Escape" && isLobbyPickerOpen) {
                        ev.preventDefault();
                        closeLobbyPicker();
                      }
                    },
                  },
                },
                avatarBadge,
              )
            : avatarBadge;

        const friendlyNicknamesActive = room.settings.friendlyNicknames === true;
        const canEditGuestNickname = isMe && !player.isHost && !friendlyNicknamesActive;
        const canRerollGuestNickname = isMe && !player.isHost && friendlyNicknamesActive;
        if (friendlyNicknamesActive && isEditingGuestNick) {
          isEditingGuestNick = false;
          guestNickDraft = "";
          guestNickError = null;
        }
        const isEditingThisRow = canEditGuestNickname && isEditingGuestNick;

        const startGuestNickEdit = (): void => {
          isEditingGuestNick = true;
          guestNickDraft = player.nickname;
          guestNickError = null;
          renderPlayerList(currentRoom);
          const nextInput = playerList.querySelector<HTMLInputElement>("#inp-guest-nick");
          if (nextInput) {
            nextInput.focus();
            nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
          }
        };

        const cancelGuestNickEdit = (): void => {
          isEditingGuestNick = false;
          guestNickDraft = "";
          guestNickError = null;
          renderPlayerList(currentRoom);
          playerList.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.focus();
        };

        const commitGuestNickEdit = (): void => {
          const trimmed = guestNickDraft.trim().slice(0, 18);
          if (trimmed.length < 2) {
            guestNickError = t("lobby.guestNickMinError");
            announceAssertive(guestNickError);
            renderPlayerList(currentRoom);
            playerList.querySelector<HTMLInputElement>("#inp-guest-nick")?.focus();
            return;
          }
          isEditingGuestNick = false;
          guestNickDraft = "";
          guestNickError = null;
          callbacks.onUpdateNickname?.(trimmed);
          renderPlayerList(currentRoom);
          playerList.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.focus();
        };

        const remainingRerolls = Math.max(
          0,
          typeof player.nicknameRerollsRemaining === "number"
            ? player.nicknameRerollsRemaining
            : MAX_NICKNAME_REROLLS,
        );
        const rerollDisabled = remainingRerolls <= 0 || currentPeerStatusForClaim !== "ready";
        const rerollVisibleLabel = t("lobby.rerollNickname", { remaining: remainingRerolls });
        const rerollAriaLabel =
          remainingRerolls > 1
            ? t("lobby.rerollNicknameAria", { remaining: remainingRerolls })
            : remainingRerolls === 1
              ? t("lobby.rerollNicknameOneAria")
              : t("lobby.rerollNicknameEmptyAria");

        const editNicknameBtn = canRerollGuestNickname
          ? el(
              "button",
              {
                id: "btn-reroll-guest-nickname",
                className:
                  "min-h-[44px] min-w-[44px] inline-flex items-center gap-1.5 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-amber-200 hover:text-amber-100 disabled:opacity-45 disabled:cursor-not-allowed text-xs font-bold px-3 rounded-xl transition-colors active:scale-95",
                attrs: {
                  type: "button",
                  disabled: rerollDisabled,
                  "aria-label": rerollAriaLabel,
                },
                dataset: {
                  rerollsRemaining: String(remainingRerolls),
                },
                on: {
                  click: () => {
                    if (remainingRerolls <= 0 || currentPeerStatusForClaim !== "ready") return;
                    callbacks.onRerollNickname?.();
                  },
                },
              },
              icon(Sparkles, "w-3.5 h-3.5 shrink-0"),
              el("span", { text: rerollVisibleLabel }),
            )
          : canEditGuestNickname && !isEditingThisRow
            ? el(
                "button",
                {
                  id: "btn-edit-guest-nickname",
                  className:
                    "min-h-[44px] inline-flex items-center gap-1.5 bg-white/5 hover:bg-white/10 border border-white/15 text-slate-200 hover:text-white text-xs font-bold px-3 rounded-xl transition-colors",
                  attrs: {
                    type: "button",
                  },
                  on: { click: startGuestNickEdit },
                },
                icon(Pencil, "w-3.5 h-3.5"),
                el("span", { text: t("lobby.editNickname") }),
              )
            : null;

        const randomAvatarBtn =
          isMe && editableAvatar
            ? el(
                "button",
                {
                  id: "btn-lobby-avatar-random",
                  className: `${isEditingThisRow ? "self-start " : ""}min-h-[44px] min-w-[44px] rounded-xl bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/35 text-lg inline-flex items-center justify-center shrink-0 active:scale-95 transition`,
                  attrs: {
                    type: "button",
                    "aria-label": t("lobby.randomAvatar"),
                    title: t("lobby.randomAvatar"),
                  },
                  on: {
                    click: () => {
                      const next = getRandomAvatar(resolveEditableAvatar(player));
                      callbacks.onUpdateAvatar?.(next);
                      lobbyAvatarPicker?.setValue(next);
                      announcePolite(t("lobby.randomAvatarSr", { desc: describeAvatar(next) }));
                    },
                  },
                },
                decorativeIcon("🎲"),
              )
            : null;

        let guestEditContent: HTMLElement | null = null;
        if (isEditingThisRow) {
          const guestNickErrorEl = el("p", {
            id: "guest-nick-error",
            className: "text-xs font-semibold text-rose-300",
            text: guestNickError ?? "",
            attrs: {
              hidden: !guestNickError,
            },
          });

          const guestNickInput = el("input", {
            id: "inp-guest-nick",
            className:
              "namesis-input min-h-[44px] w-36 sm:w-44 max-w-full rounded-xl bg-slate-950/85 border border-amber-400/90 focus:border-amber-400 focus:ring-2 focus:ring-amber-400/30 px-3 text-base sm:text-sm font-bold text-white text-start placeholder:text-slate-400",
            attrs: {
              type: "text",
              lang: getLocale(),
              dir: getLocaleDir(),
              autocomplete: "nickname",
              enterkeyhint: "done",
              maxlength: "18",
              "aria-label": t("lobby.guestNickAria"),
              placeholder: t("lobby.guestNickPlaceholder"),
            },
            on: {
              input: (ev) => {
                const target = ev.currentTarget as HTMLInputElement;
                guestNickDraft = target.value;
                if (guestNickError && guestNickDraft.trim().length >= 2) {
                  guestNickError = null;
                  guestNickErrorEl.hidden = true;
                  guestNickErrorEl.textContent = "";
                  setFieldError(target, "guest-nick-error", false);
                }
              },
              keydown: (ev) => {
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  commitGuestNickEdit();
                } else if (ev.key === "Escape") {
                  ev.preventDefault();
                  cancelGuestNickEdit();
                }
              },
            },
          });
          guestNickInput.value = guestNickDraft;
          setFieldError(guestNickInput, "guest-nick-error", Boolean(guestNickError));

          const saveNickBtn = el("button", {
            id: "btn-save-guest-nickname",
            className:
              "min-h-[44px] px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold inline-flex items-center justify-center transition-colors",
            text: t("lobby.save"),
            attrs: { type: "button" },
            on: { click: commitGuestNickEdit },
          });

          const cancelNickBtn = el("button", {
            id: "btn-cancel-guest-nickname",
            className:
              "min-h-[44px] px-4 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-slate-200 hover:text-white text-xs font-bold inline-flex items-center justify-center transition-colors",
            text: t("lobby.cancel"),
            attrs: { type: "button" },
            on: { click: cancelGuestNickEdit },
          });

          guestEditContent = el(
            "div",
            { className: "flex flex-col gap-2 min-w-0 flex-1" },
            el(
              "div",
              { className: "flex items-center gap-2 flex-wrap" },
              guestNickInput,
              ...badges,
            ),
            guestNickErrorEl,
            el("div", { className: "flex items-center gap-2" }, saveNickBtn, cancelNickBtn),
            randomAvatarBtn,
          );
        }

        const isArmed = isHost && !player.isHost && kickConfirmController.isArmed(player.id);
        const canTransferToPlayer = isTransferEligiblePlayer(player);
        const isTransferArmed = canTransferToPlayer && transferArmedPlayerId === player.id;
        const kickControls =
          isHost && !player.isHost && !isTransferArmed
            ? createKickPlayerControls({
                player,
                controller: kickConfirmController,
                onKick: (id) => callbacks.onKickPlayer(id),
              })
            : null;

        const transferControls =
          canTransferToPlayer && !isArmed
            ? isTransferArmed
              ? el(
                  "div",
                  {
                    className: "inline-flex items-center gap-1.5 shrink-0",
                    dataset: { transferConfirmGroup: "true" },
                  },
                  el(
                    "button",
                    {
                      className:
                        "min-h-[44px] px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold inline-flex items-center justify-center transition-colors whitespace-nowrap",
                      attrs: {
                        type: "button",
                        "aria-label": t("lobby.transferConfirmAria", {
                          nickname: player.nickname,
                        }),
                      },
                      dataset: { confirmTransferHostId: player.id },
                      on: {
                        click: () => {
                          transferArmedPlayerId = null;
                          callbacks.onTransferHost?.(player.id);
                        },
                      },
                    },
                    t("lobby.transferConfirmBtn"),
                  ),
                  el(
                    "button",
                    {
                      className:
                        "min-h-[44px] px-3 rounded-xl bg-slate-700/80 hover:bg-slate-600 text-slate-100 text-xs font-bold inline-flex items-center justify-center transition-colors whitespace-nowrap",
                      attrs: {
                        type: "button",
                        "aria-label": t("lobby.transferCancelAria", {
                          nickname: player.nickname,
                        }),
                      },
                      dataset: { cancelTransferHostId: player.id },
                      on: {
                        click: () => cancelTransferArm({ restoreFocus: true }),
                      },
                    },
                    t("lobby.transferCancelBtn"),
                  ),
                )
              : el(
                  "button",
                  {
                    className:
                      "min-h-[44px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-amber-200 text-xs font-bold transition-colors shrink-0 whitespace-nowrap",
                    attrs: {
                      type: "button",
                      "aria-label": t("lobby.makeHostAria", { nickname: player.nickname }),
                    },
                    dataset: {
                      transferHostBtn: "true",
                      transferHostPlayerId: player.id,
                    },
                    on: {
                      click: () => armTransferHost(player.id),
                    },
                  },
                  icon(Crown, "w-3.5 h-3.5 text-amber-300 shrink-0"),
                  el("span", { text: t("lobby.makeHost") }),
                )
            : null;

        const transferPromptParts = isTransferArmed
          ? t("lobby.transferConfirmPrompt", { nickname: "\u0000" }).split("\u0000")
          : null;

        fragment.appendChild(
          el(
            "li",
            {
              className: isArmed
                ? `flex items-center justify-between gap-2 rounded-2xl border px-3.5 py-2 transition ${KICK_ARMED_ROW_CLASS}`
                : isTransferArmed
                  ? `flex items-center justify-between gap-2 rounded-2xl border px-3.5 py-2 transition ${TRANSFER_ARMED_ROW_CLASS}`
                  : "flex items-center justify-between gap-3 rounded-2xl bg-slate-900/65 border border-slate-700/60 px-3.5 py-2 transition",
              dataset: {
                lobbyPlayerId: player.id,
                ...(isArmed ? { kickArmed: "true" } : {}),
                ...(isTransferArmed ? { transferArmed: "true" } : {}),
              },
            },
            el(
              "div",
              {
                className: `flex ${isEditingThisRow ? "items-start" : "items-center"} gap-3 min-w-0 flex-1`,
              },
              avatarNode,
              guestEditContent ??
                el(
                  "div",
                  { className: "min-w-0" },
                  el(
                    "div",
                    { className: "flex items-center gap-1.5 flex-wrap" },
                    el("bdi", {
                      className: "font-bold text-white truncate max-w-[160px] sm:max-w-[220px]",
                      text: player.nickname,
                    }),
                    ...badges,
                    editNicknameBtn,
                    randomAvatarBtn,
                  ),
                  isArmed
                    ? el("div", {
                        className: "text-[11px] font-medium text-rose-300/90",
                        text: t("lobby.kickConfirmPrompt"),
                      })
                    : isTransferArmed && transferPromptParts
                      ? el(
                          "div",
                          {
                            className: "text-xs font-medium text-amber-300/90",
                            dataset: { transferConfirmPrompt: "true" },
                          },
                          transferPromptParts[0] ?? "",
                          el("bdi", { className: "font-bold", text: player.nickname }),
                          transferPromptParts[1] ?? "",
                        )
                      : player.isBot && player.botTag
                        ? el("div", {
                            className: "text-xs text-slate-400 truncate",
                            text: player.botTag,
                          })
                        : null,
                ),
            ),
            el(
              "div",
              { className: "flex items-center gap-1.5 shrink-0" },
              !isArmed && !isTransferArmed
                ? el("span", {
                    className: `w-2.5 h-2.5 rounded-full ${player.connected || player.isBot ? "bg-emerald-400" : "bg-rose-400"}`,
                    attrs: {
                      title:
                        player.connected || player.isBot
                          ? t("lobby.statusConnected")
                          : t("lobby.badge.disconnected"),
                      "aria-hidden": "true",
                    },
                  })
                : null,
              !isArmed && !isTransferArmed && (player.connected || player.isBot)
                ? el("span", {
                    className: "sr-only",
                    text: t("lobby.statusConnected"),
                  })
                : null,
              transferControls,
              kickControls,
            ),
          ),
        );

        if (isMe && isLobbyPickerOpen) {
          const currentAvatar = resolveEditableAvatar(player);
          const loadedPicker = avatarPickerLoader.get();
          if (!lobbyAvatarPicker && loadedPicker) {
            lobbyAvatarPicker = loadedPicker.createAvatarPicker({
              id: "lobby-avatar-picker",
              value: currentAvatar,
              onChange: (next) => {
                callbacks.onUpdateAvatar?.(next);
              },
              onClose: () => {
                closeLobbyPicker();
              },
            });
          } else if (lobbyAvatarPicker) {
            lobbyAvatarPicker.setValue(currentAvatar);
          }

          if (lobbyAvatarPicker) {
            fragment.appendChild(
              el(
                "li",
                {
                  className: "list-none",
                  dataset: { lobbyAvatarDrawerRow: "true" },
                },
                lobbyAvatarPicker.element,
              ),
            );
          }
        }
      }

      if (!hasEditableSelf) {
        isLobbyPickerOpen = false;
        isEditingGuestNick = false;
        guestNickDraft = "";
        guestNickError = null;
      }
    }

    replaceChildrenPreservingFocus(playerList, fragment, {
      itemSelector: 'button[data-kick-btn="true"]',
      fallbacks: [addOneBotBtn, hostPlaysSwitch, playerCountHeading],
    });
    kickConfirmController.applyFocus(playerList, focusConfirmForId, focusKickForId);

    if (savedGuestNickSelection) {
      const restoredInput = playerList.querySelector<HTMLInputElement>("#inp-guest-nick");
      if (restoredInput && document.activeElement === restoredInput) {
        try {
          restoredInput.setSelectionRange(
            savedGuestNickSelection.start,
            savedGuestNickSelection.end,
            savedGuestNickSelection.direction,
          );
        } catch {
          // benign-catch: ignore selection restoration errors on unsupported input types
        }
      }
    }
  };

  // Host Controls: Host-Also-Plays Toggle + Bot buttons
  const HOST_NICK_DEBOUNCE_MS = 250;
  let hostNickDebounceTimer: number | null = null;
  let pendingHostNick: string | null = null;

  const flushHostNickChange = (): void => {
    if (hostNickDebounceTimer !== null) {
      window.clearTimeout(hostNickDebounceTimer);
      hostNickDebounceTimer = null;
    }
    if (pendingHostNick !== null) {
      const nextNick = pendingHostNick;
      pendingHostNick = null;
      callbacks.onHostNicknameChange(nextNick);
    }
  };

  const scheduleHostNickChange = (value: string): void => {
    pendingHostNick = value;
    if (hostNickDebounceTimer !== null) {
      window.clearTimeout(hostNickDebounceTimer);
    }
    hostNickDebounceTimer = window.setTimeout(() => {
      hostNickDebounceTimer = null;
      flushHostNickChange();
    }, HOST_NICK_DEBOUNCE_MS);
  };

  let hostPlaysSwitch: HTMLButtonElement | null = null;
  let hostNickRow: HTMLElement | null = null;
  let hostNickInput: HTMLInputElement | null = null;
  let addOneBotBtn: HTMLButtonElement | null = null;
  let addThreeBotsBtn: HTMLButtonElement | null = null;

  const hostPlayerTools = el("div", { className: "space-y-3 pt-1" });

  if (isHost && !soloMode) {
    hostNickInput = createHostNickInput({
      className:
        "namesis-input w-full min-h-[44px] rounded-xl bg-slate-950/75 focus:border-amber-400 px-3.5 text-base sm:text-sm font-bold text-white placeholder:text-slate-400",
      placeholder: t("lobby.hostNickPlaceholder"),
      initialValue: initialHostNickname,
      onInput: scheduleHostNickChange,
      onBlur: flushHostNickChange,
    });

    hostNickRow = el(
      "div",
      { className: initialRoom.settings.hostPlays ? "space-y-1.5" : "hidden space-y-1.5" },
      el("label", {
        className: "block text-xs font-bold text-slate-300",
        text: t("lobby.hostNickLabel"),
        attrs: { for: "inp-host-nick" },
      }),
      hostNickInput,
    );

    const switchKnob = el("span", {
      className:
        "inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 translate-x-0",
    });

    hostPlaysSwitch = el(
      "button",
      {
        id: "btn-toggle-host-plays",
        className:
          "min-h-[44px] px-3 rounded-2xl border flex items-center justify-between gap-3 w-full transition",
        attrs: {
          type: "button",
          role: "switch",
          "aria-checked": String(initialRoom.settings.hostPlays),
        },
        on: {
          click: () => {
            const next = !currentRoom.settings.hostPlays;
            callbacks.onToggleHostPlays(
              next,
              hostNickInput?.value.trim() || t("lobby.defaultHostNick"),
            );
          },
        },
      },
      el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold text-white" },
        icon(Crown, "w-4 h-4 text-amber-300"),
        el("span", { text: t("lobby.hostAlsoPlays") }),
      ),
      el(
        "span",
        {
          className:
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
          dataset: {
            switchTrack: "true",
            checked: String(initialRoom.settings.hostPlays),
          },
        },
        switchKnob,
      ),
    );

    addOneBotBtn = el(
      "button",
      {
        id: "btn-add-bot",
        className:
          "flex-1 min-h-[44px] rounded-xl bg-violet-500/20 hover:bg-violet-500/30 border border-violet-400/40 text-violet-100 font-bold text-sm px-3 inline-flex items-center justify-center gap-1.5 disabled:opacity-45 transition",
        attrs: { type: "button" },
        on: { click: () => callbacks.onAddBot(1) },
      },
      icon(Plus, "w-4 h-4"),
      icon(Bot, "w-4 h-4"),
      el("span", { text: t("lobby.addBot") }),
    );

    addThreeBotsBtn = el(
      "button",
      {
        id: "btn-add-3-bots",
        className:
          "flex-1 min-h-[44px] rounded-xl bg-slate-800/85 hover:bg-slate-700/85 border border-slate-600/70 text-slate-100 font-bold text-sm px-3 inline-flex items-center justify-center gap-1.5 disabled:opacity-45 transition",
        attrs: { type: "button" },
        on: { click: () => callbacks.onAddBot(3) },
      },
      icon(Plus, "w-4 h-4"),
      icon(Bot, "w-4 h-4 text-violet-300"),
      el("span", { text: t("lobby.addThreeBots") }),
    );

    hostPlayerTools.append(
      hostPlaysSwitch,
      hostNickRow,
      el("div", { className: "flex items-center gap-2" }, addOneBotBtn, addThreeBotsBtn),
    );
  } else if (soloMode) {
    hostNickInput = createHostNickInput({
      className:
        "namesis-input flex-1 min-w-0 min-h-[48px] rounded-2xl bg-slate-950/75 focus:border-amber-400 px-3.5 text-base sm:text-sm font-bold text-white placeholder:text-slate-400 transition-colors",
      placeholder: t("lobby.defaultPlayerNick"),
      initialValue: initialHostNickname,
      extraAttrs: {
        name: "soloNickname",
      },
      onInput: scheduleHostNickChange,
      onBlur: flushHostNickChange,
    });

    addOneBotBtn = el(
      "button",
      {
        id: "btn-add-bot",
        className:
          "min-h-[44px] rounded-full bg-white/[0.04] hover:bg-white/[0.09] disabled:opacity-45 border border-dashed border-slate-500/70 px-3.5 inline-flex items-center justify-center gap-1 text-xs font-bold text-slate-200 transition",
        attrs: { type: "button" },
        on: { click: () => callbacks.onAddBot(1) },
      },
      icon(Plus, "w-3.5 h-3.5"),
      el("span", { text: t("lobby.addBot") }),
    );
  }

  // Settings Panel (for spectators: highlighted interactive Seat-Claim card)
  const settingsCard = el("section", {
    id: isSpectator ? "spectator-seat-claim-card" : undefined,
    className: soloMode
      ? "glass-card rounded-3xl p-4 space-y-2.5"
      : isSpectator
        ? "glass-card-highlight rounded-3xl p-5 sm:p-6 space-y-4 border-amber-400/35"
        : "glass-card rounded-3xl p-5 space-y-4",
  });

  // Track pill button and radio groups for targeted active-state updates
  const modeBtns = new Map<LobbyConstraintMode, HTMLButtonElement>();
  const countryBtns = new Map<GameCountry, HTMLButtonElement>();
  let roundsGroup: RadioPillGroupView<RoundsCount> | null = null;
  let timerGroup: RadioPillGroupView<RoundDurationSec> | null = null;
  let resultsAutoAdvanceGroup: RadioPillGroupView<ResultsAutoAdvanceSec> | null = null;
  let diffGroup: RadioPillGroupView<BotDifficulty> | null = null;
  let modePreviewBox: HTMLElement | null = null;
  let modePreviewTier: HTMLElement | null = null;
  let modePreviewText: HTMLElement | null = null;
  let customRuleDrawer: HTMLElement | null = null;
  let customRuleListContainer: HTMLElement | null = null;
  let customPresetAllBtn: HTMLButtonElement | null = null;
  let customPresetClassicBtn: HTMLButtonElement | null = null;
  let customPresetSpicyBtn: HTMLButtonElement | null = null;
  let renderedCustomDrawerCountry: CountryCode | null = null;
  let rebuildCustomRuleDrawer: ((country: CountryCode) => void) | null = null;
  let customPoolCountBadge: HTMLElement | null = null;
  let customPoolGuardrail: HTMLElement | null = null;
  let customPoolCountryNotice: HTMLElement | null = null;
  let customPoolCountryNoticeText: HTMLElement | null = null;
  let customPoolGuestPreviewBadge: HTMLElement | null = null;
  let customPresetNameInput: HTMLInputElement | null = null;
  let customPresetCountLabel: HTMLElement | null = null;
  let customPresetFeedbackEl: HTMLElement | null = null;
  let customPresetChipsList: HTMLElement | null = null;
  let customPresetShareRow: ShareActionRowHandle | null = null;
  let renderSavedPresetChips:
    | ((country: CountryCode, activePool: readonly ConstraintId[]) => void)
    | null = null;
  const customRuleItems = new Map<
    ConstraintId,
    {
      labelEl: HTMLLabelElement;
      checkbox: HTMLInputElement;
      titleEl: HTMLElement;
      descEl: HTMLElement;
      tier: "classic" | "spicy";
    }
  >();
  let customGuardrailTriggered = false;
  let lastCustomDrawerCountry: CountryCode = resolveGameCountry(initialRoom.settings.country);
  let lastCustomDrawerPool: readonly ConstraintId[] = normalizeCustomConstraintPool(
    initialRoom.settings.customConstraintPool,
    lastCustomDrawerCountry,
  );
  let customCountrySwitchNotice: {
    country: CountryCode;
    selected: number;
    total: number;
  } | null = null;
  let allowSpectatorsSwitch: HTMLButtonElement | null = null;
  let friendlyNicknamesSwitch: HTMLButtonElement | null = null;
  let finalRoundMultiplierSwitch: HTMLButtonElement | null = null;
  const spectatorSwitchBase =
    "min-h-[44px] px-3.5 rounded-2xl border flex items-center justify-between gap-3 w-full transition";
  const spectatorKnobBase =
    "inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200";
  let playerSettingsSummary: HTMLElement | null = null;
  let guestReadyBtn: HTMLButtonElement | null = null;
  let spectatorClaimHeading: HTMLElement | null = null;
  let spectatorSeatCapacity: HTMLElement | null = null;
  let spectatorAvatarBtn: HTMLButtonElement | null = null;
  let spectatorClaimNickInput: HTMLInputElement | null = null;
  let spectatorClaimFriendlyNotice: HTMLElement | null = null;
  let spectatorClaimNickError: HTMLElement | null = null;
  let spectatorClaimBtn: HTMLButtonElement | null = null;
  let spectatorClaimBtnIconSlot: HTMLElement | null = null;
  let spectatorClaimBtnLabel: HTMLElement | null = null;
  let isClaimingSeat = false;
  let lastFocusedClaimControl: HTMLElement | null = null;
  let currentPeerStatusForClaim: PeerStatus = initialPeerStatus;
  let spectatorClaimAvatar: PlayerAvatar =
    options?.spectatorAvatar &&
    isValidAvatarEmoji(options.spectatorAvatar.emoji) &&
    isValidAvatarColor(options.spectatorAvatar.color)
      ? { ...options.spectatorAvatar }
      : localPlayerId
        ? getFallbackAvatar(localPlayerId)
        : { ...DEFAULT_PLAYER_AVATAR };

  const syncSpectatorClaimCard = (room: RoomState, peerStatus: PeerStatus): void => {
    currentPeerStatusForClaim = peerStatus;
    if (!isSpectator || !spectatorClaimHeading || !spectatorSeatCapacity || !spectatorClaimBtn) {
      return;
    }
    const playerCount = Object.keys(room.players).length;
    const openSeats = Math.max(0, MAX_PLAYERS_PER_ROOM - playerCount);
    const isLocked = Boolean(room.isLocked);
    const isFull = openSeats <= 0;
    const isReady = peerStatus === "ready";

    if (isClaimingSeat && (isLocked || isFull || !isReady)) {
      isClaimingSeat = false;
      lastFocusedClaimControl = null;
    }

    if (isLocked) {
      spectatorClaimHeading.textContent = t("lobby.spectator.lockedHeading");
      spectatorSeatCapacity.textContent = t("lobby.spectator.lockedDesc");
    } else if (isFull) {
      spectatorClaimHeading.textContent = t("lobby.spectator.fullHeading");
      spectatorSeatCapacity.textContent = t("lobby.spectator.fullDesc", {
        count: playerCount,
        max: MAX_PLAYERS_PER_ROOM,
      });
    } else {
      spectatorClaimHeading.textContent = t("lobby.spectator.openHeading");
      const openText = formatCount(
        openSeats,
        t("lobby.spectator.openSeatOne"),
        t("lobby.spectator.openSeatOther"),
      );
      spectatorSeatCapacity.textContent = t("lobby.spectator.openDesc", {
        count: playerCount,
        max: MAX_PLAYERS_PER_ROOM,
        openText,
      });
    }

    const canClaim = !isLocked && !isFull && isReady && !isClaimingSeat;
    if (isClaimingSeat) {
      spectatorClaimHeading.setAttribute("aria-busy", "true");
      if (typeof document !== "undefined") {
        const active = document.activeElement;
        const claimControls: Array<HTMLButtonElement | HTMLInputElement | null> = [
          spectatorClaimBtn,
          spectatorClaimNickInput,
          spectatorAvatarBtn,
        ];
        const focusedControl = claimControls.find(
          (ctrl): ctrl is HTMLButtonElement | HTMLInputElement => Boolean(ctrl && active === ctrl),
        );
        if (focusedControl) {
          lastFocusedClaimControl = focusedControl;
        }
      }
    } else {
      spectatorClaimHeading.removeAttribute("aria-busy");
    }
    const friendlyMode = room.settings.friendlyNicknames === true;
    if (spectatorClaimNickInput) {
      spectatorClaimNickInput.hidden = friendlyMode;
    }
    if (spectatorClaimFriendlyNotice) {
      spectatorClaimFriendlyNotice.hidden = !friendlyMode;
    }
    if (friendlyMode && spectatorClaimNickError && !spectatorClaimNickError.hidden) {
      spectatorClaimNickError.textContent = "";
      spectatorClaimNickError.hidden = true;
      if (spectatorClaimNickInput) {
        setFieldError(spectatorClaimNickInput, "spectator-claim-nick-error", false);
      }
    }
    setDisabledPreservingFocus(spectatorClaimBtn, !canClaim, spectatorClaimHeading);
    setDisabledPreservingFocus(
      spectatorClaimNickInput,
      isClaimingSeat || friendlyMode,
      spectatorClaimHeading,
    );
    setDisabledPreservingFocus(spectatorAvatarBtn, isClaimingSeat, spectatorClaimHeading);
    if (spectatorClaimBtnIconSlot) {
      spectatorClaimBtnIconSlot.replaceChildren(icon(isLocked ? Lock : UserPlus, "w-5 h-5"));
    }
    if (spectatorClaimBtnLabel) {
      spectatorClaimBtnLabel.textContent = isClaimingSeat
        ? t("lobby.spectator.claiming")
        : isLocked
          ? t("lobby.spectator.roomLocked")
          : isFull
            ? t("lobby.spectator.roomFull")
            : !isReady
              ? t("lobby.peer.initGuest")
              : t("lobby.spectator.claimSeat");
    }
  };

  const pillClass = (active: boolean): string =>
    soloMode
      ? active
        ? "min-h-[44px] px-2 rounded-xl font-bold text-xs sm:text-sm bg-amber-400 text-slate-950 shadow-sm transition"
        : "min-h-[44px] px-2 rounded-xl font-semibold text-xs sm:text-sm text-slate-300 hover:text-white hover:bg-white/5 transition"
      : active
        ? "min-h-[44px] px-2.5 rounded-xl font-bold text-sm bg-amber-400 text-slate-950 border border-amber-300 shadow transition"
        : "min-h-[44px] px-2.5 rounded-xl font-bold text-sm bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 transition";

  const customRuleItemClass = (tier: "classic" | "spicy", checked: boolean): string => {
    if (!checked) {
      return "min-h-[44px] flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-slate-900/60 border border-slate-700/65 hover:border-slate-600 cursor-pointer select-none transition";
    }
    return tier === "classic"
      ? "min-h-[44px] flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-indigo-950/55 border border-indigo-500/45 cursor-pointer select-none transition"
      : "min-h-[44px] flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-rose-950/45 border border-rose-500/45 cursor-pointer select-none transition";
  };

  const getRoomCountry = (room: RoomState = currentRoom): CountryCode =>
    room.settings.country ?? DEFAULT_COUNTRY_CODE;

  const applyCustomPoolUpdate = (nextPool: readonly ConstraintId[]): void => {
    const normalized = normalizeCustomConstraintPool(nextPool, getRoomCountry());
    customGuardrailTriggered = false;
    customCountrySwitchNotice = null;
    callbacks.onUpdateSettings({
      constraintMode: "custom",
      customConstraintPool: normalized,
      customConstraintId: normalized[0] ?? "none",
    });
  };

  const syncCustomDrawer = (mode: LobbyConstraintMode, pool?: readonly ConstraintId[]): void => {
    const country = getRoomCountry();
    const totalActiveConstraints = getAllActiveConstraintIds(country).length;
    const normalized = normalizeCustomConstraintPool(pool, country);

    if (country !== lastCustomDrawerCountry) {
      if (mode === "custom") {
        const prevTotal = getAllActiveConstraintIds(lastCustomDrawerCountry).length;
        const hadPartialSubset =
          lastCustomDrawerPool.length > 0 && lastCustomDrawerPool.length < prevTotal;
        const lostCountryRules =
          hadPartialSubset &&
          normalized.length > 0 &&
          normalized.length < lastCustomDrawerPool.length;
        if (lostCountryRules) {
          customCountrySwitchNotice = {
            country,
            selected: normalized.length,
            total: totalActiveConstraints,
          };
          const countryShort = country === "US" ? t("country.us.short") : t("country.il.short");
          announcePolite(
            t("lobby.custom.countrySwitchNotice", {
              country: countryShort,
              selected: normalized.length,
              total: totalActiveConstraints,
            }),
          );
        } else {
          customCountrySwitchNotice = null;
        }
      } else {
        customCountrySwitchNotice = null;
      }
      lastCustomDrawerCountry = country;
    }
    lastCustomDrawerPool = normalized;

    if (renderedCustomDrawerCountry !== country && rebuildCustomRuleDrawer) {
      rebuildCustomRuleDrawer(country);
    }

    const isCustom = mode === "custom";
    const customModeBtn = modeBtns.get("custom");
    if (customModeBtn) {
      customModeBtn.setAttribute("aria-expanded", String(isCustom));
    }
    if (customRuleDrawer) {
      customRuleDrawer.hidden = !isCustom;
    }
    if (!isCustom) {
      customGuardrailTriggered = false;
      customCountrySwitchNotice = null;
      if (customPoolCountryNotice) {
        customPoolCountryNotice.hidden = true;
        customPoolCountryNotice.classList.add("hidden");
      }
      return;
    }

    const selectedSet = new Set<ConstraintId>(normalized);

    if (customPoolCountBadge) {
      customPoolCountBadge.textContent = t("lobby.custom.selectedCount", {
        selected: normalized.length,
        total: totalActiveConstraints,
      });
    }
    if (customPoolGuestPreviewBadge) {
      customPoolGuestPreviewBadge.textContent = `"${formatCustomModeBadgeText(normalized.length)}"`;
    }
    if (customPoolGuardrail) {
      const showGuardrail = customGuardrailTriggered || normalized.length === 0;
      customPoolGuardrail.hidden = !showGuardrail;
    }
    if (customPoolCountryNotice && customPoolCountryNoticeText) {
      if (customCountrySwitchNotice) {
        const countryShort =
          customCountrySwitchNotice.country === "US"
            ? t("country.us.short")
            : t("country.il.short");
        customPoolCountryNoticeText.textContent = t("lobby.custom.countrySwitchNotice", {
          country: countryShort,
          selected: customCountrySwitchNotice.selected,
          total: customCountrySwitchNotice.total,
        });
        customPoolCountryNotice.hidden = false;
        customPoolCountryNotice.classList.remove("hidden");
      } else {
        customPoolCountryNotice.hidden = true;
        customPoolCountryNotice.classList.add("hidden");
      }
    }

    renderSavedPresetChips?.(country, normalized);

    for (const [id, item] of customRuleItems) {
      const checked = selectedSet.has(id);
      item.checkbox.checked = checked;
      item.labelEl.className = customRuleItemClass(item.tier, checked);
      item.titleEl.className = checked
        ? item.tier === "classic"
          ? "block text-xs font-bold text-indigo-100 leading-snug"
          : "block text-xs font-bold text-rose-100 leading-snug"
        : "block text-xs font-bold text-slate-300 leading-snug";
      item.descEl.className = checked
        ? item.tier === "classic"
          ? "block text-[11px] text-indigo-200/75 leading-snug mt-0.5"
          : "block text-[11px] text-rose-200/75 leading-snug mt-0.5"
        : "block text-[11px] text-slate-400 leading-snug mt-0.5";
    }
  };

  const updateModePreview = (mode: LobbyConstraintMode): void => {
    const country = getRoomCountry();
    const preset = getLobbyModePresets(country)[mode];
    if (modePreviewBox) {
      modePreviewBox.hidden = mode === "custom";
      modePreviewBox.setAttribute("dir", getLocaleDir());
      modePreviewBox.setAttribute("lang", getLocale());
    }
    if (modePreviewTier) {
      modePreviewTier.replaceChildren(
        preset.tierLabel,
        ...(preset.glyph ? [" ", decorativeIcon(preset.glyph)] : []),
      );
      modePreviewTier.className = `inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-[11px] font-bold shrink-0 ${preset.tierClass}`;
      modePreviewTier.dataset["modeTier"] = mode;
    }
    if (modePreviewText) {
      modePreviewText.textContent = preset.preview;
    }
  };

  if (isHost) {
    const initialCountry = getRoomCountry(initialRoom);
    const initialPresets = getLobbyModePresets(initialCountry);

    const groupClass = soloMode
      ? "grid grid-cols-2 sm:grid-cols-4 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10"
      : "grid grid-cols-2 sm:grid-cols-4 gap-2";

    const initialMode = resolveLobbyMode(initialRoom.settings.constraintMode);
    const modeGroup = el("div", {
      id: "mode-selector-group",
      className: groupClass,
      attrs: { role: "group", "aria-label": t("lobby.gameModeLabel") },
    });
    for (const mode of LOBBY_MODE_ORDER) {
      const active = initialMode === mode;
      const modePreset = initialPresets[mode];
      const btn = el(
        "button",
        {
          id: `btn-mode-${mode}`,
          className: pillClass(active),
          attrs: {
            type: "button",
            "aria-pressed": String(active),
            ...(mode === "custom"
              ? {
                  "aria-controls": "custom-rule-pool-drawer",
                  "aria-expanded": String(active),
                }
              : {}),
          },
          dataset: { constraintMode: mode },
          on: {
            click: () => {
              if (mode === "custom") {
                const roomCountry = getRoomCountry();
                const existingPool = normalizeCustomConstraintPool(
                  currentRoom.settings.customConstraintPool,
                  roomCountry,
                );
                const nextPool =
                  existingPool.length > 0
                    ? existingPool
                    : [...getAllActiveConstraintIds(roomCountry)];
                applyCustomPoolUpdate(nextPool);
                return;
              }
              customGuardrailTriggered = false;
              callbacks.onUpdateSettings({ constraintMode: mode });
            },
          },
        },
        modePreset.label,
        ...(modePreset.glyph ? [" ", decorativeIcon(modePreset.glyph)] : []),
      );
      modeBtns.set(mode, btn);
      modeGroup.appendChild(btn);
    }

    modePreviewTier = el("span", {
      id: "mode-preview-tier",
    });
    modePreviewText = el("p", {
      id: "mode-preview-text",
      className: "text-xs leading-relaxed text-slate-300 break-words",
    });

    modePreviewBox = el(
      "div",
      {
        id: "mode-preview-box",
        className:
          "rounded-2xl border border-slate-700/75 bg-slate-900/65 px-3.5 py-2.5 space-y-1.5 text-start",
        attrs: { dir: getLocaleDir(), lang: getLocale() },
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2 flex-wrap" },
        modePreviewTier,
      ),
      modePreviewText,
    );
    updateModePreview(initialMode);

    // Custom Rule-Pool Checklist Drawer (shown directly below mode selector when custom is active)
    customPoolCountBadge = el("span", {
      id: "custom-pool-count-badge",
      className:
        "px-2.5 py-0.5 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-300 text-xs font-semibold",
    });

    customPresetAllBtn = el("button", {
      id: "btn-custom-preset-all",
      className:
        "min-h-[44px] px-2.5 py-1 rounded-lg bg-slate-800/80 border border-slate-700/70 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition",
      text: "",
      attrs: { type: "button" },
      on: {
        click: () => {
          const ids = getAllActiveConstraintIds(getRoomCountry());
          applyCustomPoolUpdate(ids);
          announcePolite(t("lobby.custom.srAll", { count: ids.length }));
        },
      },
    });

    customPresetClassicBtn = el("button", {
      id: "btn-custom-preset-classic",
      className:
        "min-h-[44px] px-2.5 py-1 rounded-lg bg-indigo-950/70 border border-indigo-500/35 hover:bg-indigo-900/70 text-indigo-200 text-xs font-semibold transition",
      text: "",
      attrs: { type: "button" },
      on: {
        click: () => {
          const ids = getClassicActiveConstraintIds(getRoomCountry());
          applyCustomPoolUpdate(ids);
          announcePolite(t("lobby.custom.srClassic", { count: ids.length }));
        },
      },
    });

    customPresetSpicyBtn = el("button", {
      id: "btn-custom-preset-spicy",
      className:
        "min-h-[44px] px-2.5 py-1 rounded-lg bg-rose-950/60 border border-rose-500/35 hover:bg-rose-900/60 text-rose-200 text-xs font-semibold transition",
      text: "",
      attrs: { type: "button" },
      on: {
        click: () => {
          const ids = getSpicyActiveConstraintIds(getRoomCountry());
          applyCustomPoolUpdate(ids);
          announcePolite(t("lobby.custom.srSpicy", { count: ids.length }));
        },
      },
    });

    customPoolGuardrail = el("p", {
      id: "custom-pool-guardrail",
      className:
        "rounded-xl border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200",
      text: t("lobby.custom.guardrail"),
      attrs: { hidden: true },
    });

    customPoolCountryNoticeText = el("span", {
      id: "custom-pool-country-notice-text",
      className: "text-xs font-medium text-amber-200 leading-snug min-w-0 flex-1",
    });

    const customCountryNoticeSelectAllBtn = el("button", {
      id: "btn-custom-country-notice-select-all",
      className:
        "min-h-[36px] px-2.5 py-1 rounded-lg bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 text-xs font-bold transition shrink-0",
      text: t("lobby.custom.countrySwitchSelectAll"),
      attrs: { type: "button" },
      on: {
        click: () => {
          const ids = getAllActiveConstraintIds(getRoomCountry());
          applyCustomPoolUpdate(ids);
          announcePolite(t("lobby.custom.srAll", { count: ids.length }));
        },
      },
    });

    const customCountryNoticeDismissBtn = el(
      "button",
      {
        id: "btn-custom-country-notice-dismiss",
        className:
          "min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-amber-300/80 hover:text-amber-100 hover:bg-amber-400/15 transition shrink-0",
        attrs: {
          type: "button",
          "aria-label": t("lobby.custom.countrySwitchDismiss"),
        },
        on: {
          click: () => {
            customCountrySwitchNotice = null;
            if (customPoolCountryNotice) {
              customPoolCountryNotice.hidden = true;
              customPoolCountryNotice.classList.add("hidden");
            }
          },
        },
      },
      icon(X, "w-4 h-4"),
    );

    customPoolCountryNotice = el(
      "div",
      {
        id: "custom-pool-country-notice",
        className:
          "hidden flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-start",
        attrs: {
          dir: getLocaleDir(),
          hidden: true,
        },
      },
      customPoolCountryNoticeText,
      el(
        "div",
        { className: "flex items-center gap-1.5 shrink-0" },
        customCountryNoticeSelectAllBtn,
        customCountryNoticeDismissBtn,
      ),
    );

    const buildRuleSection = (
      title: string,
      tier: "classic" | "spicy",
      rules: readonly ConstraintDefinition[],
    ): HTMLElement => {
      const dotClass = tier === "classic" ? "bg-indigo-400" : "bg-rose-400";
      const headingClass = tier === "classic" ? "text-indigo-300" : "text-rose-300";
      const checkboxAccent = tier === "classic" ? "accent-indigo-400" : "accent-rose-400";

      const grid = el("div", {
        className: "grid grid-cols-1 sm:grid-cols-2 gap-2",
        dataset: { customRuleGroup: tier },
      });

      for (const rule of rules) {
        const titleEl = el("span", {
          className: "block text-xs font-bold text-slate-300 leading-snug",
          text: rule.label,
        });
        const descEl = el("span", {
          className: "block text-[11px] text-slate-400 leading-snug mt-0.5",
          text: rule.description,
        });
        const checkbox = el("input", {
          id: `custom-rule-${rule.id}`,
          className: `w-4 h-4 shrink-0 rounded border-slate-600 bg-slate-900 ${checkboxAccent} focus:ring-amber-400 focus:ring-offset-0`,
          attrs: { type: "checkbox" },
          dataset: { customRuleId: rule.id, customRuleTier: tier },
          on: {
            change: () => {
              const roomCountry = getRoomCountry();
              const currentPool = normalizeCustomConstraintPool(
                currentRoom.settings.customConstraintPool,
                roomCountry,
              );
              const nextSet = new Set<ConstraintId>(currentPool);
              if (checkbox.checked) {
                nextSet.add(rule.id);
              } else {
                if (nextSet.size <= 1 && nextSet.has(rule.id)) {
                  checkbox.checked = true;
                  customGuardrailTriggered = true;
                  if (customPoolGuardrail) {
                    customPoolGuardrail.hidden = false;
                  }
                  announcePolite(t("lobby.custom.guardrail"));
                  return;
                }
                nextSet.delete(rule.id);
              }
              const orderedPool = getAllActiveConstraintIds(roomCountry).filter((id) =>
                nextSet.has(id),
              );
              applyCustomPoolUpdate(orderedPool);
            },
          },
        });

        const labelEl = applyUiLocaleAttributes(
          el(
            "label",
            {
              className: customRuleItemClass(tier, false),
              attrs: { for: `custom-rule-${rule.id}` },
            },
            el("span", { className: "min-w-0 flex-1" }, titleEl, descEl),
            checkbox,
          ),
          uiLocale,
        );

        customRuleItems.set(rule.id, {
          labelEl,
          checkbox,
          titleEl,
          descEl,
          tier,
        });
        grid.appendChild(labelEl);
      }

      return el(
        "fieldset",
        { className: "border-0 p-0 m-0 min-w-0" },
        el(
          "legend",
          { className: "w-full p-0 mb-2 text-start", attrs: { dir: getLocaleDir() } },
          el(
            "span",
            { className: "inline-flex items-center gap-1.5" },
            el("span", {
              className: `w-2 h-2 rounded-full ${dotClass}`,
              attrs: { "aria-hidden": "true" },
            }),
            el(
              "span",
              { className: `text-xs font-bold ${headingClass}` },
              title,
              ...(tier === "spicy" ? [" ", decorativeIcon("🌶️")] : []),
            ),
          ),
        ),
        grid,
      );
    };

    let customPoolGuestPreview: HTMLElement | null = null;
    if (!soloMode) {
      customPoolGuestPreviewBadge = el("span", {
        id: "custom-pool-guest-preview-badge",
        className: "text-amber-300 font-semibold",
      });
      customPoolGuestPreview = el(
        "div",
        {
          id: "custom-pool-guest-preview",
          className:
            "pt-2.5 border-t border-slate-700/60 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400",
        },
        el("span", {}, t("lobby.custom.guestPreviewPrefix"), customPoolGuestPreviewBadge),
        el("span", {
          className: "text-slate-400",
          text: t("lobby.custom.shareFooterHint"),
        }),
      );
    }

    const showPresetFeedback = (message: string, isError = false): void => {
      if (!customPresetFeedbackEl) return;
      delete customPresetFeedbackEl.dataset.presetConflict;
      customPresetFeedbackEl.textContent = message;
      customPresetFeedbackEl.className = isError
        ? "text-xs font-semibold text-rose-300"
        : "text-xs font-semibold text-amber-200";
      customPresetFeedbackEl.hidden = !message;
      const normalized = message.trim();
      if (normalized) {
        if (isError) {
          announceAssertive(normalized);
        } else {
          announcePolite(normalized);
        }
      }
    };

    const showPresetCollisionPrompt = (
      conflictingName: string,
      onReplace: () => void,
      onSaveCopy: () => void,
    ): void => {
      if (!customPresetFeedbackEl) return;
      const promptText = t("lobby.custom.nameCollisionPrompt", { name: conflictingName });
      const replaceBtn = el("button", {
        id: "btn-custom-preset-replace",
        className:
          "min-h-[36px] px-3 py-1.5 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-extrabold transition active:scale-95",
        text: t("lobby.custom.replaceExistingBtn"),
        attrs: { type: "button" },
        on: { click: onReplace },
      });
      const copyBtn = el("button", {
        id: "btn-custom-preset-save-copy",
        className:
          "min-h-[36px] px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-100 text-xs font-bold transition active:scale-95",
        text: t("lobby.custom.saveCopyBtn"),
        attrs: { type: "button" },
        on: { click: onSaveCopy },
      });
      customPresetFeedbackEl.dataset.presetConflict = "true";
      customPresetFeedbackEl.className =
        "rounded-xl bg-amber-500/10 border border-amber-400/40 p-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-100";
      customPresetFeedbackEl.replaceChildren(
        el("span", { className: "font-semibold leading-snug break-words", text: promptText }),
        el("div", { className: "flex flex-wrap items-center gap-2 shrink-0" }, replaceBtn, copyBtn),
      );
      customPresetFeedbackEl.hidden = false;
      announcePolite(promptText);
    };

    const buildRulePresetSharePayload = (
      ruleIds: readonly ConstraintId[],
      presetName?: string,
    ): ShareIntentPayload | null => {
      const country = getRoomCountry();
      const shareBase = initialBaseUrl || detectSafeBaseUrl() || "";
      const trimmedName = presetName?.trim() || undefined;
      const url = buildRulePresetUrl(shareBase, {
        country,
        ruleIds: [...ruleIds],
        name: trimmedName,
        locale: getLocale(),
      });
      if (!url) return null;

      const count = ruleIds.length;
      const title = trimmedName
        ? t("lobby.custom.shareTitleNamed", { name: trimmedName })
        : t("lobby.custom.shareTitleUnnamed");
      const text = trimmedName
        ? count === 1
          ? t("lobby.custom.shareTextNamedOne", { name: trimmedName })
          : t("lobby.custom.shareTextNamed", { name: trimmedName, count })
        : count === 1
          ? t("lobby.custom.shareTextUnnamedOne")
          : t("lobby.custom.shareTextUnnamed", { count });

      return {
        title,
        text,
        url,
        fallbackText: `${text}\n${url}`,
      };
    };

    const handlePresetCopiedFeedback = (feedbackOptions?: { skipToast?: boolean }): void => {
      if (disposed) return;
      showPresetFeedback("");
      announcePolite(t("lobby.custom.linkCopiedToast"));
      if (!feedbackOptions?.skipToast) {
        callbacks.onNotify(t("lobby.custom.linkCopiedToast"));
      }
    };

    const handlePresetShareError = (): void => {
      if (disposed) return;
      showPresetFeedback(t("lobby.custom.linkCopyError"), true);
      callbacks.onNotify(t("lobby.custom.linkCopyError"));
    };

    const shareRulePreset = async (
      ruleIds: readonly ConstraintId[],
      presetName?: string,
    ): Promise<void> => {
      const payload = buildRulePresetSharePayload(ruleIds, presetName);
      if (!payload) {
        handlePresetShareError();
        return;
      }
      const shareData: ShareData = {
        ...(payload.title ? { title: payload.title } : {}),
        text: payload.text,
        ...(payload.url ? { url: payload.url } : {}),
      };
      const outcome = await shareOrCopy(shareData, payload.fallbackText ?? payload.text);
      if (disposed) return;
      if (outcome === "shared" || outcome === "aborted") {
        return;
      }
      if (outcome === "copied") {
        handlePresetCopiedFeedback();
      } else {
        handlePresetShareError();
      }
    };

    const isSameRuleSet = (a: readonly ConstraintId[], b: readonly ConstraintId[]): boolean => {
      if (a.length !== b.length) return false;
      const setB = new Set<ConstraintId>(b);
      return a.every((id) => setB.has(id));
    };

    customPresetCountLabel = el("span", {
      id: "custom-presets-count-label",
      className: "text-[11px] font-semibold text-slate-400 tabular-nums",
    });

    customPresetNameInput = el("input", {
      id: "inp-custom-preset-name",
      className:
        "flex-1 min-w-[160px] min-h-[44px] rounded-xl bg-slate-950/85 border border-slate-700/80 px-3.5 py-2 text-sm text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-amber-400/70 transition",
      attrs: {
        type: "text",
        maxlength: String(MAX_RULE_PRESET_NAME_LENGTH),
        placeholder: t("lobby.custom.presetNamePlaceholder"),
        "aria-label": t("lobby.custom.presetNameAria"),
        value: options?.initialPresetName ?? "",
      },
      on: {
        input: () => {
          showPresetFeedback("");
        },
        keydown: (ev: KeyboardEvent) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            saveCustomPresetBtn.click();
          }
        },
      },
    });

    const commitSaveCustomPreset = (collisionPolicy: RulePresetCollisionPolicy): void => {
      const country = getRoomCountry();
      const currentPool = normalizeCustomConstraintPool(
        currentRoom.settings.customConstraintPool,
        country,
      );
      const rawName = customPresetNameInput?.value ?? "";
      const result = saveRulePreset({
        name: rawName,
        country,
        ruleIds: currentPool,
        onCollision: collisionPolicy,
      });
      if (!result.saved) {
        if (result.reason === "name_collision" && result.conflictingPreset) {
          showPresetCollisionPrompt(
            result.conflictingPreset.name,
            () => commitSaveCustomPreset("overwrite"),
            () => commitSaveCustomPreset("auto_suffix"),
          );
          return;
        }
        const msg =
          result.reason === "limit_reached"
            ? t("lobby.custom.limitReachedError", { max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY })
            : result.reason === "storage_failed"
              ? t("lobby.custom.storageError")
              : result.reason === "empty_rules"
                ? t("lobby.custom.guardrail")
                : t("lobby.custom.invalidNameError");
        showPresetFeedback(msg, true);
        return;
      }
      if (customPresetNameInput) {
        customPresetNameInput.value = result.saved.name;
      }
      showPresetFeedback("");
      renderSavedPresetChips?.(country, currentPool);
      const savedRuleCount = result.saved.ruleIds.length;
      const toastMsg =
        savedRuleCount === 1
          ? t("lobby.custom.savedToastOne", { name: result.saved.name })
          : t("lobby.custom.savedToast", {
              name: result.saved.name,
              count: savedRuleCount,
            });
      announcePolite(toastMsg);
      callbacks.onNotify(toastMsg);
    };

    const saveCustomPresetBtn = el("button", {
      id: "btn-save-custom-preset",
      className:
        "min-h-[44px] px-4 py-2 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-extrabold transition active:scale-95 shrink-0",
      text: t("lobby.custom.savePreset"),
      attrs: { type: "button" },
      on: {
        click: () => {
          commitSaveCustomPreset("error");
        },
      },
    });

    customPresetShareRow = createShareActionRow({
      getPayload: () => {
        const country = getRoomCountry();
        const currentPool = normalizeCustomConstraintPool(
          currentRoom.settings.customConstraintPool,
          country,
        );
        return buildRulePresetSharePayload(currentPool, customPresetNameInput?.value);
      },
      onCopied: () => handlePresetCopiedFeedback({ skipToast: true }),
      onPopupBlockedCopied: (message) => {
        if (disposed) return;
        showPresetFeedback("");
        announcePolite(message);
        callbacks.onNotify(message);
      },
      onFailed: handlePresetShareError,
      onUnavailable: handlePresetShareError,
      compact: true,
      includePrimaryAction: true,
      ariaLabel: t("lobby.custom.shareRowAria"),
      ids: {
        container: "custom-preset-share-row",
        whatsapp: "btn-share-preset-whatsapp",
        telegram: "btn-share-preset-telegram",
        x: "btn-share-preset-x",
        primary: "btn-copy-custom-preset-link",
      },
    });

    customPresetFeedbackEl = el("div", {
      id: "custom-preset-feedback",
      className: "text-xs font-semibold text-rose-300",
      attrs: { hidden: true },
    });

    customPresetChipsList = el("div", {
      id: "custom-preset-chips-list",
      className: "flex flex-wrap items-center gap-2",
    });

    renderSavedPresetChips = (country: CountryCode, activePool: readonly ConstraintId[]): void => {
      const presets: SavedRulePreset[] = loadRulePresets(country);
      if (customPresetCountLabel) {
        customPresetCountLabel.textContent =
          presets.length > 0
            ? t("lobby.custom.presetsCount", {
                count: presets.length,
                max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
              })
            : "";
      }
      if (!customPresetChipsList) return;
      if (presets.length === 0) {
        replaceChildrenPreservingFocus(
          customPresetChipsList,
          el("p", {
            id: "custom-presets-empty-hint",
            className: "text-xs text-slate-400",
            text: t("lobby.custom.emptyState"),
          }),
          {
            itemSelector: "button[data-preset-delete-id]",
            fallbacks: [customPresetNameInput, saveCustomPresetBtn, customPresetAllBtn],
          },
        );
        return;
      }

      const chips = presets.map((preset) => {
        const isActive = isSameRuleSet(preset.ruleIds, activePool);
        const applyBtn = el(
          "button",
          {
            className: isActive
              ? "min-h-[44px] ps-3.5 pe-2 text-xs font-bold text-amber-200 hover:text-white transition inline-flex items-center gap-1"
              : "min-h-[44px] ps-3.5 pe-2 text-xs font-bold text-slate-200 hover:text-white transition inline-flex items-center gap-1",
            attrs: { type: "button", "aria-pressed": String(isActive) },
            dataset: { presetApplyId: preset.id },
            on: {
              click: () => {
                if (customPresetNameInput) {
                  customPresetNameInput.value = preset.name;
                }
                showPresetFeedback("");
                applyCustomPoolUpdate(preset.ruleIds);
                const appliedRuleCount = preset.ruleIds.length;
                announcePolite(
                  appliedRuleCount === 1
                    ? t("lobby.custom.srAppliedOne", { name: preset.name })
                    : t("lobby.custom.srApplied", {
                        name: preset.name,
                        count: appliedRuleCount,
                      }),
                );
              },
            },
          },
          el("bdi", { text: preset.name }),
          el("span", {
            className: isActive ? "text-amber-300/90 tabular-nums" : "text-slate-400 tabular-nums",
            text: `(${preset.ruleIds.length})`,
          }),
        );

        const shareBtn = el(
          "button",
          {
            className:
              "min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-slate-300 hover:text-white transition",
            attrs: {
              type: "button",
              "aria-label": t("lobby.custom.chipShareAria", { name: preset.name }),
            },
            dataset: { presetShareId: preset.id },
            on: {
              click: () => {
                void shareRulePreset(preset.ruleIds, preset.name);
              },
            },
          },
          icon(Share2, "w-3.5 h-3.5"),
        );

        const deleteBtn = el(
          "button",
          {
            className:
              "min-h-[44px] min-w-[44px] pe-1 inline-flex items-center justify-center text-slate-400 hover:text-rose-300 transition",
            attrs: {
              type: "button",
              "aria-label": t("lobby.custom.chipDeleteAria", { name: preset.name }),
            },
            dataset: { presetDeleteId: preset.id },
            on: {
              click: () => {
                const deleteResult = deleteRulePreset(preset.id, country);
                if (!deleteResult.ok || !deleteResult.deleted) {
                  if (deleteResult.reason === "storage_failed") {
                    const errMsg = t("lobby.custom.storageError");
                    showPresetFeedback(errMsg, true);
                    callbacks.onNotify(errMsg);
                  }
                  return;
                }
                const deletedPreset = deleteResult.deleted;
                showPresetFeedback("");
                const latestPool = normalizeCustomConstraintPool(
                  currentRoom.settings.customConstraintPool,
                  country,
                );
                renderSavedPresetChips?.(country, latestPool);
                announcePolite(t("lobby.custom.srDeleted", { name: deletedPreset.name }));
                callbacks.onNotify(t("lobby.custom.deletedToast", { name: deletedPreset.name }), {
                  durationMs: 6000,
                  tag: `preset-undo:${deletedPreset.id}`,
                  action: {
                    label: t("lobby.custom.undoDeleteBtn"),
                    ariaLabel: t("lobby.custom.undoDeleteAria", { name: deletedPreset.name }),
                    onClick: () => {
                      const restored = saveRulePreset({
                        id: deletedPreset.id,
                        name: deletedPreset.name,
                        country,
                        ruleIds: deletedPreset.ruleIds,
                        onCollision: "auto_suffix",
                      });
                      if (!restored.saved) {
                        const errMsg =
                          restored.reason === "limit_reached"
                            ? t("lobby.custom.limitReachedError", {
                                max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
                              })
                            : t("lobby.custom.storageError");
                        if (!disposed) {
                          showPresetFeedback(errMsg, true);
                        }
                        callbacks.onNotify(errMsg);
                        return;
                      }
                      if (!disposed) {
                        const poolAfterUndo = normalizeCustomConstraintPool(
                          currentRoom.settings.customConstraintPool,
                          country,
                        );
                        renderSavedPresetChips?.(country, poolAfterUndo);
                      }
                      const restoredMsg = t("lobby.custom.restoredToast", {
                        name: restored.saved.name,
                      });
                      announcePolite(restoredMsg);
                      callbacks.onNotify(restoredMsg);
                    },
                  },
                });
              },
            },
          },
          icon(X, "w-3.5 h-3.5"),
        );

        return el(
          "div",
          {
            className: isActive
              ? "inline-flex items-center rounded-full bg-amber-500/20 border border-amber-400/50 transition"
              : "inline-flex items-center rounded-full bg-slate-800/85 border border-slate-700/80 hover:border-slate-500 transition",
            dataset: { presetChipId: preset.id, presetActive: String(isActive) },
          },
          applyBtn,
          shareBtn,
          deleteBtn,
        );
      });

      replaceChildrenPreservingFocus(customPresetChipsList, chips, {
        itemSelector: "button[data-preset-delete-id]",
        fallbacks: [customPresetNameInput, saveCustomPresetBtn, customPresetAllBtn],
      });
    };

    const customPresetsPanel = el(
      "div",
      {
        id: "custom-presets-panel",
        className:
          "rounded-2xl bg-slate-900/75 border border-slate-700/70 p-3 sm:p-3.5 space-y-2.5",
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2" },
        el("span", {
          id: "custom-presets-heading",
          className: "text-xs font-bold text-slate-300",
          text: t("lobby.custom.presetsHeading"),
        }),
        customPresetCountLabel,
      ),
      el(
        "div",
        { className: "flex flex-wrap items-center gap-2" },
        customPresetNameInput,
        saveCustomPresetBtn,
      ),
      customPresetShareRow.element,
      customPresetFeedbackEl,
      customPresetChipsList,
    );

    customRuleListContainer = el("div", {
      id: "custom-rule-list-container",
      className: "space-y-4",
      attrs: { dir: getLocaleDir(uiLocale) },
      dataset: { customRuleList: "true" },
    });

    rebuildCustomRuleDrawer = (country: CountryCode): void => {
      customRuleItems.clear();
      const countryConstraints = getConstraintsForCountry(country, uiLocale);
      const countryAllActiveIds = getAllActiveConstraintIds(country);
      const countryClassicActiveIds = getClassicActiveConstraintIds(country);
      const countrySpicyActiveIds = getSpicyActiveConstraintIds(country);
      const countryClassicConstraints = countryConstraints.filter(
        (c) => c.tier === "classic" && c.id !== "none",
      );
      const countrySpicyConstraints = countryConstraints.filter((c) => c.tier === "spicy");

      if (customPresetAllBtn) {
        customPresetAllBtn.textContent = t("lobby.custom.presetAll", {
          count: countryAllActiveIds.length,
        });
      }
      if (customPresetClassicBtn) {
        customPresetClassicBtn.textContent = t("lobby.custom.presetClassic", {
          count: countryClassicActiveIds.length,
        });
      }
      if (customPresetSpicyBtn) {
        customPresetSpicyBtn.replaceChildren(
          t("lobby.custom.presetSpicy", {
            count: countrySpicyActiveIds.length,
          }),
          " ",
          decorativeIcon("🌶️"),
        );
      }

      if (customRuleListContainer) {
        customRuleListContainer.setAttribute("dir", getLocaleDir(uiLocale));
        customRuleListContainer.replaceChildren(
          buildRuleSection(t("lobby.mode.classic.label"), "classic", countryClassicConstraints),
          buildRuleSection(t("lobby.mode.spicy.label"), "spicy", countrySpicyConstraints),
        );
      }

      renderedCustomDrawerCountry = country;
    };

    customRuleDrawer = el(
      "div",
      {
        id: "custom-rule-pool-drawer",
        className:
          "rounded-2xl bg-slate-950/75 border border-amber-400/25 p-3.5 sm:p-4 space-y-3.5 text-start",
        attrs: {
          dir: getLocaleDir(),
          role: "group",
          "aria-labelledby": "custom-rule-pool-title",
          hidden: initialMode !== "custom",
        },
      },
      el(
        "div",
        {
          className:
            "flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-700/60",
        },
        el(
          "div",
          { className: "flex items-center gap-2 flex-wrap" },
          el("span", {
            id: "custom-rule-pool-title",
            className: "text-sm font-bold text-white",
            text: t("lobby.custom.drawerTitle"),
          }),
          customPoolCountBadge,
        ),
        el(
          "div",
          { className: "flex flex-wrap items-center gap-1.5" },
          customPresetAllBtn,
          customPresetClassicBtn,
          customPresetSpicyBtn,
        ),
      ),
      customPresetsPanel,
      customPoolGuardrail,
      customPoolCountryNotice,
      customRuleListContainer,
      customPoolGuestPreview ??
        el(
          "div",
          {
            className: "pt-2.5 border-t border-slate-700/60 text-xs text-slate-400",
          },
          el("span", {
            className: "text-slate-400",
            text: t("lobby.custom.shareFooterHint"),
          }),
        ),
    );
    syncCustomDrawer(initialMode, initialRoom.settings.customConstraintPool);

    const countryGroup = el("div", {
      id: "lobby-country-selector",
      className: soloMode
        ? "grid grid-cols-2 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10"
        : "grid grid-cols-2 gap-2",
      attrs: { role: "group", "aria-label": t("lobby.countryLabel") },
    });
    for (const code of GAME_COUNTRIES) {
      const active = initialCountry === code;
      const meta = getCountryMeta(code);
      const btn = el(
        "button",
        {
          id: `btn-lobby-country-${code}`,
          className: pillClass(active),
          attrs: {
            type: "button",
            "aria-pressed": String(active),
          },
          dataset: { lobbyCountry: code },
          on: {
            click: () => {
              if (resolveGameCountry(currentRoom.settings.country) === code) return;
              callbacks.onUpdateSettings({ country: code });
            },
          },
        },
        renderCountryLabel({
          flag: meta.flag,
          shortLabel: code === "US" ? t("country.us.short") : t("country.il.short"),
        }),
      );
      countryBtns.set(code, btn);
      countryGroup.appendChild(btn);
    }

    roundsGroup = createRadioPillGroup<RoundsCount>({
      legend: t("lobby.rounds.legend"),
      name: "lobby-rounds",
      value: initialRoom.settings.roundsCount,
      compact: soloMode,
      options: [
        { value: 3, label: t("lobby.rounds.3") },
        { value: 5, label: t("lobby.rounds.5") },
        { value: 7, label: t("lobby.rounds.7") },
      ],
      onChange: (roundsCount) => callbacks.onUpdateSettings({ roundsCount }),
    });

    timerGroup = createRadioPillGroup<RoundDurationSec>({
      legend: t("lobby.timer.legend"),
      name: "lobby-timer",
      value: initialRoom.settings.roundDurationSec,
      compact: soloMode,
      options: [
        { value: 20, label: t("lobby.timer.sec", { sec: 20 }) },
        { value: 30, label: t("lobby.timer.sec", { sec: 30 }) },
        { value: 45, label: t("lobby.timer.sec", { sec: 45 }) },
      ],
      onChange: (roundDurationSec) => callbacks.onUpdateSettings({ roundDurationSec }),
    });

    if (!soloMode) {
      resultsAutoAdvanceGroup = createRadioPillGroup<ResultsAutoAdvanceSec>({
        legend: t("lobby.autoAdvance.legend"),
        name: "lobby-results-auto-advance",
        value: resolveResultsAutoAdvanceSec(initialRoom.settings, { soloMode }),
        columns: 4,
        options: [
          { value: 0, label: t("lobby.autoAdvance.manual") },
          { value: 10, label: t("lobby.timer.sec", { sec: 10 }) },
          { value: 15, label: t("lobby.timer.sec", { sec: 15 }) },
          { value: 20, label: t("lobby.timer.sec", { sec: 20 }) },
        ],
        onChange: (resultsAutoAdvanceSec) => callbacks.onUpdateSettings({ resultsAutoAdvanceSec }),
      });
    }

    diffGroup = createRadioPillGroup<BotDifficulty>({
      legend: t("lobby.botDiff.legend"),
      name: "lobby-bot-difficulty",
      value: initialRoom.settings.botDifficulty,
      compact: soloMode,
      options: [
        { value: "easy", label: getDifficultyLabel("easy") },
        { value: "medium", label: getDifficultyLabel("medium") },
        { value: "hard", label: getDifficultyLabel("hard") },
      ],
      onChange: (botDifficulty) => callbacks.onUpdateSettings({ botDifficulty }),
    });

    const initialFinalRoundMultiplier = initialRoom.settings.finalRoundMultiplier !== false;
    const finalMultKnob = el("span", {
      className: `${spectatorKnobBase} translate-x-0`,
    });
    finalRoundMultiplierSwitch = el(
      "button",
      {
        id: "btn-toggle-final-round-multiplier",
        className: spectatorSwitchBase,
        attrs: {
          type: "button",
          role: "switch",
          "aria-checked": String(initialFinalRoundMultiplier),
        },
        on: {
          click: () => {
            const next = currentRoom.settings.finalRoundMultiplier === false;
            callbacks.onUpdateSettings({ finalRoundMultiplier: next });
          },
        },
      },
      el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold text-white" },
        icon(Zap, "w-4 h-4 text-amber-300"),
        el(
          "span",
          {},
          t("lobby.finalRoundMultiplierPrefix"),
          el("bdi", { attrs: { dir: "ltr" }, text: "2×" }),
        ),
      ),
      el(
        "span",
        {
          className:
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
          dataset: {
            switchTrack: "true",
            checked: String(initialFinalRoundMultiplier),
          },
        },
        finalMultKnob,
      ),
    );

    if (!soloMode) {
      const initialAllowSpectators = initialRoom.settings.allowSpectators !== false;
      const specKnob = el("span", {
        className: `${spectatorKnobBase} translate-x-0`,
      });
      allowSpectatorsSwitch = el(
        "button",
        {
          id: "btn-toggle-allow-spectators",
          className: spectatorSwitchBase,
          attrs: {
            type: "button",
            role: "switch",
            "aria-checked": String(initialAllowSpectators),
          },
          on: {
            click: () => {
              const next = currentRoom.settings.allowSpectators === false;
              callbacks.onUpdateSettings({ allowSpectators: next });
            },
          },
        },
        el(
          "span",
          { className: "flex items-center gap-2 text-sm font-bold text-white" },
          icon(Eye, "w-4 h-4 text-cyan-300"),
          el("span", { text: t("lobby.allowSpectators") }),
        ),
        el(
          "span",
          {
            className:
              "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
            dataset: {
              switchTrack: "true",
              checked: String(initialAllowSpectators),
            },
          },
          specKnob,
        ),
      );

      const initialFriendlyNicknames = initialRoom.settings.friendlyNicknames === true;
      const friendlyNickKnob = el("span", {
        className: `${spectatorKnobBase} translate-x-0`,
      });
      friendlyNicknamesSwitch = el(
        "button",
        {
          id: "btn-toggle-friendly-nicknames",
          className: spectatorSwitchBase,
          attrs: {
            type: "button",
            role: "switch",
            "aria-checked": String(initialFriendlyNicknames),
            "aria-label": t("lobby.friendlyNicknames"),
          },
          on: {
            click: () => {
              const next = currentRoom.settings.friendlyNicknames !== true;
              callbacks.onUpdateSettings({ friendlyNicknames: next });
            },
          },
        },
        el(
          "span",
          { className: "flex items-center gap-2 text-sm font-bold text-white" },
          icon(ShieldCheck, "w-4 h-4 text-emerald-300"),
          el("span", { text: t("lobby.friendlyNicknames") }),
        ),
        el(
          "span",
          {
            className:
              "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors",
            dataset: {
              switchTrack: "true",
              checked: String(initialFriendlyNicknames),
            },
          },
          friendlyNickKnob,
        ),
      );
    }

    settingsCard.append(
      el(
        "div",
        { className: "flex items-center gap-2" },
        icon(Settings, "w-5 h-5 text-amber-300"),
        el("h2", {
          className: soloMode
            ? "text-base sm:text-lg font-black text-white"
            : "text-lg font-black text-white",
          text: t("lobby.settingsHeading"),
        }),
      ),
      el(
        "div",
        { className: "space-y-2" },
        el("div", {
          className: "text-xs font-bold text-slate-300",
          text: t("lobby.countryLabel"),
        }),
        countryGroup,
      ),
      el(
        "div",
        { className: "space-y-2" },
        el("div", {
          className: "text-xs font-bold text-slate-300",
          text: t("lobby.gameModeLabel"),
        }),
        modeGroup,
        modePreviewBox,
        customRuleDrawer,
      ),
      roundsGroup.element,
      timerGroup.element,
      ...(resultsAutoAdvanceGroup ? [resultsAutoAdvanceGroup.element] : []),
      diffGroup.element,
      ...(finalRoundMultiplierSwitch ? [finalRoundMultiplierSwitch] : []),
      ...(allowSpectatorsSwitch ? [allowSpectatorsSwitch] : []),
      ...(friendlyNicknamesSwitch ? [friendlyNicknamesSwitch] : []),
    );
  } else {
    playerSettingsSummary = el("div", {
      className: "flex flex-wrap items-center justify-center gap-2",
    });

    if (isSpectator) {
      const initialSpecNick =
        (localPlayerId ? getOwnRecordValue(initialRoom.spectators, localPlayerId)?.nickname : "") ??
        "";

      spectatorClaimHeading = el("h2", {
        id: "spectator-claim-heading",
        className: "text-lg sm:text-xl font-black text-white text-center leading-snug",
        text: t("lobby.spectator.openHeading"),
        attrs: { tabindex: "-1" },
      });

      spectatorSeatCapacity = el("p", {
        id: "spectator-seat-capacity",
        className: "text-xs sm:text-sm font-medium text-slate-300 text-center",
      });

      spectatorClaimNickError = el("p", {
        id: "spectator-claim-nick-error",
        className: "text-xs font-semibold text-rose-300 text-center",
        attrs: { hidden: true },
      });

      const avatarBadgeSlot = el(
        "span",
        { className: "inline-flex items-center justify-center" },
        createPlayerAvatarBadge(
          {
            id: localPlayerId ?? "spectator",
            isBot: false,
            avatarEmoji: spectatorClaimAvatar.emoji,
            avatarColor: spectatorClaimAvatar.color,
          },
          { size: "md", className: "rounded-full" },
        ),
      );

      spectatorAvatarBtn = el(
        "button",
        {
          id: "btn-spectator-claim-avatar",
          className:
            "w-12 h-12 shrink-0 rounded-full inline-flex items-center justify-center hover:scale-[1.05] active:scale-95 disabled:opacity-50 disabled:pointer-events-none transition",
          attrs: {
            type: "button",
            "aria-label": formatAvatarTriggerLabel(
              spectatorClaimAvatar,
              t("lobby.spectator.swapAvatar"),
            ),
            title: t("lobby.spectator.swapAvatarTitle"),
          },
          on: {
            click: () => {
              if (isClaimingSeat) return;
              spectatorClaimAvatar = getRandomAvatar(spectatorClaimAvatar);
              avatarBadgeSlot.replaceChildren(
                createPlayerAvatarBadge(
                  {
                    id: localPlayerId ?? "spectator",
                    isBot: false,
                    avatarEmoji: spectatorClaimAvatar.emoji,
                    avatarColor: spectatorClaimAvatar.color,
                  },
                  { size: "md", className: "rounded-full" },
                ),
              );
              spectatorAvatarBtn?.setAttribute(
                "aria-label",
                formatAvatarTriggerLabel(spectatorClaimAvatar, t("lobby.spectator.swapAvatar")),
              );
              announcePolite(
                t("lobby.spectator.avatarSelectedSr", {
                  desc: describeAvatar(spectatorClaimAvatar),
                }),
              );
            },
          },
        },
        avatarBadgeSlot,
      );

      const triggerClaimSeat = (): void => {
        if (isClaimingSeat || !spectatorClaimNickInput || !spectatorClaimNickError) return;
        const friendlyMode = currentRoom.settings.friendlyNicknames === true;
        const trimmed = friendlyMode ? "" : spectatorClaimNickInput.value.trim().slice(0, 18);
        if (!friendlyMode && trimmed.length < 2) {
          const errorMessage = t("lobby.guestNickMinError");
          spectatorClaimNickError.textContent = errorMessage;
          spectatorClaimNickError.hidden = false;
          setFieldError(spectatorClaimNickInput, "spectator-claim-nick-error", true);
          announceAssertive(errorMessage);
          spectatorClaimNickInput.focus();
          return;
        }
        spectatorClaimNickError.textContent = "";
        spectatorClaimNickError.hidden = true;
        setFieldError(spectatorClaimNickInput, "spectator-claim-nick-error", false);
        const result = callbacks.onClaimSeat?.(trimmed, { ...spectatorClaimAvatar });
        if (result !== false) {
          isClaimingSeat = true;
          syncSpectatorClaimCard(currentRoom, currentPeerStatusForClaim);
        }
      };

      spectatorClaimNickInput = el("input", {
        id: "inp-spectator-claim-nick",
        className:
          "namesis-input flex-1 min-w-0 h-12 rounded-full bg-slate-950/75 border border-slate-700/80 focus:border-amber-400 focus:ring-2 focus:ring-amber-400/30 px-4 text-base font-bold text-white placeholder:text-slate-400 disabled:opacity-50 disabled:cursor-not-allowed transition",
        attrs: {
          type: "text",
          lang: getLocale(),
          dir: getLocaleDir(),
          autocomplete: "nickname",
          enterkeyhint: "done",
          maxlength: "18",
          "aria-label": t("lobby.spectator.nickAria"),
          placeholder: t("lobby.spectator.nickPlaceholder"),
          value: initialSpecNick,
        },
        on: {
          input: () => {
            if (
              spectatorClaimNickInput &&
              spectatorClaimNickError &&
              !spectatorClaimNickError.hidden &&
              spectatorClaimNickInput.value.trim().length >= 2
            ) {
              spectatorClaimNickError.textContent = "";
              spectatorClaimNickError.hidden = true;
              setFieldError(spectatorClaimNickInput, "spectator-claim-nick-error", false);
            }
          },
          keydown: (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              if (!isClaimingSeat && spectatorClaimBtn && !spectatorClaimBtn.disabled) {
                triggerClaimSeat();
              }
            }
          },
        },
      });

      spectatorClaimBtnIconSlot = el(
        "span",
        { className: "inline-flex items-center justify-center" },
        icon(UserPlus, "w-5 h-5"),
      );
      spectatorClaimBtnLabel = el("span", { text: t("lobby.spectator.claimSeat") });

      spectatorClaimBtn = el(
        "button",
        {
          id: "btn-claim-seat",
          className:
            "w-full min-h-[54px] rounded-full btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-base px-6 inline-flex items-center justify-center gap-2 transition",
          attrs: { type: "button" },
          on: { click: triggerClaimSeat },
        },
        spectatorClaimBtnIconSlot,
        spectatorClaimBtnLabel,
      );

      spectatorClaimFriendlyNotice = el(
        "div",
        {
          id: "spectator-claim-friendly-notice",
          className:
            "flex-1 min-w-0 min-h-[48px] rounded-2xl border border-emerald-400/35 bg-emerald-500/10 px-3.5 py-2 flex items-center gap-2 text-xs font-bold text-emerald-200",
          attrs: { hidden: initialRoom.settings.friendlyNicknames !== true },
        },
        icon(ShieldCheck, "w-4 h-4 text-emerald-300 shrink-0"),
        el("span", { text: t("lobby.spectator.friendlyNickNotice") }),
      );

      settingsCard.append(
        el(
          "div",
          { className: "flex justify-center" },
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-cyan-500/15 border border-cyan-400/40 text-cyan-200 text-xs font-bold",
            },
            icon(Eye, "w-4 h-4 text-cyan-300"),
            el("span", { text: t("lobby.spectator.badge") }),
          ),
        ),
        el("div", { className: "space-y-1" }, spectatorClaimHeading, spectatorSeatCapacity),
        el(
          "div",
          { id: "spectator-claim-form-row", className: "w-full flex items-center gap-2.5 pt-1" },
          spectatorAvatarBtn,
          spectatorClaimNickInput,
          spectatorClaimFriendlyNotice,
        ),
        spectatorClaimNickError,
        spectatorClaimBtn,
        el("div", { className: "pt-1" }, playerSettingsSummary),
      );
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
      settingsCard.append(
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
          flushHostNickChange();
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

  const READY_COUNTER_BASE_CLASS =
    "inline-flex items-center justify-center gap-2 px-4 min-h-[54px] rounded-full border text-sm font-bold whitespace-nowrap shadow-md shrink-0 transition-colors";
  const READY_COUNTER_WAITING_CLASS = "bg-slate-900/90 border-slate-600/60 text-slate-200";
  const READY_COUNTER_ALL_READY_CLASS = "bg-emerald-950/90 border-emerald-500/40 text-emerald-300";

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
          hostNickInput,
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
          soloBotsCountHint,
        ),
        el("div", { className: "flex items-center gap-2 flex-wrap" }, playerList, addOneBotBtn),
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
                flushHostNickChange();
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

    const autoFailoverPill = el(
      "span",
      {
        id: "lobby-auto-failover-pill",
        className:
          "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-950/60 border border-emerald-500/30 text-emerald-300 text-xs font-medium shrink-0",
        attrs: { hidden: !relayFailoverActive },
      },
      el("span", {
        className: "w-1.5 h-1.5 rounded-full bg-emerald-400",
        attrs: { "aria-hidden": "true" },
      }),
      el("span", { text: t("lobby.autoFailoverActive") }),
    );
    autoFailoverPillRef = autoFailoverPill;

    const playersCard = el(
      "section",
      { className: "glass-card rounded-3xl p-5 space-y-3.5" },
      el(
        "div",
        { className: "flex items-center justify-between gap-2 flex-wrap" },
        el(
          "div",
          { className: "flex items-center gap-2" },
          icon(Users, "w-5 h-5 text-indigo-300"),
          playerCountHeading,
        ),
        autoFailoverPill,
      ),
      playerList,
      isHost ? blockedPlayersBanner : null,
      isHost ? hostPlayerTools : null,
    );

    const rightColumn = isSpectator
      ? el(
          "div",
          { className: "space-y-5" },
          settingsCard,
          reactionTray?.element ?? null,
          playersCard,
        )
      : el(
          "div",
          { className: "space-y-5" },
          playersCard,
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

  let lastPlayerListSignature: string | null = null;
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
    if (nextRelayFailoverActive !== undefined) {
      relayFailoverActive = nextRelayFailoverActive;
      if (autoFailoverPillRef) {
        autoFailoverPillRef.hidden = !relayFailoverActive;
      }
    }
    renderBlockedPlayersBanner(blockedPlayers);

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

    currentPeerStatusForClaim = peerStatus;
    const nextPlayerListSignature = `${getPlayerListSignature(room)}|failover:${relayFailoverActive ? 1 : 0}|fn:${room.settings.friendlyNicknames === true ? 1 : 0}|peer:${peerStatus === "ready" ? 1 : 0}`;
    if (nextPlayerListSignature !== lastPlayerListSignature) {
      lastPlayerListSignature = nextPlayerListSignature;
      renderPlayerList(room);
    }
    if (!isHost && localPlayerId) {
      const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
      if (room.settings.friendlyNicknames === true && selfPlayer) {
        if (lastFriendlySelfNickname !== null && lastFriendlySelfNickname !== selfPlayer.nickname) {
          const remaining = Math.max(
            0,
            typeof selfPlayer.nicknameRerollsRemaining === "number"
              ? selfPlayer.nicknameRerollsRemaining
              : MAX_NICKNAME_REROLLS,
          );
          announcePolite(
            remaining === 0
              ? t("lobby.rerollNicknameEmptySr", { nickname: selfPlayer.nickname })
              : remaining === 1
                ? t("lobby.rerollNicknameOneSr", { nickname: selfPlayer.nickname })
                : t("lobby.rerollNicknameSr", {
                    nickname: selfPlayer.nickname,
                    remaining,
                  }),
          );
        }
        lastFriendlySelfNickname = selfPlayer.nickname;
      } else {
        lastFriendlySelfNickname = null;
      }
    }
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

    if (isHost) {
      if (hostPlaysSwitch) {
        const active = room.settings.hostPlays;
        hostPlaysSwitch.setAttribute("aria-checked", String(active));
        hostPlaysSwitch.className = active
          ? "min-h-[44px] px-3.5 rounded-2xl border border-amber-400/50 bg-amber-400/15 flex items-center justify-between gap-3 w-full transition"
          : "min-h-[44px] px-3.5 rounded-2xl border border-slate-400/80 bg-slate-900/65 flex items-center justify-between gap-3 w-full transition";

        const track = hostPlaysSwitch.querySelector<HTMLElement>("[data-switch-track]");
        const knob = track?.firstElementChild as HTMLElement | null;
        if (track && knob) {
          track.dataset["checked"] = String(active);
          track.className =
            "namesis-switch-track w-11 h-6 rounded-full inline-flex items-center justify-start transition-colors";
          knob.className = `inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200 ${active ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
        }
      }

      if (hostNickRow) {
        hostNickRow.classList.toggle("hidden", !room.settings.hostPlays);
      }

      if (addOneBotBtn) addOneBotBtn.disabled = botCount >= 6;
      if (addThreeBotsBtn) addThreeBotsBtn.disabled = botCount >= 6;

      for (const [mode, btn] of modeBtns) {
        const isActive = activeMode === mode;
        btn.className = pillClass(isActive);
        btn.setAttribute("aria-pressed", String(isActive));
        if (mode === "custom") {
          btn.setAttribute("aria-expanded", String(isActive));
        }
      }
      updateModePreview(activeMode);
      syncCustomDrawer(activeMode, room.settings.customConstraintPool);

      const activeCountry = resolveGameCountry(room.settings.country);
      for (const [code, btn] of countryBtns) {
        const isActive = activeCountry === code;
        btn.className = pillClass(isActive);
        btn.setAttribute("aria-pressed", String(isActive));
      }
      roundsGroup?.setValue(room.settings.roundsCount);
      timerGroup?.setValue(room.settings.roundDurationSec);
      resultsAutoAdvanceGroup?.setValue(resolveResultsAutoAdvanceSec(room.settings, { soloMode }));
      diffGroup?.setValue(room.settings.botDifficulty);

      if (finalRoundMultiplierSwitch) {
        const finalRoundDouble = room.settings.finalRoundMultiplier !== false;
        finalRoundMultiplierSwitch.setAttribute("aria-checked", String(finalRoundDouble));
        finalRoundMultiplierSwitch.className = `${spectatorSwitchBase} ${
          finalRoundDouble
            ? "border-amber-400/50 bg-amber-400/15"
            : "border-slate-500/70 bg-slate-900/65"
        }`;
        const track = finalRoundMultiplierSwitch.querySelector<HTMLElement>("[data-switch-track]");
        const knob = track?.firstElementChild as HTMLElement | null;
        if (track && knob) {
          track.dataset["checked"] = String(finalRoundDouble);
          knob.className = `${spectatorKnobBase} ${finalRoundDouble ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
        }
      }

      if (allowSpectatorsSwitch) {
        const allowSpectators = room.settings.allowSpectators !== false;
        allowSpectatorsSwitch.setAttribute("aria-checked", String(allowSpectators));
        allowSpectatorsSwitch.className = `${spectatorSwitchBase} ${
          allowSpectators
            ? "border-cyan-400/50 bg-cyan-500/15"
            : "border-slate-500/70 bg-slate-900/65"
        }`;
        const track = allowSpectatorsSwitch.querySelector<HTMLElement>("[data-switch-track]");
        const knob = track?.firstElementChild as HTMLElement | null;
        if (track && knob) {
          track.dataset["checked"] = String(allowSpectators);
          knob.className = `${spectatorKnobBase} ${allowSpectators ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
        }
      }

      if (friendlyNicknamesSwitch) {
        const friendlyNicknames = room.settings.friendlyNicknames === true;
        friendlyNicknamesSwitch.setAttribute("aria-checked", String(friendlyNicknames));
        friendlyNicknamesSwitch.className = `${spectatorSwitchBase} ${
          friendlyNicknames
            ? "border-emerald-400/50 bg-emerald-500/15"
            : "border-slate-500/70 bg-slate-900/65"
        }`;
        const track = friendlyNicknamesSwitch.querySelector<HTMLElement>("[data-switch-track]");
        const knob = track?.firstElementChild as HTMLElement | null;
        if (track && knob) {
          track.dataset["checked"] = String(friendlyNicknames);
          knob.className = `${spectatorKnobBase} ${friendlyNicknames ? "rtl:-translate-x-5 ltr:translate-x-5" : "translate-x-0"}`;
        }
      }

      const roomCountry = getRoomCountry(room);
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
      if (isSpectator) {
        syncSpectatorClaimCard(room, peerStatus);
      }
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
      if (!isClaimingSeat) return;
      const priorControl = lastFocusedClaimControl;
      const shouldRestoreFocus = Boolean(
        priorControl &&
          spectatorClaimHeading &&
          typeof document !== "undefined" &&
          document.activeElement === spectatorClaimHeading,
      );
      isClaimingSeat = false;
      lastFocusedClaimControl = null;
      syncSpectatorClaimCard(currentRoom, currentPeerStatusForClaim);
      if (shouldRestoreFocus) {
        focusFirstAvailable(
          priorControl,
          spectatorClaimBtn,
          spectatorClaimNickInput,
          spectatorClaimHeading,
        );
      }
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
      flushHostNickChange();
      blockedPlayersController.dispose();
      customPresetShareRow?.dispose();
      customPresetShareRow = null;
      kickConfirmController.dispose();
      transferArmedPlayerId = null;
      if (isHost && !soloMode && typeof document !== "undefined") {
        document.removeEventListener("pointerdown", handleTransferDocumentPointerDown);
        document.removeEventListener("keydown", handleTransferDocumentKeyDown);
      }
      reactionTray?.dispose();
      invitePanel?.dispose();
    },
  };
}
