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
  ChevronLeft,
  Crown,
  Eye,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Users,
  Wifi,
  WifiOff,
  X,
} from "lucide";
import {
  type AppRole,
  type BotDifficulty,
  type ConstraintMode,
  DEFAULT_PLAYER_AVATAR,
  type GameSettings,
  getFallbackAvatar,
  getRandomAvatar,
  isValidAvatarColor,
  isValidAvatarEmoji,
  type PeerStatus,
  type Player,
  type PlayerAvatar,
  type RoomState,
  type RoundDurationSec,
  type RoundsCount,
} from "@/types";
import { announcePolite } from "../announcer";
import {
  createAvatarBadge,
  createPlayerAvatarBadge,
  updateAvatarBadge,
} from "../components/avatarBadge";
import { type AvatarPickerView, createAvatarPicker } from "../components/avatarPicker";
import { createInvitePanel } from "../components/invitePanel";
import { createRadioPillGroup, type RadioPillGroupView } from "../components/radioPillGroup";
import { createRecoveryActionButton } from "../components/recoveryBanner";
import { el, formatHebrewCount, icon, replaceChildrenPreservingFocus, setFieldError } from "../dom";

export interface LobbyCallbacks {
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onToggleHostPlays: (enabled: boolean, nickname: string) => void;
  onHostNicknameChange: (nickname: string) => void;
  onUpdateAvatar?: (avatar: PlayerAvatar) => void;
  onUpdateNickname?: (nickname: string) => void;
  onAddBot: (count: number) => void;
  onKickPlayer: (playerId: string) => void;
  onToggleRoomLock?: () => void;
  onStartGame: () => void;
  onNotify: (message: string) => void;
  onSwitchToParty?: () => void;
  onReconnect?: () => void;
}

export interface LobbyOptions {
  soloMode?: boolean;
}

export interface LobbyView {
  element: HTMLElement;
  patch: (room: RoomState, peerStatus: PeerStatus) => void;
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

type LobbyConstraintMode = "classic" | "spicy" | "none";

interface LobbyModePreset {
  label: string;
  guestBadge: string;
  tierLabel: string;
  tierClass: string;
  guestBadgeClass: string;
  preview: string;
}

const LOBBY_MODE_ORDER: readonly LobbyConstraintMode[] = ["classic", "spicy", "none"];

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
};

function resolveLobbyMode(mode: ConstraintMode): LobbyConstraintMode {
  if (mode === "spicy" || mode === "none") return mode;
  return "classic";
}

