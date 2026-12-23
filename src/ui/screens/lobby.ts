/**
 * Lobby Screen (`room.phase === "lobby"`).
 *
 * Implements targeted in-place DOM patching for:
 * - `#peer-status-badge` (live PeerJS connection indicator — fixes #6 P1-9)
 * - `#player-list` (player roster, bot badges, 44px kick buttons — never blurs inputs!)
 * - Settings summary & Start button state
 * - QR code (bundled `qrcode` library, zero CDN) + localhost warning + Copy/Share Invite Link
 * - Host-Also-Plays toggle + editable host nickname (zero ghost player!)
 * - Collapsible Advanced section (optional CBS CSV/JSON upload + Base URL override)
 */

import {
  AlertTriangle,
  Bot,
  ChevronDown,
  Copy,
  Crown,
  Play,
  Plus,
  QrCode,
  RotateCcw,
  Settings,
  Share2,
  Upload,
  Users,
  Wifi,
  WifiOff,
  X,
} from "lucide";
import QRCode from "qrcode";
import { ROUND_CONSTRAINTS } from "@/engine";
import type {
  AppRole,
  BotDifficulty,
  ConstraintId,
  ConstraintMode,
  GameSettings,
  PeerStatus,
  Player,
  RoomState,
  RoundDurationSec,
  RoundsCount,
} from "@/types";
import {
  buildInviteUrl,
  copyToClipboard,
  el,
  formatNumber,
  icon,
  isLocalOrUnreachableOrigin,
  safeHttpUrl,
} from "../dom";

export interface LobbyCallbacks {
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onToggleHostPlays: (enabled: boolean, nickname: string) => void;
  onHostNicknameChange: (nickname: string) => void;
  onAddBot: (count: number) => void;
  onKickPlayer: (playerId: string) => void;
  onStartGame: () => void;
  onBaseUrlChange: (url: string) => void;
  onUploadCustomDb: (file: File) => void;
  onResetCustomDb: () => void;
  onNotify: (message: string) => void;
}

export interface LobbyView {
  element: HTMLElement;
  patch: (room: RoomState, peerStatus: PeerStatus, dbTotalCount: number) => void;
}

const MODE_LABELS: Readonly<Record<ConstraintMode, string>> = {
  classic: "קלאסי",
  spicy: "חריף 🌶️",
  none: "ללא",
  custom: "מותאם",
};

const DIFFICULTY_LABELS: Readonly<Record<BotDifficulty, string>> = {
  easy: "קל",
  medium: "בינוני",
  hard: "קשוח",
};

function renderPeerBadgeContent(
  badge: HTMLElement,
  status: PeerStatus,
  isHost: boolean,
): void {
  badge.replaceChildren();
  let dotClass = "bg-amber-400 animate-pulse";
  let badgeTone = "border-amber-400/35 bg-amber-500/15 text-amber-200";
  let label = isHost ? "מאתחל חיבור חי לטלפונים..." : "מתחבר לחדר...";
  let IconNode = Wifi;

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
      IconNode = Wifi;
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

  badge.className = `inline-flex items-center gap-2 px-3 py-1.5 rounded-full border text-xs font-bold ${badgeTone}`;
  badge.append(
    el("span", { className: `w-2 h-2 rounded-full shrink-0 ${dotClass}` }),
    icon(IconNode, "w-3.5 h-3.5 shrink-0"),
    el("span", { text: label }),
  );
}

