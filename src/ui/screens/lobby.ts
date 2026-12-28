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
  Crown,
  Eye,
  Lock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Settings,
  TriangleAlert,
  UserPlus,
  Users,
  Wifi,
  WifiOff,
  X,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getCountryCalibration, stripBotSuffix } from "@/engine/calibration";
import {
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getConstraintById,
  getConstraintsForCountry,
  getSpicyActiveConstraintIds,
  normalizeCustomConstraintPool,
} from "@/engine/constraints";
import { getLocale, getLocaleDir, t } from "@/i18n";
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
  type ResultsAutoAdvanceSec,
  type RoomState,
  type RoundDurationSec,
  type RoundsCount,
  resolveGameCountry,
  resolveResultsAutoAdvanceSec,
  type UiLocale,
} from "@/types";
import { announcePolite } from "../announcer";
import { applyCountryTextAttributes, createCountryTextSpan } from "../bidi";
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
import { createInvitePanel } from "../components/invitePanel";
import {
  createKickConfirmationController,
  createKickPlayerControls,
  KICK_ARMED_ROW_CLASS,
} from "../components/kickPlayerButton";
import { createRadioPillGroup, type RadioPillGroupView } from "../components/radioPillGroup";
import { createRecoveryActionButton } from "../components/recoveryBanner";
import {
  el,
  formatHebrewCount,
  icon,
  renderCountryLabel,
  replaceChildrenPreservingFocus,
  setFieldError,
  transferFocusIfContained,
} from "../dom";
import { avatarPickerLoader } from "../lazyModules";

const LOBBY_COPY = {
  he: {
    heading: "לובי המשחק",
    playersHeading: (count: number, maxPlayers?: number) =>
      maxPlayers != null ? `שחקנים בחדר (${count}/${maxPlayers})` : `שחקנים בחדר (${count})`,
    emptyPlayers: 'עדיין אין שחקנים בחדר. סרקו את ה-QR, הפעילו "המארח גם משחק" או הוסיפו בוטים!',
    hostAlsoPlays: "המארח גם משחק",
    addBot: "הוסף בוט",
    addThreeBots: "3 בוטים",
    settingsHeading: "הגדרות המשחק",
    gameModeLabel: "מצב משחק",
    countryLabel: "מדינה (מאגר שמות)",
    startGame: "התחל משחק!",
    needTwoPlayers: "נדרשים לפחות 2 שחקנים כדי להתחיל",
    needOneBot: "הוסיפו לפחות בוט אחד כדי להתחיל",
    needCustomRule: "יש לבחור לפחות חוק אחד במצב מותאם אישית כדי להתחיל",
    guestNickAria: "עריכת כינוי",
    guestNickPlaceholder: "הכינוי שלך",
    switchToPartyTitle: "פתח חדר מסיבה עם ההגדרות שלך",
    switchToPartyDesc: "הכינוי, מצב המשחק וההגדרות יישמרו בחדר החדש",
  },
  en: {
    heading: "Game Lobby",
    playersHeading: (count: number, maxPlayers?: number) =>
      maxPlayers != null ? `Players (${count}/${maxPlayers})` : `Players (${count})`,
    emptyPlayers:
      'No players in the room yet. Scan the QR code, enable "Host also plays", or add bots!',
    hostAlsoPlays: "Host also plays",
    addBot: "Add Bot",
    addThreeBots: "3 Bots",
    settingsHeading: "Game Settings",
    gameModeLabel: "Game Mode",
    countryLabel: "Country (Name Dataset)",
    startGame: "Start Game!",
    needTwoPlayers: "At least 2 players are required to start",
    needOneBot: "Add at least 1 bot to start",
    needCustomRule: "Select at least 1 rule in Custom mode to start",
    guestNickAria: "Edit nickname",
    guestNickPlaceholder: "Your nickname",
    switchToPartyTitle: "Open a Party Room with your settings",
    switchToPartyDesc: "Your nickname, game mode, and settings will carry over",
  },
} as const;

function lobbyCopy() {
  return LOBBY_COPY[getLocale()];
}

export interface BlockedPlayerInfo {
  playerId: string;
  nickname: string;
  expiresAt: number;
}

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
      blur: () => {
        options.onBlur();
      },
    },
  });
  return input;
}

export interface LobbyCallbacks {
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onToggleHostPlays: (enabled: boolean, nickname: string) => void;
  onHostNicknameChange: (nickname: string) => void;
  onUpdateAvatar?: (avatar: PlayerAvatar) => void;
  onUpdateNickname?: (nickname: string) => void;
  onToggleReady?: (ready: boolean) => void;
  onClaimSeat?: (nickname: string, avatar?: PlayerAvatar) => boolean | undefined;
  onAddBot: (count: number) => void;
  onKickPlayer: (playerId: string) => void;
  onUnblockPlayer?: (playerId: string) => void;
  onUnblockAllPlayers?: () => void;
  onToggleRoomLock?: () => void;
  onStartGame: () => void;
  onNotify: (message: string) => void;
  onSwitchToParty?: () => void;
  onReconnect?: () => void;
}

export interface LobbyOptions {
  soloMode?: boolean;
  blockedPlayers?: readonly BlockedPlayerInfo[];
  spectatorAvatar?: PlayerAvatar;
  locale?: UiLocale;
}

export interface LobbyView {
  element: HTMLElement;
  patch: (
    room: RoomState,
    peerStatus: PeerStatus,
    blockedPlayers?: readonly BlockedPlayerInfo[],
  ) => void;
  resetClaimPending?: () => void;
  dispose: () => void;
}

const SCROLL_PADDING_BOTTOM_VAR = "--namesis-scroll-padding-bottom";
const SCROLL_PADDING_BOTTOM_BUFFER_PX = 16;
const SCROLL_PADDING_BOTTOM_FALLBACK = "calc(7.5rem + env(safe-area-inset-bottom, 0px))";

const DIFFICULTY_LABELS: Readonly<Record<BotDifficulty, string>> = {
  easy: "קל",
  medium: "בינוני",
  hard: "קשוח",
};

export type LobbyConstraintMode = "classic" | "spicy" | "none" | "custom";

interface LobbyModePreset {
  label: string;
  guestBadge: string;
  tierLabel: string;
  tierClass: string;
  guestBadgeClass: string;
  preview: string;
}

const LOBBY_MODE_ORDER: readonly LobbyConstraintMode[] = ["classic", "spicy", "none", "custom"];

