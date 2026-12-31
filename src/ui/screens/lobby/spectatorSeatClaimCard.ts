import { Eye, Lock, ShieldCheck, UserPlus } from "lucide";
import { getLocale, getLocaleDir, t } from "@/i18n";
import {
  DEFAULT_PLAYER_AVATAR,
  getFallbackAvatar,
  getOwnRecordValue,
  getRandomAvatar,
  isValidAvatarColor,
  isValidAvatarEmoji,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type PlayerAvatar,
  type RoomState,
} from "@/types";
import { announceAssertive, announcePolite } from "../../announcer";
import {
  createPlayerAvatarBadge,
  describeAvatar,
  formatAvatarTriggerLabel,
} from "../../components/avatarBadge";
import {
  el,
  focusFirstAvailable,
  formatCount,
  icon,
  setDisabledPreservingFocus,
  setFieldError,
} from "../../dom";

interface SpectatorSeatClaimCardOptions {
  initialRoom: RoomState;
  localPlayerId: string | null;
  initialPeerStatus: PeerStatus;
  spectatorAvatar?: PlayerAvatar;
  settingsSummarySlot: HTMLElement;
  onClaimSeat?: (nickname: string, avatar?: PlayerAvatar) => boolean | undefined;
}

interface SpectatorSeatClaimCardHandle {
  element: HTMLElement;
  sync: (room: RoomState, peerStatus: PeerStatus) => void;
  resetClaimPending: () => void;
  dispose: () => void;
}

export function createSpectatorSeatClaimCard(
  options: SpectatorSeatClaimCardOptions,
): SpectatorSeatClaimCardHandle {
  const { initialRoom, localPlayerId, initialPeerStatus, settingsSummarySlot, onClaimSeat } =
    options;

  let currentRoom = initialRoom;
  let currentPeerStatus: PeerStatus = initialPeerStatus;
  let isClaimingSeat = false;
  let lastFocusedClaimControl: HTMLElement | null = null;
  let spectatorClaimAvatar: PlayerAvatar =
    options.spectatorAvatar &&
    isValidAvatarEmoji(options.spectatorAvatar.emoji) &&
    isValidAvatarColor(options.spectatorAvatar.color)
      ? { ...options.spectatorAvatar }
      : localPlayerId
        ? getFallbackAvatar(localPlayerId)
        : { ...DEFAULT_PLAYER_AVATAR };

  const initialSpecNick =
    (localPlayerId ? getOwnRecordValue(initialRoom.spectators, localPlayerId)?.nickname : "") ?? "";

  const spectatorClaimHeading = el("h2", {
    id: "spectator-claim-heading",
    className: "text-lg sm:text-xl font-black text-white text-center leading-snug",
    text: t("lobby.spectator.openHeading"),
    attrs: { tabindex: "-1" },
  });

  const spectatorSeatCapacity = el("p", {
    id: "spectator-seat-capacity",
    className: "text-xs sm:text-sm font-medium text-slate-300 text-center",
  });

  const spectatorClaimNickError = el("p", {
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

  const spectatorAvatarBtn = el(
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
          spectatorAvatarBtn.setAttribute(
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
    if (isClaimingSeat) return;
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
    const result = onClaimSeat?.(trimmed, { ...spectatorClaimAvatar });
    if (result !== false) {
      isClaimingSeat = true;
      sync(currentRoom, currentPeerStatus);
    }
  };

  const spectatorClaimNickInput = el("input", {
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
        if (!spectatorClaimNickError.hidden && spectatorClaimNickInput.value.trim().length >= 2) {
          spectatorClaimNickError.textContent = "";
          spectatorClaimNickError.hidden = true;
          setFieldError(spectatorClaimNickInput, "spectator-claim-nick-error", false);
        }
      },
      keydown: (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          if (!isClaimingSeat && !spectatorClaimBtn.disabled) {
            triggerClaimSeat();
          }
        }
      },
    },
  });

  const spectatorClaimBtnIconSlot = el(
    "span",
    { className: "inline-flex items-center justify-center" },
    icon(UserPlus, "w-5 h-5"),
  );
  const spectatorClaimBtnLabel = el("span", { text: t("lobby.spectator.claimSeat") });

  const spectatorClaimBtn = el(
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

  const spectatorClaimFriendlyNotice = el(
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

  const element = el(
    "section",
    {
      id: "spectator-seat-claim-card",
      className: "glass-card-highlight rounded-3xl p-5 sm:p-6 space-y-4 border-amber-400/35",
    },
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
    el("div", { className: "pt-1" }, settingsSummarySlot),
  );

  const sync = (room: RoomState, peerStatus: PeerStatus): void => {
    currentRoom = room;
    currentPeerStatus = peerStatus;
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
        const claimControls: Array<HTMLButtonElement | HTMLInputElement> = [
          spectatorClaimBtn,
          spectatorClaimNickInput,
          spectatorAvatarBtn,
        ];
        const focusedControl = claimControls.find((ctrl) => active === ctrl);
        if (focusedControl) {
          lastFocusedClaimControl = focusedControl;
        }
      }
    } else {
      spectatorClaimHeading.removeAttribute("aria-busy");
    }
    const friendlyMode = room.settings.friendlyNicknames === true;
    spectatorClaimNickInput.hidden = friendlyMode;
    spectatorClaimFriendlyNotice.hidden = !friendlyMode;
    if (friendlyMode && !spectatorClaimNickError.hidden) {
      spectatorClaimNickError.textContent = "";
      spectatorClaimNickError.hidden = true;
      setFieldError(spectatorClaimNickInput, "spectator-claim-nick-error", false);
    }
    setDisabledPreservingFocus(spectatorClaimBtn, !canClaim, spectatorClaimHeading);
    setDisabledPreservingFocus(
      spectatorClaimNickInput,
      isClaimingSeat || friendlyMode,
      spectatorClaimHeading,
    );
    setDisabledPreservingFocus(spectatorAvatarBtn, isClaimingSeat, spectatorClaimHeading);
    spectatorClaimBtnIconSlot.replaceChildren(icon(isLocked ? Lock : UserPlus, "w-5 h-5"));
    spectatorClaimBtnLabel.textContent = isClaimingSeat
      ? t("lobby.spectator.claiming")
      : isLocked
        ? t("lobby.spectator.roomLocked")
        : isFull
          ? t("lobby.spectator.roomFull")
          : !isReady
            ? t("lobby.peer.initGuest")
            : t("lobby.spectator.claimSeat");
  };

  const resetClaimPending = (): void => {
    if (!isClaimingSeat) return;
    const priorControl = lastFocusedClaimControl;
    const shouldRestoreFocus = Boolean(
      priorControl &&
        typeof document !== "undefined" &&
        document.activeElement === spectatorClaimHeading,
    );
    isClaimingSeat = false;
    lastFocusedClaimControl = null;
    sync(currentRoom, currentPeerStatus);
    if (shouldRestoreFocus) {
      focusFirstAvailable(
        priorControl,
        spectatorClaimBtn,
        spectatorClaimNickInput,
        spectatorClaimHeading,
      );
    }
  };

  return {
    element,
    sync,
    resetClaimPending,
    dispose: () => {
      isClaimingSeat = false;
      lastFocusedClaimControl = null;
    },
  };
}