export function createLobbyScreen(
  initialRoom: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  initialPeerStatus: PeerStatus,
  initialBaseUrl: string,
  initialHostNickname: string,
  initialDbTotalCount: number,
  callbacks: LobbyCallbacks,
): LobbyView {
  const isHost = role === "host";
  let currentRoom = initialRoom;
  let currentBaseUrl = initialBaseUrl;
  let lastQrInviteUrl = "";

  // Live Peer Status Pill
  const peerStatusBadge = el("div", {
    id: "peer-status-badge",
    attrs: { role: "status", "aria-live": "polite" },
  });
  renderPeerBadgeContent(peerStatusBadge, initialPeerStatus, isHost);

  // Room Code Display
  const codeText = el("div", {
    id: "lobby-room-code",
    className:
      "text-4xl sm:text-5xl font-black tracking-[0.22em] text-amber-300 select-all leading-none",
    text: initialRoom.code,
    attrs: { dir: "ltr" },
  });

  const copyCodeBtn = el(
    "button",
    {
      className:
        "min-h-[44px] min-w-[44px] px-3 rounded-xl bg-slate-800/80 hover:bg-slate-700 border border-slate-600/70 text-slate-200 inline-flex items-center justify-center gap-1.5 text-xs font-bold transition",
      attrs: { type: "button", "aria-label": "העתקת קוד החדר" },
      on: {
        click: async () => {
          const ok = await copyToClipboard(currentRoom.code);
          callbacks.onNotify(ok ? "קוד החדר הועתק!" : "לא ניתן להעתיק אוטומטית");
        },
      },
    },
    icon(Copy, "w-4 h-4"),
    el("span", { text: "העתק" }),
  );

  // QR Container
  const qrImg = el("img", {
    id: "lobby-qr-img",
    className: "w-[168px] h-[168px] rounded-2xl bg-white p-2 shadow-lg hidden",
    attrs: {
      alt: `קוד QR להצטרפות לחדר ${initialRoom.code}`,
      width: "168",
      height: "168",
    },
  });

  const qrPlaceholder = el(
    "div",
    {
      className:
        "w-[168px] h-[168px] rounded-2xl bg-slate-900/75 border border-dashed border-slate-600/80 flex flex-col items-center justify-center gap-2 text-slate-300 p-3 text-center text-xs",
    },
    icon(QrCode, "w-8 h-8 text-slate-400"),
    el("span", { text: "הזינו כתובת אתר כדי ליצור קוד QR" }),
  );

  const localOriginWarning = el(
    "div",
    {
      id: "qr-local-warning",
      className:
        "hidden rounded-2xl border border-amber-400/40 bg-amber-500/12 px-3.5 py-2.5 text-xs text-amber-100 flex items-start gap-2 text-start leading-relaxed",
      attrs: { role: "note" },
    },
    icon(AlertTriangle, "w-4 h-4 text-amber-300 shrink-0 mt-0.5"),
    el("span", {
      text: "רצים על localhost — טלפונים ברשת לא יוכלו לפתוח קישור זה. פרסמו או הגדירו כתובת ציבורית ב״אפשרויות מתקדמות״, או שחקו בטאבים נוספים / מול בוטים!",
    }),
  );

  const refreshQr = (roomCode: string, baseUrl: string): void => {
    const inviteUrl = buildInviteUrl(baseUrl, roomCode);
    const localWarn = isLocalOrUnreachableOrigin(baseUrl);
    localOriginWarning.classList.toggle("hidden", !localWarn);

    if (!inviteUrl) {
      qrImg.classList.add("hidden");
      qrPlaceholder.classList.remove("hidden");
      lastQrInviteUrl = "";
      return;
    }

    if (inviteUrl === lastQrInviteUrl) return;
    lastQrInviteUrl = inviteUrl;

    qrImg.alt = `קוד QR להצטרפות לחדר ${roomCode}`;
    void QRCode.toDataURL(inviteUrl, {
      width: 168,
      margin: 1,
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then((dataUrl) => {
        if (lastQrInviteUrl !== inviteUrl) return;
        qrImg.src = dataUrl;
        qrImg.classList.remove("hidden");
        qrPlaceholder.classList.add("hidden");
      })
      .catch(() => {
        qrImg.classList.add("hidden");
        qrPlaceholder.classList.remove("hidden");
      });
  };

  // Invite Actions
  const copyLinkBtn = el(
    "button",
    {
      id: "btn-copy-invite",
      className:
        "flex-1 min-h-[44px] rounded-2xl bg-indigo-500/90 hover:bg-indigo-400 text-white font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const link = buildInviteUrl(currentBaseUrl, currentRoom.code);
          if (!link) {
            callbacks.onNotify("הגדירו כתובת אתר תקינה באפשרויות המתקדמות");
            return;
          }
          const ok = await copyToClipboard(link);
          callbacks.onNotify(
            ok ? "הקישור הועתק! שלחו לחברים בוואטסאפ" : "לא ניתן להעתיק אוטומטית",
          );
        },
      },
    },
    icon(Copy, "w-4 h-4"),
    el("span", { text: "העתק קישור להזמנה" }),
  );

  const shareLinkBtn = el(
    "button",
    {
      id: "btn-share-invite",
      className:
        "min-h-[44px] rounded-2xl bg-slate-800/85 hover:bg-slate-700 border border-slate-600/70 text-slate-100 font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: async () => {
          const link = buildInviteUrl(currentBaseUrl, currentRoom.code);
          if (!link) {
            callbacks.onNotify("אין קישור ציבורי לשיתוף כרגע");
            return;
          }
          if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
            try {
              await navigator.share({
                title: `Namesis — הצטרפו לחדר ${currentRoom.code}`,
                text: `בואו לשחק Namesis! קוד חדר: ${currentRoom.code}`,
                url: link,
              });
              return;
            } catch {
              // User cancelled or share failed — fall back to copy
            }
          }
          const ok = await copyToClipboard(link);
          callbacks.onNotify(
            ok ? "הקישור הועתק! שלחו לחברים בוואטסאפ" : "לא ניתן לשתף כרגע",
          );
        },
      },
    },
    icon(Share2, "w-4 h-4"),
    el("span", { text: "שתף" }),
  );

  const inviteCard = el(
    "section",
    {
      className:
        "glass-card-highlight rounded-3xl p-5 sm:p-6 flex flex-col items-center text-center gap-4",
    },
    peerStatusBadge,
    el(
      "div",
      { className: "space-y-1.5" },
      el("div", {
        className: "text-xs font-bold uppercase tracking-wider text-slate-300",
        text: "קוד החדר להצטרפות",
      }),
      el("div", { className: "flex items-center justify-center gap-2.5" }, codeText, copyCodeBtn),
    ),
    el("div", { className: "flex items-center justify-center" }, qrImg, qrPlaceholder),
    localOriginWarning,
    el("div", { className: "w-full flex items-center gap-2.5" }, copyLinkBtn, shareLinkBtn),
  );

  // Players Roster (patched in-place via `#player-list`)
  const playerCountHeading = el("h2", {
    className: "text-lg font-black text-white",
    text: `שחקנים בחדר (${Object.keys(initialRoom.players).length})`,
  });

  const playerList = el("ul", {
    id: "player-list",
    className: "space-y-2",
    attrs: { "aria-live": "polite" },
  });

  const renderPlayerList = (room: RoomState): void => {
    const players: Player[] = Object.values(room.players);
    playerCountHeading.textContent = `שחקנים בחדר (${players.length})`;

    const fragment = document.createDocumentFragment();

    if (players.length === 0) {
      fragment.appendChild(
        el("li", {
          className:
            "rounded-2xl border border-dashed border-slate-700/80 bg-slate-900/40 px-4 py-5 text-center text-sm text-slate-300",
          text: "עדיין אין שחקנים בחדר. סרקו את ה-QR, הפעילו ״המארח גם משחק״ או הוסיפו בוטים!",
        }),
      );
    } else {
      for (const player of players) {
        const isMe = player.id === localPlayerId;
        const avatarText = player.isBot
          ? (player.botEmoji ?? "🤖")
          : player.nickname.trim().slice(0, 1) || "👤";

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
              { className: "flex items-center gap-3 min-w-0" },
              el("span", {
                className:
                  "w-9 h-9 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center text-base font-black text-amber-200 shrink-0",
                text: avatarText,
                attrs: { "aria-hidden": "true" },
              }),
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
                },
              }),
              kickBtn,
            ),
          ),
        );
      }
    }

    playerList.replaceChildren(fragment);
  };

  // Host Controls: Host-Also-Plays Toggle + Bot buttons
  let hostPlaysSwitch: HTMLButtonElement | null = null;
  let hostNickRow: HTMLElement | null = null;
  let hostNickInput: HTMLInputElement | null = null;
  let addOneBotBtn: HTMLButtonElement | null = null;
  let addThreeBotsBtn: HTMLButtonElement | null = null;

  const hostPlayerTools = el("div", { className: "space-y-3 pt-1" });

  if (isHost) {
    hostNickInput = el("input", {
      id: "inp-host-nick",
      className:
        "w-full min-h-[44px] rounded-xl bg-slate-950/75 border border-slate-600/70 focus:border-amber-400 px-3.5 text-sm font-bold text-white placeholder:text-slate-400",
      attrs: {
        type: "text",
        maxlength: "18",
        placeholder: "הכינוי של המארח",
        value: initialHostNickname,
      },
      on: {
        input: () => {
          if (hostNickInput) {
            callbacks.onHostNicknameChange(hostNickInput.value);
          }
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
        "inline-block w-5 h-5 rounded-full bg-white shadow transition-transform",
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
            "w-11 h-6 rounded-full p-0.5 inline-flex items-center transition-colors bg-slate-700",
          dataset: { switchTrack: "true" },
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
      icon(Bot, "w-4 h-4 text-violet-300"),
      el("span", { text: "+ 3 בוטים" }),
    );

    hostPlayerTools.append(
      hostPlaysSwitch,
      hostNickRow,
      el("div", { className: "flex items-center gap-2" }, addOneBotBtn, addThreeBotsBtn),
    );
  }

  // Settings Panel
  const settingsCard = el("section", {
    className: "glass-card rounded-3xl p-5 space-y-4",
  });

  // Track pill button groups for targeted active-state updates
  const roundBtns = new Map<RoundsCount, HTMLButtonElement>();
  const timerBtns = new Map<RoundDurationSec, HTMLButtonElement>();
  const modeBtns = new Map<ConstraintMode, HTMLButtonElement>();
  const diffBtns = new Map<BotDifficulty, HTMLButtonElement>();
  let customConstraintRow: HTMLElement | null = null;
  let customConstraintSelect: HTMLSelectElement | null = null;
  let customDbStatus: HTMLElement | null = null;
  let resetCustomDbBtn: HTMLButtonElement | null = null;
  let playerSettingsSummary: HTMLElement | null = null;

  const pillClass = (active: boolean): string =>
    active
      ? "min-h-[44px] px-3 rounded-xl font-bold text-sm bg-amber-400 text-slate-950 border border-amber-300 shadow transition"
      : "min-h-[44px] px-3 rounded-xl font-bold text-sm bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 transition";

  if (isHost) {
    const roundsGroup = el("div", { className: "grid grid-cols-3 gap-2" });
    ([3, 5, 7] as const).forEach((n) => {
      const label = n === 3 ? "3 (מהיר)" : n === 5 ? "5 (קלאסי)" : "7 (מרתון)";
      const btn = el("button", {
        className: pillClass(initialRoom.settings.roundsCount === n),
        text: label,
        attrs: { type: "button" },
        on: { click: () => callbacks.onUpdateSettings({ roundsCount: n }) },
      });
      roundBtns.set(n, btn);
      roundsGroup.appendChild(btn);
    });

    const timerGroup = el("div", { className: "grid grid-cols-3 gap-2" });
    ([20, 30, 45] as const).forEach((sec) => {
      const btn = el("button", {
        className: pillClass(initialRoom.settings.roundDurationSec === sec),
        text: `${sec} שנ׳`,
        attrs: { type: "button" },
        on: { click: () => callbacks.onUpdateSettings({ roundDurationSec: sec }) },
      });
      timerBtns.set(sec, btn);
      timerGroup.appendChild(btn);
    });

    const modeGroup = el("div", { className: "grid grid-cols-2 sm:grid-cols-4 gap-2" });
    (["classic", "spicy", "none", "custom"] as const).forEach((mode) => {
      const btn = el("button", {
        className: pillClass(initialRoom.settings.constraintMode === mode),
        text: MODE_LABELS[mode],
        attrs: { type: "button" },
        on: { click: () => callbacks.onUpdateSettings({ constraintMode: mode }) },
      });
      modeBtns.set(mode, btn);
      modeGroup.appendChild(btn);
    });

    customConstraintSelect = el(
      "select",
      {
        id: "sel-constraint",
        className:
          "w-full min-h-[44px] rounded-xl bg-slate-950/85 border border-slate-600/80 px-3 text-sm font-bold text-white",
        on: {
          change: () => {
            if (customConstraintSelect) {
              callbacks.onUpdateSettings({
                customConstraintId: customConstraintSelect.value as ConstraintId,
              });
            }
          },
        },
      },
      ...ROUND_CONSTRAINTS.map((c) =>
        el("option", {
          text: `${c.label} — ${c.description}`,
          attrs: {
            value: c.id,
            selected: c.id === initialRoom.settings.customConstraintId,
          },
        }),
      ),
    );

    customConstraintRow = el(
      "div",
      {
        className:
          initialRoom.settings.constraintMode === "custom" ? "space-y-1.5" : "hidden space-y-1.5",
      },
      el("label", {
        className: "block text-xs font-bold text-slate-300",
        text: "אילוץ לסיבוב הראשון",
        attrs: { for: "sel-constraint" },
      }),
      customConstraintSelect,
    );

    const diffGroup = el("div", { className: "grid grid-cols-3 gap-2" });
    (["easy", "medium", "hard"] as const).forEach((diff) => {
      const btn = el("button", {
        className: pillClass(initialRoom.settings.botDifficulty === diff),
        text: DIFFICULTY_LABELS[diff],
        attrs: { type: "button" },
        on: { click: () => callbacks.onUpdateSettings({ botDifficulty: diff }) },
      });
      diffBtns.set(diff, btn);
      diffGroup.appendChild(btn);
    });

    // Collapsible Advanced Accordion (Base URL + CBS CSV/JSON upload)
    const baseUrlInput = el("input", {
      id: "inp-base-url",
      className:
        "w-full min-h-[44px] rounded-xl bg-slate-950/80 border border-slate-600/80 px-3 text-sm text-white placeholder:text-slate-400",
      attrs: {
        type: "url",
        dir: "ltr",
        placeholder: "https://your-namesis-site.com/",
        value: initialBaseUrl,
      },
      on: {
        change: () => {
          const val = baseUrlInput.value.trim();
          if (!val) {
            currentBaseUrl = "";
            callbacks.onBaseUrlChange("");
            refreshQr(currentRoom.code, "");
            return;
          }
          const validated = safeHttpUrl(val);
          if (!validated) {
            callbacks.onNotify("כתובת לא תקינה — חייבת להתחיל ב-https:// או http://");
            return;
          }
          currentBaseUrl = validated;
          baseUrlInput.value = validated;
          callbacks.onBaseUrlChange(validated);
          refreshQr(currentRoom.code, validated);
        },
      },
    });

    const fileInput = el("input", {
      id: "inp-custom-db",
      className: "sr-only",
      attrs: {
        type: "file",
        accept: ".csv,.json,text/csv,application/json",
      },
      on: {
        change: () => {
          const file = fileInput.files?.[0];
          if (file) {
            callbacks.onUploadCustomDb(file);
            fileInput.value = "";
          }
        },
      },
    });

    customDbStatus = el("p", {
      className: "text-xs text-slate-300",
      text: `מאגר פעיל: ${formatNumber(initialDbTotalCount)} שמות ישראליים`,
    });

    resetCustomDbBtn = el(
      "button",
      {
        className:
          "hidden min-h-[44px] px-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 text-xs font-bold text-slate-200 inline-flex items-center gap-1.5",
        attrs: { type: "button" },
        on: { click: () => callbacks.onResetCustomDb() },
      },
      icon(RotateCcw, "w-3.5 h-3.5"),
      el("span", { text: "איפוס מאגר מותאם" }),
    );

    const advancedDetails = el(
      "details",
      {
        className:
          "rounded-2xl bg-slate-900/55 border border-slate-700/60 overflow-hidden group",
      },
      el(
        "summary",
        {
          className:
            "min-h-[44px] px-4 py-2.5 flex items-center justify-between cursor-pointer text-sm font-bold text-slate-200 list-none select-none",
        },
        el("span", { text: "אפשרויות מתקדמות (קישור QR / קובץ למ״ס)" }),
        icon(ChevronDown, "w-4 h-4 text-slate-400 transition-transform group-open:rotate-180"),
      ),
      el(
        "div",
        { className: "px-4 pb-4 pt-2 space-y-4 border-t border-slate-700/50" },
        el(
          "div",
          { className: "space-y-1.5" },
          el("label", {
            className: "block text-xs font-bold text-slate-300",
            text: "כתובת בסיס לקישור ההזמנה ול-QR",
            attrs: { for: "inp-base-url" },
          }),
          baseUrlInput,
        ),
        el(
          "div",
          { className: "space-y-2" },
          el("div", {
            className: "text-xs font-bold text-slate-300",
            text: "העלאת מאגר שמות נוסף (CSV / JSON של הלמ״ס)",
          }),
          customDbStatus,
          el(
            "div",
            { className: "flex items-center gap-2 flex-wrap" },
            el(
              "label",
              {
                className:
                  "min-h-[44px] px-3.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600/70 text-xs font-bold text-slate-100 inline-flex items-center gap-2 cursor-pointer transition",
                attrs: { for: "inp-custom-db" },
              },
              icon(Upload, "w-4 h-4 text-amber-300"),
              el("span", { text: "טעינת קובץ CSV / JSON" }),
            ),
            fileInput,
            resetCustomDbBtn,
          ),
        ),
      ),
    );

    settingsCard.append(
      el(
        "div",
        { className: "flex items-center gap-2" },
        icon(Settings, "w-5 h-5 text-amber-300"),
        el("h2", { className: "text-lg font-black text-white", text: "הגדרות המשחק" }),
      ),
      el(
        "div",
        { className: "space-y-1.5" },
        el("div", { className: "text-xs font-bold text-slate-300", text: "מספר סיבובים" }),
        roundsGroup,
      ),
      el(
        "div",
        { className: "space-y-1.5" },
        el("div", { className: "text-xs font-bold text-slate-300", text: "זמן לסיבוב" }),
        timerGroup,
      ),
      el(
        "div",
        { className: "space-y-1.5" },
        el("div", { className: "text-xs font-bold text-slate-300", text: "סגנון אילוצים" }),
        modeGroup,
      ),
      customConstraintRow,
      el(
        "div",
        { className: "space-y-1.5" },
        el("div", { className: "text-xs font-bold text-slate-300", text: "רמת בוטים" }),
        diffGroup,
      ),
      advancedDetails,
    );
  } else {
    playerSettingsSummary = el("div", {
      className: "flex flex-wrap items-center justify-center gap-2",
    });

    settingsCard.append(
      el("h2", {
        className: "text-base font-black text-white text-center",
        text: "מחובר לחדר! ממתינים למארח שיתחיל...",
      }),
      playerSettingsSummary,
    );
  }

  // Start CTA (Host only)
  const startHelper = el("p", {
    className: "text-xs text-center text-slate-300",
    text: "נדרשים לפחות 2 שחקנים כדי להתחיל",
  });

  const startBtn = el(
    "button",
    {
      id: "btn-start-game",
      className:
        "w-full min-h-[56px] rounded-2xl btn-primary-glow disabled:opacity-45 disabled:pointer-events-none text-white font-black text-lg px-6 inline-flex items-center justify-center gap-2.5",
      attrs: { type: "button" },
      on: { click: () => callbacks.onStartGame() },
    },
    icon(Play, "w-5 h-5"),
    el("span", { text: "התחל משחק!" }),
  );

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

  const rightColumn = el(
    "div",
    { className: "space-y-5" },
    playersCard,
    settingsCard,
    isHost ? el("div", { className: "space-y-2" }, startBtn, startHelper) : null,
  );

  const main = el(
    "main",
    {
      className:
        "relative z-10 flex-1 w-full max-w-5xl mx-auto px-4 pb-10 pt-2 grid grid-cols-1 lg:grid-cols-12 gap-5 items-start",
    },
    el("div", { className: "lg:col-span-5" }, inviteCard),
    el("div", { className: "lg:col-span-7" }, rightColumn),
  );

  const patch = (room: RoomState, peerStatus: PeerStatus, dbTotalCount: number): void => {
    currentRoom = room;

    if (codeText.textContent !== room.code) {
      codeText.textContent = room.code;
    }
    refreshQr(room.code, currentBaseUrl);
    renderPeerBadgeContent(peerStatusBadge, peerStatus, isHost);
    renderPlayerList(room);

    const players = Object.values(room.players);
    const botCount = players.filter((p) => p.isBot).length;
    const connectedCount = players.filter((p) => p.connected || p.isBot).length;

    if (isHost) {
      if (hostPlaysSwitch) {
        const active = room.settings.hostPlays;
        hostPlaysSwitch.setAttribute("aria-checked", String(active));
        hostPlaysSwitch.className = active
          ? "min-h-[44px] px-3.5 rounded-2xl border border-amber-400/50 bg-amber-400/15 flex items-center justify-between gap-3 w-full transition"
          : "min-h-[44px] px-3.5 rounded-2xl border border-slate-700/80 bg-slate-900/65 flex items-center justify-between gap-3 w-full transition";

        const track = hostPlaysSwitch.querySelector<HTMLElement>("[data-switch-track]");
        const knob = track?.firstElementChild as HTMLElement | null;
        if (track && knob) {
          track.className = `w-11 h-6 rounded-full p-0.5 inline-flex items-center transition-colors ${active ? "bg-amber-400 justify-end" : "bg-slate-700 justify-start"}`;
        }
      }

      if (hostNickRow) {
        hostNickRow.classList.toggle("hidden", !room.settings.hostPlays);
      }

      if (addOneBotBtn) addOneBotBtn.disabled = botCount >= 6;
      if (addThreeBotsBtn) addThreeBotsBtn.disabled = botCount >= 6;

      for (const [n, btn] of roundBtns) {
        btn.className = pillClass(room.settings.roundsCount === n);
      }
      for (const [sec, btn] of timerBtns) {
        btn.className = pillClass(room.settings.roundDurationSec === sec);
      }
      for (const [mode, btn] of modeBtns) {
        btn.className = pillClass(room.settings.constraintMode === mode);
      }
      for (const [diff, btn] of diffBtns) {
        btn.className = pillClass(room.settings.botDifficulty === diff);
      }

      if (customConstraintRow) {
        customConstraintRow.classList.toggle("hidden", room.settings.constraintMode !== "custom");
      }
      if (customConstraintSelect && document.activeElement !== customConstraintSelect) {
        customConstraintSelect.value = room.settings.customConstraintId;
      }

      if (customDbStatus) {
        customDbStatus.textContent =
          room.customDbCount > 0
            ? `מאגר פעיל: ${formatNumber(dbTotalCount)} שמות (+${formatNumber(room.customDbCount)} מותאמים)`
            : `מאגר פעיל: ${formatNumber(dbTotalCount)} שמות ישראליים`;
      }
      if (resetCustomDbBtn) {
        resetCustomDbBtn.classList.toggle("hidden", room.customDbCount === 0);
      }

      const canStart = connectedCount >= 2;
      startBtn.disabled = !canStart;
      startHelper.classList.toggle("hidden", canStart);
    } else if (playerSettingsSummary) {
      const pills = [
        `${room.settings.roundsCount} סיבובים`,
        `${room.settings.roundDurationSec} שניות לסיבוב`,
        `אילוצים: ${MODE_LABELS[room.settings.constraintMode]}`,
      ];
      playerSettingsSummary.replaceChildren(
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

  patch(initialRoom, initialPeerStatus, initialDbTotalCount);

  return {
    element: main,
    patch,
  };
}