const LOBBY_MODE_PRESETS: Readonly<Record<LobbyConstraintMode, LobbyModePreset>> = {
  classic: {
    label: "קלאסי",
    guestBadge: "מצב קלאסי",
    tierLabel: "מאגר קלאסי",
    tierClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
    guestBadgeClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
    preview: "סיבוב 1 פתוח לחימום, ומהסיבוב השני חוקים קלאסיים כמו אות פתיחה, אורך שם ויוניסקס.",
  },
  spicy: {
    label: "חריף 🌶️",
    guestBadge: "מצב חריף 🌶️",
    tierLabel: "מאגר חריף 🌶️",
    tierClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
    guestBadgeClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
    preview:
      "אתגרים מתקדמים כבר מהסיבוב הראשון — בלי אותיות חוזרות, בלי י׳/ו׳, אותיות נדירות ועוד.",
  },
  none: {
    label: "פתוח",
    guestBadge: "מצב פתוח",
    tierLabel: "ללא אילוצים",
    tierClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
    guestBadgeClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
    preview: "משחק חופשי בלי הגבלות — כל שם פרטי תקין בעברית מתקבל בכל סיבוב.",
  },
  custom: {
    label: "מותאם אישית",
    guestBadge: "מותאם אישית",
    tierLabel: "מאגר מותאם אישית",
    tierClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
    guestBadgeClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
    preview: "בחרו בדיוק אילו חוקים קלאסיים וחריפים ייכללו במאגר המשחק שלכם.",
  },
};

const US_LOBBY_MODE_PRESETS: Readonly<Record<LobbyConstraintMode, LobbyModePreset>> = {
  classic: {
    label: "קלאסי",
    guestBadge: "מצב קלאסי",
    tierLabel: "Classic US Pack",
    tierClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
    guestBadgeClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
    preview:
      "Round 1 is open for warm-up, then classic English rules like starting letter (A, J, M), name length, vowel ending, and US unisex names.",
  },
  spicy: {
    label: "חריף 🌶️",
    guestBadge: "מצב חריף 🌶️",
    tierLabel: "Spicy US Pack 🌶️",
    tierClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
    guestBadgeClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
    preview:
      "Advanced English challenges from Round 1 — all unique letters, double letters, no A/E, rare starting letters (Q/X/Z), and more.",
  },
  none: {
    label: "פתוח",
    guestBadge: "מצב פתוח",
    tierLabel: "No Restrictions",
    tierClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
    guestBadgeClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
    preview:
      "Open game with no restrictions — any valid US English first name is accepted every round.",
  },
  custom: {
    label: "מותאם אישית",
    guestBadge: "מותאם אישית",
    tierLabel: "Custom US Pool",
    tierClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
    guestBadgeClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
    preview: "Choose exactly which classic and spicy English rules to include in your game pool.",
  },
};

export const LOBBY_MODE_PRESETS_BY_COUNTRY: Readonly<
  Record<CountryCode, Readonly<Record<LobbyConstraintMode, LobbyModePreset>>>
> = Object.freeze({
  IL: LOBBY_MODE_PRESETS,
  US: US_LOBBY_MODE_PRESETS,
});

function getLobbyModePresets(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): Readonly<Record<LobbyConstraintMode, LobbyModePreset>> {
  return LOBBY_MODE_PRESETS_BY_COUNTRY[country] ?? LOBBY_MODE_PRESETS;
}

export function resolveLobbyMode(mode: ConstraintMode): LobbyConstraintMode {
  if (mode === "spicy" || mode === "none" || mode === "custom") return mode;
  return "classic";
}

export { normalizeCustomConstraintPool } from "@/engine/constraints";

function formatCustomModeBadgeText(count: number): string {
  if (count <= 0) return "מותאם אישית";
  const countLabel = formatHebrewCount(count, "חוק אחד", "חוקים");
  return `מותאם אישית (${countLabel})`;
}