function getPlayerListSignature(room: RoomState): string {
  return Object.values(room.players)
    .map(
      (p) =>
        `${p.id}|${p.nickname}|${p.isHost ? 1 : 0}|${p.isBot ? 1 : 0}|${p.avatarEmoji ?? ""}|${p.avatarColor ?? ""}|${p.botEmoji ?? ""}|${p.botTag ?? ""}|${p.connected ? 1 : 0}`,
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
    case "connecting":
    case "idle":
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

  let isLobbyPickerOpen = false;
  let lobbyAvatarPicker: AvatarPickerView | null = null;
  let isEditingGuestNick = false;
  let guestNickDraft = "";
  let guestNickError: string | null = null;

  const isEditableSelf = (player: Player): boolean =>
    !isSpectator && (player.id === localPlayerId || (isHost && player.isHost));

  const renderPlayerList = (room: RoomState): void => {
    const players: Player[] = Object.values(room.players);

    if (soloMode) {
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
              text: bot.nickname.replace(/\s*\(בוט\)$/, ""),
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

    playerCountHeading.textContent = `שחקנים בחדר (${players.length})`;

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
          text: "עדיין אין שחקנים בחדר. סרקו את ה-QR, הפעילו ״המארח גם משחק״ או הוסיפו בוטים!",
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

        const toggleLobbyPicker = (): void => {
          isLobbyPickerOpen = !isLobbyPickerOpen;
          renderPlayerList(currentRoom);
          if (isLobbyPickerOpen) {
            lobbyAvatarPicker?.focusSelected();
          }
        };

        const avatarBadge = createPlayerAvatarBadge(player, { size: "md" });
        const avatarNode = isMe
          ? el(
              "button",
              {
                id: "btn-lobby-avatar-badge",
                className:
                  "min-h-[44px] min-w-[44px] rounded-xl inline-flex items-center justify-center shrink-0 hover:scale-[1.04] transition",
                attrs: {
                  type: "button",
                  "aria-label": "שינוי אווטאר",
                  "aria-expanded": String(isLobbyPickerOpen),
                  "aria-controls": "lobby-avatar-picker",
                  title: "שינוי אווטאר",
                },
                on: { click: toggleLobbyPicker },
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

        const editAvatarBtn = isMe
          ? el(
              "button",
              {
                id: "btn-toggle-avatar-picker",
                className: `${isEditingThisRow ? "self-start " : ""}min-h-[44px] inline-flex items-center gap-1.5 bg-white/5 hover:bg-white/10 border border-white/15 text-slate-200 hover:text-white text-xs font-bold px-3 rounded-xl transition-colors`,
                attrs: {
                  type: "button",
                  "aria-expanded": String(isLobbyPickerOpen),
                  "aria-controls": "lobby-avatar-picker",
                },
                on: { click: toggleLobbyPicker },
              },
              el("span", { text: "🎲", attrs: { "aria-hidden": "true" } }),
              el("span", { text: "שנה אווטאר" }),
            )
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
              "namesis-input min-h-[44px] w-36 sm:w-44 max-w-full rounded-xl bg-slate-950/85 border border-amber-400/90 focus:border-amber-400 focus:ring-2 focus:ring-amber-400/30 px-3 text-sm font-bold text-white text-right placeholder:text-slate-400",
            attrs: {
              type: "text",
              lang: "he",
              dir: "rtl",
              enterkeyhint: "done",
              maxlength: "18",
              "aria-label": "עריכת כינוי",
              placeholder: "הכינוי שלך",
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
            editAvatarBtn,
          );
        }

        const kickBtn =
          isHost && !player.isHost
            ? el(
                "button",
                {
                  className:
                    "min-h-[44px] min-w-[44px] shrink-0 rounded-xl text-slate-300 hover:text-rose-200 hover:bg-rose-500/20 inline-flex items-center justify-center transition",
                  attrs: {
                    type: "button",
                    "aria-label": `הסרת שחקן ${player.nickname}`,
                  },
                  dataset: { kickBtn: "true" },
                  on: { click: () => callbacks.onKickPlayer(player.id) },
                },
                icon(X, "w-4 h-4"),
              )
            : null;

        fragment.appendChild(
          el(
            "li",
            {
              className:
                "flex items-center justify-between gap-3 rounded-2xl bg-slate-900/65 border border-slate-700/60 px-3.5 py-2",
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
                    editAvatarBtn,
                  ),
                  player.isBot && player.botTag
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
              el("span", {
                className: `w-2.5 h-2.5 rounded-full ${player.connected || player.isBot ? "bg-emerald-400" : "bg-rose-400"}`,
                attrs: {
                  title: player.connected || player.isBot ? "מחובר" : "מנותק",
                  "aria-hidden": "true",
                },
              }),
              player.connected || player.isBot
                ? el("span", {
                    className: "sr-only",
                    text: "מחובר",
                  })
                : null,
              kickBtn,
            ),
          ),
        );

        if (isMe && isLobbyPickerOpen) {
          const currentAvatar = resolveEditableAvatar(player);
          if (!lobbyAvatarPicker) {
            lobbyAvatarPicker = createAvatarPicker({
              id: "lobby-avatar-picker",
              value: currentAvatar,
              onChange: (next) => {
                callbacks.onUpdateAvatar?.(next);
              },
              onClose: () => {
                isLobbyPickerOpen = false;
                renderPlayerList(currentRoom);
                playerList.querySelector<HTMLButtonElement>("#btn-toggle-avatar-picker")?.focus();
              },
            });
          } else {
            lobbyAvatarPicker.setValue(currentAvatar);
          }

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
    hostNickInput = el("input", {
      id: "inp-host-nick",
      className:
        "namesis-input w-full min-h-[44px] rounded-xl bg-slate-950/75 focus:border-amber-400 px-3.5 text-sm font-bold text-white placeholder:text-slate-400",
      attrs: {
        type: "text",
        lang: "he",
        enterkeyhint: "done",
        maxlength: "18",
        placeholder: "הכינוי של המארח",
        value: initialHostNickname,
      },
      on: {
        input: () => {
          if (hostNickInput) {
            scheduleHostNickChange(hostNickInput.value);
          }
        },
        blur: () => {
          flushHostNickChange();
        },
      },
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
        el("span", { text: "המארח גם משחק" }),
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
      el("span", { text: "הוסף בוט" }),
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
      el("span", { text: "3 בוטים" }),
    );

    hostPlayerTools.append(
      hostPlaysSwitch,
      hostNickRow,
      el("div", { className: "flex items-center gap-2" }, addOneBotBtn, addThreeBotsBtn),
    );
  } else if (soloMode) {
    hostNickInput = el("input", {
      id: "inp-host-nick",
      className:
        "w-full min-h-[44px] bg-transparent border-0 p-0 text-sm font-bold text-white focus:outline-none text-end",
      attrs: {
        type: "text",
        lang: "he",
        enterkeyhint: "done",
        name: "soloNickname",
        autocomplete: "nickname",
        maxlength: "18",
        placeholder: "שחקן",
        value: initialHostNickname,
      },
      on: {
        input: () => {
          if (hostNickInput) {
            scheduleHostNickChange(hostNickInput.value);
          }
        },
        blur: () => {
          flushHostNickChange();
        },
      },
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

  // Settings Panel
  const settingsCard = el("section", {
    className: soloMode
      ? "glass-card rounded-3xl p-4 space-y-2.5"
      : "glass-card rounded-3xl p-5 space-y-4",
  });

  // Track pill button and radio groups for targeted active-state updates
  const modeBtns = new Map<LobbyConstraintMode, HTMLButtonElement>();
  let roundsGroup: RadioPillGroupView<RoundsCount> | null = null;
  let timerGroup: RadioPillGroupView<RoundDurationSec> | null = null;
  let diffGroup: RadioPillGroupView<BotDifficulty> | null = null;
  let modePreviewTier: HTMLElement | null = null;
  let modePreviewText: HTMLElement | null = null;
  let allowSpectatorsSwitch: HTMLButtonElement | null = null;
  const spectatorSwitchBase =
    "min-h-[44px] px-3.5 rounded-2xl border flex items-center justify-between gap-3 w-full transition";
  const spectatorKnobBase =
    "inline-block w-5 h-5 rounded-full bg-white shadow transition-transform duration-200";
  let playerSettingsSummary: HTMLElement | null = null;

  const pillClass = (active: boolean): string =>
    soloMode
      ? active
        ? "min-h-[44px] px-2 rounded-xl font-bold text-xs sm:text-sm bg-amber-400 text-slate-950 shadow-sm transition"
        : "min-h-[44px] px-2 rounded-xl font-semibold text-xs sm:text-sm text-slate-300 hover:text-white hover:bg-white/5 transition"
      : active
        ? "min-h-[44px] px-3 rounded-xl font-bold text-sm bg-amber-400 text-slate-950 border border-amber-300 shadow transition"
        : "min-h-[44px] px-3 rounded-xl font-bold text-sm bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 transition";

  const updateModePreview = (mode: LobbyConstraintMode): void => {
    const preset = LOBBY_MODE_PRESETS[mode];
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
    const groupClass = soloMode
      ? "grid grid-cols-3 gap-1 bg-slate-950/75 p-1 rounded-2xl border border-white/10"
      : "grid grid-cols-3 gap-2";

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
        text: LOBBY_MODE_PRESETS[mode].label,
        attrs: {
          type: "button",
          "aria-pressed": String(active),
        },
        dataset: { constraintMode: mode },
        on: { click: () => callbacks.onUpdateSettings({ constraintMode: mode }) },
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
    updateModePreview(initialMode);

    const modePreviewBox = el(
      "div",
      {
        id: "mode-preview-box",
        className:
          "rounded-2xl border border-slate-700/75 bg-slate-900/65 px-3.5 py-2.5 space-y-1.5 text-start",
        attrs: { dir: "rtl" },
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2 flex-wrap" },
        modePreviewTier,
      ),
      modePreviewText,
    );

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
          text: "הגדרות המשחק",
        }),
      ),
      el(
        "div",
        { className: "space-y-2" },
        el("div", { className: "text-xs font-bold text-slate-300", text: "מצב משחק" }),
        modeGroup,
        modePreviewBox,
      ),
      roundsGroup.element,
      timerGroup.element,
      diffGroup.element,
      ...(allowSpectatorsSwitch ? [allowSpectatorsSwitch] : []),
    );
  } else {
    playerSettingsSummary = el("div", {
      className: "flex flex-wrap items-center justify-center gap-2",
    });

    if (isSpectator) {
      settingsCard.append(
        el(
          "div",
          { className: "flex justify-center" },
          el(
            "span",
            {
              className:
                "inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
            },
            icon(Eye, "w-3.5 h-3.5 text-cyan-300"),
            el("span", { text: "מצב צפייה" }),
          ),
        ),
      );
    }

    settingsCard.append(
      el("h2", {
        className: "text-base font-black text-white text-center",
        text: isSpectator
          ? "מחובר לחדר כצופה! ממתינים למארח שיתחיל..."
          : "מחובר לחדר! ממתינים למארח שיתחיל...",
      }),
      playerSettingsSummary,
    );
  }

  // Start CTA (Host only, pinned in sticky bottom bar for both solo and multiplayer hosts)
  const startHelper = el("p", {
    className: "text-xs text-center text-slate-300",
    text: soloMode ? "הוסיפו לפחות בוט אחד כדי להתחיל" : "נדרשים לפחות 2 שחקנים כדי להתחיל",
  });

  const startBtn = el(
    "button",
    {
      id: "btn-start-game",
      className:
        "w-full min-h-[54px] rounded-2xl btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-lg px-6 inline-flex items-center justify-center gap-2.5",
      attrs: { type: "button" },
      on: {
        click: () => {
          flushHostNickChange();
          callbacks.onStartGame();
        },
      },
    },
    icon(Play, "w-5 h-5"),
    el("span", { text: "התחל משחק!" }),
  );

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
          startBtn,
        ),
      )
    : null;

  let disposed = false;
  let startBarResizeObserver: ResizeObserver | null = null;
  let scrollPaddingRafId: number | null = null;

  const syncScrollPaddingBottom = (): void => {
    if (disposed || !stickyStartBar) return;
    const rectHeight = stickyStartBar.getBoundingClientRect().height;
    const barHeight = rectHeight > 0 ? rectHeight : stickyStartBar.offsetHeight;
    if (barHeight > 0) {
      document.documentElement.style.setProperty(
        SCROLL_PADDING_BOTTOM_VAR,
        `${Math.ceil(barHeight) + SCROLL_PADDING_BOTTOM_BUFFER_PX}px`,
      );
    } else {
      document.documentElement.style.setProperty(
        SCROLL_PADDING_BOTTOM_VAR,
        SCROLL_PADDING_BOTTOM_FALLBACK,
      );
    }
  };

  if (stickyStartBar) {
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
  let soloAvatarBadge: HTMLElement | null = null;
  let soloAvatarPicker: AvatarPickerView | null = null;

  if (soloMode) {
    const initialSoloPlayer = Object.values(initialRoom.players).find((p) => p.isHost) ?? null;
    let soloAvatar: PlayerAvatar = initialSoloPlayer
      ? resolveEditableAvatar(initialSoloPlayer)
      : { ...DEFAULT_PLAYER_AVATAR };
    let isSoloPickerOpen = false;

    soloAvatarBadge = createAvatarBadge({
      id: "solo-avatar-preview",
      emoji: soloAvatar.emoji,
      color: soloAvatar.color,
      size: "md",
    });

    const syncSoloAvatar = (next: PlayerAvatar): void => {
      soloAvatar = { ...next };
      if (soloAvatarBadge) {
        updateAvatarBadge(soloAvatarBadge, soloAvatar.emoji, soloAvatar.color, "md");
      }
      soloAvatarPicker?.setValue(soloAvatar);
      callbacks.onUpdateAvatar?.({ ...soloAvatar });
    };

    const setSoloPickerOpen = (open: boolean): void => {
      isSoloPickerOpen = open;
      if (soloAvatarPicker) {
        soloAvatarPicker.element.hidden = !open;
      }
      soloAvatarToggleBtn.setAttribute("aria-expanded", String(open));
    };

    const soloAvatarToggleBtn = el(
      "button",
      {
        id: "btn-solo-avatar-toggle",
        className:
          "min-h-[48px] min-w-[48px] rounded-2xl bg-slate-950/75 hover:bg-slate-900 border border-slate-700/75 hover:border-indigo-400/60 inline-flex items-center justify-center shrink-0 transition",
        attrs: {
          type: "button",
          "aria-label": "בחירת אווטאר וצבע מסגרת",
          "aria-expanded": "false",
          "aria-controls": "solo-avatar-picker",
          title: "שינוי אווטאר",
        },
        on: {
          click: () => {
            setSoloPickerOpen(!isSoloPickerOpen);
          },
        },
      },
      soloAvatarBadge,
    );

    const soloAvatarRandomBtn = el("button", {
      id: "btn-solo-avatar-random",
      className:
        "min-h-[48px] min-w-[48px] rounded-2xl bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/35 text-lg inline-flex items-center justify-center shrink-0 transition",
      text: "🎲",
      attrs: {
        type: "button",
        "aria-label": "אווטאר אקראי",
        title: "אווטאר אקראי",
      },
      on: {
        click: () => {
          syncSoloAvatar(getRandomAvatar(soloAvatar));
        },
      },
    });

    soloAvatarPicker = createAvatarPicker({
      id: "solo-avatar-picker",
      value: soloAvatar,
      onChange: (next) => {
        syncSoloAvatar(next);
      },
      onClose: () => {
        setSoloPickerOpen(false);
        soloAvatarToggleBtn.focus();
      },
    });
    soloAvatarPicker.element.hidden = true;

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
        soloAvatarToggleBtn,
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
        soloAvatarRandomBtn,
      ),
      soloAvatarPicker.element,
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
                text: "פתח חדר מסיבה עם ההגדרות שלך",
              }),
              el("div", {
                className: "text-xs text-slate-300 mt-0.5 leading-snug",
                text: "הכינוי, מצב המשחק וההגדרות יישמרו בחדר החדש",
              }),
            ),
          ),
          icon(
            ChevronLeft,
            "w-5 h-5 text-slate-400 group-hover:text-white transition-colors shrink-0",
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
      text: "לובי המשחק",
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
      isHost ? hostPlayerTools : null,
    );

    const rightColumn = el("div", { className: "space-y-5" }, playersCard, settingsCard);

    main = el(
      "div",
      {
        className: `relative z-10 flex-1 w-full max-w-5xl mx-auto px-4 pt-2 ${isHost ? "pb-[calc(var(--namesis-scroll-padding-bottom,7.5rem)_+_1rem)]" : "pb-10"} grid grid-cols-1 lg:grid-cols-12 gap-5 items-start`,
      },
      lobbyHeading,
      el("div", { className: "lg:col-span-5" }, inviteCard),
      el("div", { className: "lg:col-span-7" }, rightColumn),
      stickyStartBar,
    );
  }

  let lastPlayerListSignature: string | null = null;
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

  const patch = (room: RoomState, peerStatus: PeerStatus): void => {
    currentRoom = room;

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

    if (soloMode && soloAvatarBadge) {
      const soloPlayer = Object.values(room.players).find((p) => p.isHost);
      if (soloPlayer) {
        const resolved = resolveEditableAvatar(soloPlayer);
        updateAvatarBadge(soloAvatarBadge, resolved.emoji, resolved.color, "md");
        soloAvatarPicker?.setValue(resolved);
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
      }
      updateModePreview(activeMode);

      roundsGroup?.setValue(room.settings.roundsCount);
      timerGroup?.setValue(room.settings.roundDurationSec);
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

      const canStart = connectedCount >= 2;
      startBtn.disabled = !canStart;
      startHelper.hidden = canStart;
      syncScrollPaddingBottom();
    } else if (playerSettingsSummary) {
      const modePreset = LOBBY_MODE_PRESETS[activeMode];
      const pills = [
        `${room.settings.roundsCount} סיבובים`,
        `${room.settings.roundDurationSec} שניות לסיבוב`,
      ];
      playerSettingsSummary.replaceChildren(
        el("span", {
          id: "guest-mode-badge",
          className: `px-3 py-1 rounded-full border text-xs font-bold ${modePreset.guestBadgeClass}`,
          text: modePreset.guestBadge,
          dataset: { guestModeBadge: "true", constraintMode: activeMode },
        }),
        ...pills.map((label) =>
          el("span", {
            className:
              "px-3 py-1 rounded-full bg-slate-800/80 border border-slate-700 text-xs font-bold text-slate-200",
            text: label,
          }),
        ),
      );
    }
  };

  patch(initialRoom, initialPeerStatus);

  return {
    element: main,
    patch,
    dispose: () => {
      disposed = true;
      if (scrollPaddingRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollPaddingRafId);
        scrollPaddingRafId = null;
      }
      startBarResizeObserver?.disconnect();
      startBarResizeObserver = null;
      if (stickyStartBar) {
        document.documentElement.style.removeProperty(SCROLL_PADDING_BOTTOM_VAR);
      }
      flushHostNickChange();
      invitePanel?.dispose();
    },
  };
}