function getPlayerListSignature(room: RoomState): string {
  return Object.values(room.players)
    .map(
      (p) =>
        `${p.id}|${p.nickname}|${p.isHost ? 1 : 0}|${p.isBot ? 1 : 0}|${p.avatarEmoji ?? ""}|${p.avatarColor ?? ""}|${p.botEmoji ?? ""}|${p.botTag ?? ""}|${p.connected ? 1 : 0}|${p.ready ? 1 : 0}`,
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
  let label = isHost ? "מאתחל חיבור חי לטלפונים..." : "מתחבר לחדר...";
  let IconNode = Wifi;
  let iconExtraClass = "";

  switch (status) {
    case "ready":
      dotClass = "bg-emerald-400";
      badgeTone = "border-emerald-400/35 bg-emerald-500/15 text-emerald-200";
      label = isHost ? "חיבור חי לטלפונים פעיל" : "מחובר לחדר בזמן אמת";
      IconNode = Wifi;
      break;
    case "reconnecting":
      dotClass = "bg-amber-400 animate-pulse";
      badgeTone = "border-amber-400/40 bg-amber-500/15 text-amber-200";
      label = "מנסה להתחבר מחדש...";
      IconNode = isHost ? RefreshCw : Wifi;
      iconExtraClass = isHost ? " animate-spin" : "";
      break;
    case "offline":
      dotClass = "bg-slate-400";
      badgeTone = "border-slate-500/45 bg-slate-800/70 text-slate-200";
      label = "מצב מקומי (אותו מכשיר / בוטים)";
      IconNode = WifiOff;
      break;
    case "error":
      dotClass = "bg-rose-400";
      badgeTone = "border-rose-400/45 bg-rose-500/15 text-rose-200";
      label = "חיבור רשת לא זמין — עובד במצב מקומי";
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
        label: "התחבר מחדש",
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
  const isHost = role === "host";
  const uiLocale = options?.locale;
  const isSpectator = role === "spectator";
  const soloMode = Boolean(options?.soloMode && isHost);
  let currentRoom = initialRoom;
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
      onNotify: callbacks.onNotify,
      canToggleLock: isHost && !soloMode,
      isLocked: Boolean(initialRoom.isLocked),
      onToggleLock: callbacks.onToggleRoomLock,
      ids: {
        roomCode: "lobby-room-code",
        qrImg: "lobby-qr-img",
        localWarning: "qr-local-warning",
        copyLinkBtn: "btn-copy-invite",
        shareLinkBtn: "btn-share-invite",
        lockToggleBtn: "btn-lobby-room-lock",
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
    text: `שחקנים בחדר (${Object.keys(initialRoom.players).length})`,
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

  const LOBBY_AVATAR_BADGE_BASE_LABEL = "שינוי אווטאר";

  let isLobbyPickerOpen = false;
  let lobbyAvatarPicker: AvatarPickerView | null = null;
  let isEditingGuestNick = false;
  let guestNickDraft = "";
  let guestNickError: string | null = null;
  let currentBlockedPlayers: BlockedPlayerInfo[] = [...(options?.blockedPlayers ?? [])];
  let blockedRefreshTimer: number | null = null;

  const clearBlockedRefreshTimer = (): void => {
    if (blockedRefreshTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(blockedRefreshTimer);
      blockedRefreshTimer = null;
    }
  };

  const formatBlockedRemainingLabel = (expiresAt: number, now: number): string => {
    const remainingMs = Math.max(0, expiresAt - now);
    const remainingMin = Math.ceil(remainingMs / 60_000);
    if (remainingMin <= 1) {
      return remainingMs <= 45_000 ? "פחות מדקה" : "דקה אחת";
    }
    return `${remainingMin} דק׳`;
  };

  const blockedPlayersBanner = el("div", {
    id: "lobby-blocked-players-banner",
    className: "rounded-2xl bg-amber-500/10 border border-amber-400/30 p-3 space-y-2.5",
    attrs: {
      hidden: true,
      role: "region",
      "aria-label": "שחקנים חסומים זמנית",
    },
  });

  const renderBlockedPlayersBanner = (): void => {
    clearBlockedRefreshTimer();
    if (!isHost || soloMode) {
      blockedPlayersBanner.hidden = true;
      blockedPlayersBanner.replaceChildren();
      return;
    }

    const now = Date.now();
    const active = currentBlockedPlayers.filter((entry) => entry.expiresAt > now);
    currentBlockedPlayers = active;

    if (active.length === 0) {
      if (!blockedPlayersBanner.hidden) {
        transferFocusIfContained(blockedPlayersBanner, playerCountHeading);
      }
      blockedPlayersBanner.hidden = true;
      blockedPlayersBanner.replaceChildren();
      return;
    }

    const headerActions =
      active.length >= 2 && callbacks.onUnblockAllPlayers
        ? el(
            "button",
            {
              id: "btn-unblock-all-players",
              className:
                "min-h-[44px] px-3 rounded-full bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 font-bold text-xs active:scale-95 transition shrink-0 inline-flex items-center justify-center whitespace-nowrap",
              attrs: {
                type: "button",
                "aria-label": "בטל הכל — ניקוי כל החסימות הזמניות",
              },
              on: {
                click: () => {
                  callbacks.onUnblockAllPlayers?.();
                },
              },
            },
            "בטל הכל",
          )
        : null;

    const headerRow = el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el(
        "div",
        { className: "flex items-center gap-1.5 min-w-0" },
        icon(TriangleAlert, "w-4 h-4 text-amber-400 shrink-0"),
        el("span", {
          className: "text-xs font-bold text-amber-300",
          text: `שחקנים חסומים זמנית (${active.length})`,
        }),
      ),
      headerActions,
    );

    const rowsList = el(
      "ul",
      { className: "space-y-1.5" },
      ...active.map((entry) =>
        el(
          "li",
          {
            className: "flex items-center justify-between gap-2",
            dataset: { blockedPlayerId: entry.playerId },
          },
          el("span", {
            className: "text-xs font-medium text-amber-100/90 truncate ps-5",
            text: `${entry.nickname} · ${formatBlockedRemainingLabel(entry.expiresAt, now)}`,
          }),
          el(
            "button",
            {
              className:
                "min-h-[44px] px-3.5 rounded-full bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-200 font-bold text-xs active:scale-95 transition shrink-0 inline-flex items-center justify-center whitespace-nowrap",
              attrs: {
                type: "button",
                "aria-label": `בטל חסימה ל-${entry.nickname}`,
              },
              dataset: { unblockPlayerId: entry.playerId },
              on: {
                click: () => {
                  callbacks.onUnblockPlayer?.(entry.playerId);
                },
              },
            },
            "בטל חסימה",
          ),
        ),
      ),
    );

    blockedPlayersBanner.hidden = false;
    replaceChildrenPreservingFocus(
      blockedPlayersBanner,
      el("div", { className: "space-y-2" }, headerRow, rowsList),
      {
        itemSelector: "button[data-unblock-player-id]",
        fallbacks: [playerCountHeading],
      },
    );

    const soonestExpiryMs = Math.min(...active.map((entry) => Math.max(0, entry.expiresAt - now)));
    if (typeof window !== "undefined") {
      blockedRefreshTimer = window.setTimeout(
        () => {
          blockedRefreshTimer = null;
          if (!disposed) {
            renderBlockedPlayersBanner();
          }
        },
        Math.min(soonestExpiryMs + 50, 15_000),
      );
    }
  };

  const kickConfirmController = createKickConfirmationController({
    enabled: isHost && !soloMode,
    container: playerList,
    getArmedRow: (playerId) => playerList.querySelector(`[data-lobby-player-id="${playerId}"]`),
    onStateChange: (change) => {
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

    if (soloMode) {
      const calibration = getCountryCalibration(room.settings.country);
      const bots = players.filter((p) => p.isBot);
      if (soloBotsCountHint) {
        soloBotsCountHint.textContent = `${bots.length} / 6 בוטים`;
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
              "aria-label": `הסרת בוט ${bot.nickname}`,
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

    playerCountHeading.textContent = lobbyCopy().playersHeading(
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
          text: lobbyCopy().emptyPlayers,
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
              text: "את/ה",
            }),
          );
        }
        if (player.isHost) {
          badges.push(
            el("span", {
              className:
                "px-2 py-0.5 rounded-full bg-amber-400/20 border border-amber-400/40 text-amber-200 text-[11px] font-bold",
              text: "מארח",
            }),
          );
        }
        if (player.isBot) {
          badges.push(
            el("span", {
              className:
                "px-2 py-0.5 rounded-full bg-violet-500/20 border border-violet-400/40 text-violet-200 text-[11px] font-bold",
              text: "בוט",
            }),
          );
        }
        if (!player.connected && !player.isBot) {
          badges.push(
            el("span", {
              className:
                "px-2 py-0.5 rounded-full bg-rose-500/20 border border-rose-400/40 text-rose-200 text-[11px] font-bold",
              text: "מנותק",
            }),
          );
        }
        if (player.ready && player.connected && !player.isHost && !player.isBot) {
          badges.push(
            el("span", {
              className:
                "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/35 text-emerald-300 text-[11px] font-bold",
              text: "✓ מוכן",
              dataset: { readyBadge: "true" },
            }),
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
                    title: "שינוי אווטאר",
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

        const canEditGuestNickname = isMe && !player.isHost;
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
            guestNickError = "הכינוי חייב להכיל לפחות 2 תווים";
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

        const editNicknameBtn =
          canEditGuestNickname && !isEditingThisRow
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
                el("span", { text: "שנה כינוי" }),
              )
            : null;

        const randomAvatarBtn =
          isMe && editableAvatar
            ? el("button", {
                id: "btn-lobby-avatar-random",
                className: `${isEditingThisRow ? "self-start " : ""}min-h-[44px] min-w-[44px] rounded-xl bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/35 text-lg inline-flex items-center justify-center shrink-0 active:scale-95 transition`,
                text: "🎲",
                attrs: {
                  type: "button",
                  "aria-label": "אווטאר אקראי",
                  title: "אווטאר אקראי",
                },
                on: {
                  click: () => {
                    const next = getRandomAvatar(resolveEditableAvatar(player));
                    callbacks.onUpdateAvatar?.(next);
                    lobbyAvatarPicker?.setValue(next);
                    announcePolite(`אווטאר אקראי: ${describeAvatar(next)}`);
                  },
                },
              })
            : null;

        let guestEditContent: HTMLElement | null = null;
        if (isEditingThisRow) {
          const guestNickErrorEl = el("p", {
            id: "guest-nick-error",
            className: "text-xs font-semibold text-rose-300",
            text: guestNickError ?? "",
            attrs: {
              role: "alert",
              hidden: !guestNickError,
            },
          });

          const guestNickInput = el("input", {
            id: "inp-guest-nick",
            className:
              "namesis-input min-h-[44px] w-36 sm:w-44 max-w-full rounded-xl bg-slate-950/85 border border-amber-400/90 focus:border-amber-400 focus:ring-2 focus:ring-amber-400/30 px-3 text-sm font-bold text-white text-start placeholder:text-slate-400",
            attrs: {
              type: "text",
              lang: getLocale(),
              dir: getLocaleDir(),
              enterkeyhint: "done",
              maxlength: "18",
              "aria-label": lobbyCopy().guestNickAria,
              placeholder: lobbyCopy().guestNickPlaceholder,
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
            text: "שמור",
            attrs: { type: "button" },
            on: { click: commitGuestNickEdit },
          });

          const cancelNickBtn = el("button", {
            id: "btn-cancel-guest-nickname",
            className:
              "min-h-[44px] px-4 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-slate-200 hover:text-white text-xs font-bold inline-flex items-center justify-center transition-colors",
            text: "ביטול",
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
        const kickControls =
          isHost && !player.isHost
            ? createKickPlayerControls({
                player,
                controller: kickConfirmController,
                onKick: (id) => callbacks.onKickPlayer(id),
              })
            : null;

        fragment.appendChild(
          el(
            "li",
            {
              className: isArmed
                ? `flex items-center justify-between gap-2 rounded-2xl border px-3.5 py-2 transition ${KICK_ARMED_ROW_CLASS}`
                : "flex items-center justify-between gap-3 rounded-2xl bg-slate-900/65 border border-slate-700/60 px-3.5 py-2 transition",
              dataset: {
                lobbyPlayerId: player.id,
                ...(isArmed ? { kickArmed: "true" } : {}),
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
                    el("span", {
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
                        text: "להסיר מהחדר?",
                      })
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
              { className: "flex items-center gap-1 shrink-0" },
              !isArmed
                ? el("span", {
                    className: `w-2.5 h-2.5 rounded-full ${player.connected || player.isBot ? "bg-emerald-400" : "bg-rose-400"}`,
                    attrs: {
                      title: player.connected || player.isBot ? "מחובר" : "מנותק",
                      "aria-hidden": "true",
                    },
                  })
                : null,
              !isArmed && (player.connected || player.isBot)
                ? el("span", {
                    className: "sr-only",
                    text: "מחובר",
                  })
                : null,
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
          // Ignore selection restoration errors on unsupported input types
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
        "namesis-input w-full min-h-[44px] rounded-xl bg-slate-950/75 focus:border-amber-400 px-3.5 text-sm font-bold text-white placeholder:text-slate-400",
      placeholder: "הכינוי של המארח",
      initialValue: initialHostNickname,
      onInput: scheduleHostNickChange,
      onBlur: flushHostNickChange,
    });

    hostNickRow = el(
      "div",
      { className: initialRoom.settings.hostPlays ? "space-y-1.5" : "hidden space-y-1.5" },
      el("label", {
        className: "block text-xs font-bold text-slate-300",
        text: "כינוי המארח במשחק",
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
            callbacks.onToggleHostPlays(next, hostNickInput?.value.trim() || "מארח");
          },
        },
      },
      el(
        "span",
        { className: "flex items-center gap-2 text-sm font-bold text-white" },
        icon(Crown, "w-4 h-4 text-amber-300"),
        el("span", { text: lobbyCopy().hostAlsoPlays }),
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
      el("span", { text: lobbyCopy().addBot }),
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
      el("span", { text: lobbyCopy().addThreeBots }),
    );

    hostPlayerTools.append(
      hostPlaysSwitch,
      hostNickRow,
      el("div", { className: "flex items-center gap-2" }, addOneBotBtn, addThreeBotsBtn),
    );
  } else if (soloMode) {
    hostNickInput = createHostNickInput({
      className:
        "w-full min-h-[44px] bg-transparent border-0 p-0 text-sm font-bold text-white focus:outline-none text-end",
      placeholder: "שחקן",
      initialValue: initialHostNickname,
      extraAttrs: {
        name: "soloNickname",
        autocomplete: "nickname",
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
      el("span", { text: "הוסף בוט" }),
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
  let customPoolGuestPreviewBadge: HTMLElement | null = null;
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
  let allowSpectatorsSwitch: HTMLButtonElement | null = null;
  const spectatorSwitchBase =
    "min-h-[44px] px-3.5 rounded-2xl border flex items-center justify-between gap-3 w-full transition";
  const spectatorKnobBase =
    "inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200";
  let playerSettingsSummary: HTMLElement | null = null;
  let guestReadyBtn: HTMLButtonElement | null = null;
  let spectatorClaimHeading: HTMLElement | null = null;
  let spectatorSeatCapacity: HTMLElement | null = null;
  let spectatorClaimNickInput: HTMLInputElement | null = null;
  let spectatorClaimNickError: HTMLElement | null = null;
  let spectatorClaimBtn: HTMLButtonElement | null = null;
  let spectatorClaimBtnIconSlot: HTMLElement | null = null;
  let spectatorClaimBtnLabel: HTMLElement | null = null;
  let isClaimingSeat = false;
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
    }

    if (isLocked) {
      spectatorClaimHeading.textContent = "החדר נעול כרגע";
      spectatorSeatCapacity.textContent = "המארח נעל את ההצטרפות — תוכלו לתפוס מושב כשהחדר ייפתח";
    } else if (isFull) {
      spectatorClaimHeading.textContent = "כל המושבים תפוסים כרגע";
      spectatorSeatCapacity.textContent = `${playerCount}/${MAX_PLAYERS_PER_ROOM} שחקנים בחדר · ממתינים שמושב יתפנה`;
    } else {
      spectatorClaimHeading.textContent = "מושב פנוי! רוצה להצטרף למשחק?";
      const openText = formatHebrewCount(openSeats, "מושב אחד פנוי", "מושבים פנויים");
      spectatorSeatCapacity.textContent = `${playerCount}/${MAX_PLAYERS_PER_ROOM} שחקנים בחדר · ${openText}`;
    }

    const canClaim = !isLocked && !isFull && isReady && !isClaimingSeat;
    spectatorClaimBtn.disabled = !canClaim;
    if (spectatorClaimBtnIconSlot) {
      spectatorClaimBtnIconSlot.replaceChildren(icon(isLocked ? Lock : UserPlus, "w-5 h-5"));
    }
    if (spectatorClaimBtnLabel) {
      spectatorClaimBtnLabel.textContent = isClaimingSeat
        ? "מצטרף למשחק..."
        : isLocked
          ? "החדר נעול"
          : isFull
            ? "החדר מלא"
            : !isReady
              ? "מתחבר לחדר..."
              : "תפוס מושב פנוי";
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
    callbacks.onUpdateSettings({
      constraintMode: "custom",
      customConstraintPool: normalized,
      customConstraintId: normalized[0] ?? "none",
    });
  };

  const syncCustomDrawer = (mode: LobbyConstraintMode, pool?: readonly ConstraintId[]): void => {
    const country = getRoomCountry();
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
      return;
    }

    const totalActiveConstraints = getAllActiveConstraintIds(country).length;
    const normalized = normalizeCustomConstraintPool(pool, country);
    const selectedSet = new Set<ConstraintId>(normalized);

    if (customPoolCountBadge) {
      customPoolCountBadge.textContent = `${normalized.length} מתוך ${totalActiveConstraints} נבחרו`;
    }
    if (customPoolGuestPreviewBadge) {
      customPoolGuestPreviewBadge.textContent = `"${formatCustomModeBadgeText(normalized.length)}"`;
    }
    if (customPoolGuardrail) {
      const showGuardrail = customGuardrailTriggered || normalized.length === 0;
      customPoolGuardrail.hidden = !showGuardrail;
    }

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
      applyCountryTextAttributes(modePreviewBox, country);
    }
    if (modePreviewTier) {
      modePreviewTier.textContent = preset.tierLabel;
      modePreviewTier.className = `inline-flex items-center px-2.5 py-0.5 rounded-full border text-[11px] font-bold shrink-0 ${preset.tierClass}`;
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
      attrs: { role: "group", "aria-label": "מצב משחק" },
    });
    for (const mode of LOBBY_MODE_ORDER) {
      const active = initialMode === mode;
      const btn = el("button", {
        id: `btn-mode-${mode}`,
        className: pillClass(active),
        text: initialPresets[mode].label,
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
      });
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

    modePreviewBox = applyCountryTextAttributes(
      el(
        "div",
        {
          id: "mode-preview-box",
          className:
            "rounded-2xl border border-slate-700/75 bg-slate-900/65 px-3.5 py-2.5 space-y-1.5 text-start",
        },
        el(
          "div",
          { className: "flex items-center justify-between gap-2 flex-wrap" },
          modePreviewTier,
        ),
        modePreviewText,
      ),
      initialCountry,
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
          announcePolite(`נבחרו כל ${ids.length} החוקים`);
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
          announcePolite(`נבחרו ${ids.length} חוקים קלאסיים`);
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
          announcePolite(`נבחרו ${ids.length} חוקים חריפים`);
        },
      },
    });

    customPoolGuardrail = el("p", {
      id: "custom-pool-guardrail",
      className:
        "rounded-xl border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200",
      text: "חובה להשאיר לפחות חוק אחד פעיל במצב מותאם אישית",
      attrs: { hidden: true },
    });

    const buildRuleSection = (
      title: string,
      tier: "classic" | "spicy",
      rules: readonly ConstraintDefinition[],
      country: CountryCode,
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
                  announcePolite("חובה להשאיר לפחות חוק אחד פעיל במצב מותאם אישית");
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

        const labelEl = applyCountryTextAttributes(
          el(
            "label",
            {
              className: customRuleItemClass(tier, false),
              attrs: { for: `custom-rule-${rule.id}` },
            },
            el("span", { className: "min-w-0 flex-1" }, titleEl, descEl),
            checkbox,
          ),
          country,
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
          { className: "w-full p-0 mb-2 text-start", attrs: { dir: "rtl" } },
          el(
            "span",
            { className: "inline-flex items-center gap-1.5" },
            el("span", {
              className: `w-2 h-2 rounded-full ${dotClass}`,
              attrs: { "aria-hidden": "true" },
            }),
            el("span", { className: `text-xs font-bold ${headingClass}`, text: title }),
          ),
        ),
        grid,
      );
    };

    customPoolGuestPreviewBadge = el("span", {
      id: "custom-pool-guest-preview-badge",
      className: "text-amber-300 font-semibold",
    });

    customRuleListContainer = el("div", {
      id: "custom-rule-list-container",
      className: "space-y-4",
      attrs: { dir: initialCountry === "US" ? "ltr" : "rtl" },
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
        customPresetAllBtn.textContent = `הכל (${countryAllActiveIds.length})`;
      }
      if (customPresetClassicBtn) {
        customPresetClassicBtn.textContent = `קלאסי (${countryClassicActiveIds.length})`;
      }
      if (customPresetSpicyBtn) {
        customPresetSpicyBtn.textContent = `חריף 🌶️ (${countrySpicyActiveIds.length})`;
      }

      if (customRuleListContainer) {
        customRuleListContainer.setAttribute("dir", country === "US" ? "ltr" : "rtl");
        customRuleListContainer.replaceChildren(
          buildRuleSection("קלאסי", "classic", countryClassicConstraints, country),
          buildRuleSection("חריף 🌶️", "spicy", countrySpicyConstraints, country),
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
          dir: "rtl",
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
            text: "בחירת חוקים פעילים",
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
      customPoolGuardrail,
      customRuleListContainer,
      el(
        "div",
        {
          id: "custom-pool-guest-preview",
          className: "pt-2.5 border-t border-slate-700/60 text-xs text-slate-400",
        },
        "אורחים יראו בסיכום הלובי: ",
        customPoolGuestPreviewBadge,
      ),
    );
    syncCustomDrawer(initialMode, initialRoom.settings.customConstraintPool);

    const countryGroup = el("div", {
      id: "lobby-country-selector",
      className: soloMode
        ? "grid grid-cols-2 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10"
        : "grid grid-cols-2 gap-2",
      attrs: { role: "group", "aria-label": lobbyCopy().countryLabel },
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
      legend: "מספר סיבובים",
      name: "lobby-rounds",
      value: initialRoom.settings.roundsCount,
      compact: soloMode,
      options: [
        { value: 3, label: "3 (מהיר)" },
        { value: 5, label: "5 (קלאסי)" },
        { value: 7, label: "7 (מרתון)" },
      ],
      onChange: (roundsCount) => callbacks.onUpdateSettings({ roundsCount }),
    });

    timerGroup = createRadioPillGroup<RoundDurationSec>({
      legend: "זמן לסיבוב",
      name: "lobby-timer",
      value: initialRoom.settings.roundDurationSec,
      compact: soloMode,
      options: [
        { value: 20, label: "20 שנ׳" },
        { value: 30, label: "30 שנ׳" },
        { value: 45, label: "45 שנ׳" },
      ],
      onChange: (roundDurationSec) => callbacks.onUpdateSettings({ roundDurationSec }),
    });

    if (!soloMode) {
      resultsAutoAdvanceGroup = createRadioPillGroup<ResultsAutoAdvanceSec>({
        legend: "מעבר אוטומטי בתוצאות",
        name: "lobby-results-auto-advance",
        value: resolveResultsAutoAdvanceSec(initialRoom.settings, { soloMode }),
        columns: 4,
        options: [
          { value: 0, label: "ידני" },
          { value: 10, label: "10 שנ׳" },
          { value: 15, label: "15 שנ׳" },
          { value: 20, label: "20 שנ׳" },
        ],
        onChange: (resultsAutoAdvanceSec) => callbacks.onUpdateSettings({ resultsAutoAdvanceSec }),
      });
    }

    diffGroup = createRadioPillGroup<BotDifficulty>({
      legend: "רמת בוטים",
      name: "lobby-bot-difficulty",
      value: initialRoom.settings.botDifficulty,
      compact: soloMode,
      options: [
        { value: "easy", label: DIFFICULTY_LABELS.easy },
        { value: "medium", label: DIFFICULTY_LABELS.medium },
        { value: "hard", label: DIFFICULTY_LABELS.hard },
      ],
      onChange: (botDifficulty) => callbacks.onUpdateSettings({ botDifficulty }),
    });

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
          el("span", { text: "אפשר צופים" }),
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
          text: lobbyCopy().settingsHeading,
        }),
      ),
      el(
        "div",
        { className: "space-y-2" },
        el("div", {
          className: "text-xs font-bold text-slate-300",
          text: lobbyCopy().gameModeLabel,
        }),
        modeGroup,
        modePreviewBox,
        customRuleDrawer,
      ),
      el(
        "div",
        { className: "space-y-2" },
        el("div", {
          className: "text-xs font-bold text-slate-300",
          text: lobbyCopy().countryLabel,
        }),
        countryGroup,
      ),
      roundsGroup.element,
      timerGroup.element,
      ...(resultsAutoAdvanceGroup ? [resultsAutoAdvanceGroup.element] : []),
      diffGroup.element,
      ...(allowSpectatorsSwitch ? [allowSpectatorsSwitch] : []),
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
        text: "מושב פנוי! רוצה להצטרף למשחק?",
      });

      spectatorSeatCapacity = el("p", {
        id: "spectator-seat-capacity",
        className: "text-xs sm:text-sm font-medium text-slate-300 text-center",
      });

      spectatorClaimNickError = el("p", {
        id: "spectator-claim-nick-error",
        className: "text-xs font-semibold text-rose-300 text-center",
        attrs: { role: "alert", hidden: true },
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

      const spectatorAvatarBtn = el(
        "button",
        {
          id: "btn-spectator-claim-avatar",
          className:
            "w-12 h-12 shrink-0 rounded-full inline-flex items-center justify-center hover:scale-[1.05] active:scale-95 transition",
          attrs: {
            type: "button",
            "aria-label": formatAvatarTriggerLabel(spectatorClaimAvatar, "החלפת אווטאר"),
            title: "לחצו להחלפת אווטאר",
          },
          on: {
            click: () => {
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
              spectatorAvatarBtn.setAttribute(
                "aria-label",
                formatAvatarTriggerLabel(spectatorClaimAvatar, "החלפת אווטאר"),
              );
              announcePolite(`אווטאר נבחר: ${describeAvatar(spectatorClaimAvatar)}`);
            },
          },
        },
        avatarBadgeSlot,
      );

      const triggerClaimSeat = (): void => {
        if (!spectatorClaimNickInput || !spectatorClaimNickError) return;
        const trimmed = spectatorClaimNickInput.value.trim().slice(0, 18);
        if (trimmed.length < 2) {
          spectatorClaimNickError.textContent = "הכינוי חייב להכיל לפחות 2 תווים";
          spectatorClaimNickError.hidden = false;
          setFieldError(spectatorClaimNickInput, "spectator-claim-nick-error", true);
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
          "namesis-input flex-1 min-w-0 h-12 rounded-full bg-slate-950/75 border border-slate-700/80 focus:border-amber-400 focus:ring-2 focus:ring-amber-400/30 px-4 text-base font-bold text-white placeholder:text-slate-400 transition",
        attrs: {
          type: "text",
          lang: "he",
          dir: "rtl",
          enterkeyhint: "done",
          maxlength: "18",
          "aria-label": "כינוי שחקן",
          placeholder: "הכינוי שלך למשחק",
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
              if (spectatorClaimBtn && !spectatorClaimBtn.disabled) {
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
      spectatorClaimBtnLabel = el("span", { text: "תפוס מושב פנוי" });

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
            el("span", { text: "מצב צפייה" }),
          ),
        ),
        el("div", { className: "space-y-1" }, spectatorClaimHeading, spectatorSeatCapacity),
        el(
          "div",
          { id: "spectator-claim-form-row", className: "w-full flex items-center gap-2.5 pt-1" },
          spectatorAvatarBtn,
          spectatorClaimNickInput,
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
        text: "מוכן!",
        attrs: {
          type: "button",
          "aria-pressed": "false",
        },
        on: {
          click: () => {
            const self = localPlayerId ? currentRoom.players[localPlayerId] : undefined;
            const nextReady = !(self?.ready === true);
            callbacks.onToggleReady?.(nextReady);
          },
        },
      });
      settingsCard.append(
        el("h2", {
          className: "text-base font-black text-white text-center",
          text: "מחובר לחדר! ממתינים למארח שיתחיל...",
        }),
        guestReadyBtn,
        playerSettingsSummary,
      );
    }
  }

  // Start CTA (Host only, pinned in sticky bottom bar for both solo and multiplayer hosts)
  const startHelper = el("p", {
    className: "text-xs text-center text-slate-300",
    text: soloMode ? lobbyCopy().needOneBot : lobbyCopy().needTwoPlayers,
  });

  const startBtn = el(
    "button",
    {
      id: "btn-start-game",
      className:
        "flex-1 min-h-[54px] rounded-2xl btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-lg px-6 inline-flex items-center justify-center gap-2.5",
      attrs: { type: "button" },
      on: {
        click: () => {
          flushHostNickChange();
          callbacks.onStartGame();
        },
      },
    },
    icon(Play, "w-5 h-5"),
    el("span", { text: lobbyCopy().startGame }),
  );

  const readyCounterText = el("span", {
    text: "0/0 מוכנים",
    dataset: { readyCounterText: "true" },
  });

  const readyCounterPill = el(
    "div",
    {
      id: "lobby-ready-counter",
      className:
        "hidden inline-flex items-center justify-center gap-2 px-4 min-h-[54px] rounded-full bg-emerald-950/90 border border-emerald-500/40 text-emerald-300 text-sm font-bold whitespace-nowrap shadow-md shrink-0",
      attrs: { role: "status", "aria-live": "polite" },
      dataset: { readyCounter: "true" },
    },
    icon(Check, "w-4 h-4 text-emerald-400 shrink-0"),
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
          text: "משחק יחיד מול בוטים",
        }),
        el("span", {
          className:
            "text-xs font-bold text-indigo-200 bg-indigo-500/15 border border-indigo-400/30 px-2.5 py-0.5 rounded-full shrink-0",
          text: "מצב סולו",
        }),
      ),
      el(
        "div",
        { className: "flex items-center gap-2" },
        soloAvatarControls.toggleBtn,
        el(
          "div",
          {
            className:
              "namesis-input flex-1 min-w-0 flex items-center gap-3 bg-slate-950/75 rounded-2xl px-3.5 min-h-[48px] focus-within:border-amber-400/70 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-amber-400 transition-colors",
          },
          el("label", {
            className: "text-xs font-bold text-slate-300 shrink-0",
            text: "הכינוי שלך",
            attrs: { for: "inp-host-nick" },
          }),
          hostNickInput,
        ),
        soloAvatarControls.randomBtn,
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
            text: "יריבים במשחק",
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
                text: lobbyCopy().switchToPartyTitle,
              }),
              el("div", {
                className: "text-xs text-slate-300 mt-0.5 leading-snug",
                text: lobbyCopy().switchToPartyDesc,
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
      text: lobbyCopy().heading,
    });

    const playersCard = el(
      "section",
      { className: "glass-card rounded-3xl p-5 space-y-3.5" },
      el(
        "div",
        { className: "flex items-center gap-2" },
        icon(Users, "w-5 h-5 text-indigo-300"),
        playerCountHeading,
      ),
      playerList,
      isHost ? blockedPlayersBanner : null,
      isHost ? hostPlayerTools : null,
    );

    const rightColumn = isSpectator
      ? el("div", { className: "space-y-5" }, settingsCard, playersCard)
      : el("div", { className: "space-y-5" }, playersCard, settingsCard);

    main = el(
      "div",
      {
        className: `relative z-10 flex-1 w-full max-w-5xl mx-auto px-4 pt-2 ${isHost ? "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]" : "pb-10"} grid grid-cols-1 lg:grid-cols-12 gap-5 items-start`,
      },
      lobbyHeading,
      el(
        "div",
        { className: isSpectator ? "order-2 lg:order-none lg:col-span-5" : "lg:col-span-5" },
        inviteCard,
      ),
      el(
        "div",
        { className: isSpectator ? "order-1 lg:order-none lg:col-span-7" : "lg:col-span-7" },
        rightColumn,
      ),
      stickyStartBar,
    );
  }

  let lastPlayerListSignature: string | null = null;
  let lastCanStart: boolean | null = null;
  let lastSettingsSummarySignature: string | null = null;
  let prevMembership = new Map<string, { nickname: string; isBot: boolean }>(
    Object.values(initialRoom.players).map((p) => [p.id, { nickname: p.nickname, isBot: p.isBot }]),
  );

  const announceMembershipDelta = (room: RoomState): void => {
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

    if (joined.length === 0 && left.length === 0) return;

    if (soloMode) {
      const botCount = nextPlayers.filter((p) => p.isBot).length;
      const botCountText = formatHebrewCount(botCount, "בוט אחד", "בוטים");
      if (joined.length > 0 && left.length === 0) {
        announcePolite(
          joined.length === 1
            ? `נוסף בוט (${botCountText})`
            : `נוספו ${joined.length} בוטים (${botCountText})`,
        );
      } else if (left.length > 0 && joined.length === 0) {
        announcePolite(
          left.length === 1
            ? `בוט הוסר (${botCountText})`
            : `הוסרו ${left.length} בוטים (${botCountText})`,
        );
      } else {
        announcePolite(`רשימת הבוטים עודכנה (${botCountText})`);
      }
      return;
    }

    const totalCount = nextPlayers.length;
    const totalCountText = formatHebrewCount(totalCount, "שחקן אחד", "שחקנים");
    const singleJoined = joined.length === 1 ? joined[0] : undefined;
    const singleLeft = left.length === 1 ? left[0] : undefined;
    if (singleJoined && left.length === 0) {
      announcePolite(`${singleJoined.nickname} הצטרף/ה לחדר (${totalCountText})`);
    } else if (joined.length > 1 && left.length === 0) {
      announcePolite(`נוספו ${joined.length} שחקנים לחדר (${totalCountText})`);
    } else if (singleLeft && joined.length === 0) {
      announcePolite(`${singleLeft.nickname} עזב/ה את החדר (${totalCountText})`);
    } else if (left.length > 1 && joined.length === 0) {
      announcePolite(`${left.length} שחקנים עזבו את החדר (${totalCountText})`);
    } else {
      announcePolite(`רשימת השחקנים עודכנה (${totalCountText})`);
    }
  };

  const patch = (
    room: RoomState,
    peerStatus: PeerStatus,
    blockedPlayers?: readonly BlockedPlayerInfo[],
  ): void => {
    currentRoom = room;
    if (blockedPlayers !== undefined) {
      currentBlockedPlayers = [...blockedPlayers];
    }
    renderBlockedPlayersBanner();

    if (!soloMode) {
      invitePanel?.update(room.code, currentBaseUrl, Boolean(room.isLocked));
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

    const nextPlayerListSignature = getPlayerListSignature(room);
    if (nextPlayerListSignature !== lastPlayerListSignature) {
      lastPlayerListSignature = nextPlayerListSignature;
      renderPlayerList(room);
    }
    announceMembershipDelta(room);

    if (soloMode && soloAvatarControls) {
      const soloPlayer = Object.values(room.players).find((p) => p.isHost);
      if (soloPlayer) {
        soloAvatarControls.setValue(resolveEditableAvatar(soloPlayer));
      }
    }

    const players = Object.values(room.players);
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

      const roomCountry = getRoomCountry(room);
      const customPoolCount = normalizeCustomConstraintPool(
        room.settings.customConstraintPool,
        roomCountry,
      ).length;
      const hasValidCustomPool = activeMode !== "custom" || customPoolCount > 0;
      const humanGuests = players.filter((p) => !p.isHost && !p.isBot && p.connected);
      const readyGuestsCount = humanGuests.filter((p) => p.ready === true).length;
      const showReadyCounter = !soloMode && humanGuests.length > 0;
      readyCounterPill.hidden = !showReadyCounter;
      readyCounterPill.classList.toggle("hidden", !showReadyCounter);
      if (showReadyCounter) {
        readyCounterText.textContent = `${readyGuestsCount}/${humanGuests.length} מוכנים`;
      }

      const canStart = connectedCount >= 2 && hasValidCustomPool;
      startBtn.disabled = !canStart;
      if (connectedCount < 2) {
        startHelper.textContent = soloMode ? lobbyCopy().needOneBot : lobbyCopy().needTwoPlayers;
      } else if (!hasValidCustomPool) {
        startHelper.textContent = lobbyCopy().needCustomRule;
      }
      startHelper.hidden = canStart;
      const canStartChanged = lastCanStart !== null && canStart !== lastCanStart;
      lastCanStart = canStart;
      if (!startBarResizeObserver && canStartChanged) {
        syncScrollPaddingBottom();
      }
    } else if (playerSettingsSummary) {
      if (guestReadyBtn) {
        const selfPlayer = localPlayerId ? room.players[localPlayerId] : undefined;
        const isReady = Boolean(selfPlayer?.ready);
        guestReadyBtn.setAttribute("aria-pressed", String(isReady));
        guestReadyBtn.textContent = isReady ? "מוכן ✓" : "מוכן!";
        guestReadyBtn.className = isReady
          ? "w-full min-h-[48px] rounded-2xl border border-emerald-400/50 bg-emerald-500/20 hover:bg-emerald-500/25 text-emerald-200 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99] shadow-[0_0_20px_rgba(16,185,129,0.2)]"
          : "w-full min-h-[48px] rounded-2xl border border-emerald-500/35 bg-emerald-950/50 hover:bg-emerald-900/60 text-emerald-100 font-black text-base px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]";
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
      const nextSettingsSummarySignature = `${activeCountry}|${activeMode}|${room.settings.roundsCount}|${room.settings.roundDurationSec}|${autoAdvanceSec}|${customPool.join(",")}`;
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
          `${room.settings.roundsCount} סיבובים`,
          `${room.settings.roundDurationSec} שניות לסיבוב`,
          ...(autoAdvanceSec > 0 ? [`מעבר אוטומטי ${autoAdvanceSec} שנ׳`] : []),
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
                "חוקים פעילים: ",
                createCountryTextSpan(shownRuleLabels.join(" • "), activeCountry, {
                  isolate: true,
                }),
                customRuleLabels.length > 4 ? ` ועוד ${customRuleLabels.length - 4}` : null,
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
          el("span", {
            id: "guest-mode-badge",
            className: `px-3 py-1 rounded-full border text-xs font-bold ${modePreset.guestBadgeClass}`,
            text: guestBadgeText,
            attrs:
              activeMode === "custom" && customRuleLabels.length > 0
                ? { title: customRuleLabels.join(" • ") }
                : undefined,
            dataset: {
              guestModeBadge: "true",
              constraintMode: activeMode,
              ...(activeMode === "custom" ? { customRuleCount: String(customPool.length) } : {}),
            },
          }),
          ...pills.map((label) =>
            el("span", {
              className:
                "px-3 py-1 rounded-full bg-slate-800/80 border border-slate-700 text-xs font-bold text-slate-200",
              text: label,
            }),
          ),
          ...(customSummaryLine ? [customSummaryLine] : []),
        );
      }
    }
  };

  patch(initialRoom, initialPeerStatus);

  return {
    element: main,
    patch,
    resetClaimPending: () => {
      if (!isClaimingSeat) return;
      isClaimingSeat = false;
      syncSpectatorClaimCard(currentRoom, currentPeerStatusForClaim);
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
      clearBlockedRefreshTimer();
      kickConfirmController.dispose();
      invitePanel?.dispose();
    },
  };
}
