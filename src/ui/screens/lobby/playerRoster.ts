import { ArrowLeftRight, Crown, Pencil, Shuffle, Sparkles, Users, X } from "lucide";
import { getCountryCalibration, stripBotSuffix } from "@/engine/calibration";
import { getNextTeamId, getOrderedTeams } from "@/engine/teams";
import { getLocale, getLocaleDir, t, type UiLocale } from "@/i18n";
import { MAX_NICKNAME_REROLLS } from "@/i18n/friendlyNicknames";
import {
  getFallbackAvatar,
  getOwnRecordValue,
  getRandomAvatar,
  isValidAvatarColor,
  isValidAvatarEmoji,
  MAX_PLAYERS_PER_ROOM,
  type PeerStatus,
  type Player,
  type PlayerAvatar,
  type RoomState,
} from "@/types";
import { announceAssertive, announcePolite } from "../../announcer";
import {
  createPlayerAvatarBadge,
  describeAvatar,
  formatAvatarTriggerLabel,
} from "../../components/avatarBadge";
import { getAvatarPickerLoadErrorMessage } from "../../components/avatarControlGroup";
import type { AvatarPickerView } from "../../components/avatarPicker";
import {
  type BlockedPlayerInfo,
  createBlockedPlayersListController,
} from "../../components/blockedPlayersList";
import {
  createKickConfirmationController,
  createKickPlayerControls,
  KICK_ARMED_ROW_CLASS,
} from "../../components/kickPlayerButton";
import { getTeamColorTokens } from "../../components/teamBadge";
import {
  decorativeIcon,
  el,
  icon,
  replaceChildrenPreservingFocus,
  setFieldError,
  transferFocusIfContained,
} from "../../dom";
import { avatarPickerLoader } from "../../loaders/componentLoaders";
import type { ToastOptions } from "../../shell/toastController";

const TRANSFER_ARMED_ROW_CLASS =
  "bg-amber-950/20 border-amber-400/50 shadow-[0_0_16px_rgba(245,158,11,0.12)]";
const HOST_RENAME_ROW_CLASS =
  "bg-slate-800/75 border-indigo-400/50 shadow-[0_0_16px_rgba(99,102,241,0.16)]";

function formatPlayersHeading(count: number, maxPlayers?: number): string {
  return maxPlayers != null
    ? t("lobby.playersHeadingWithMax", { count, max: maxPlayers })
    : t("lobby.playersHeading", { count });
}

function getPlayerListSignature(room: RoomState): string {
  const teamHeader =
    room.settings.teamMode === true
      ? `tm:1:${room.settings.teamCount ?? 2}:${getOrderedTeams(room)
          .map((tm) => `${tm.id}=${tm.name}=${tm.color}`)
          .join(",")}`
      : "tm:0";
  const playerLines = Object.values(room.players)
    .map(
      (p) =>
        `${p.id}|${p.nickname}|${p.teamId ?? ""}|${p.isHost ? 1 : 0}|${p.isBot ? 1 : 0}|${p.avatarEmoji ?? ""}|${p.avatarColor ?? ""}|${p.botEmoji ?? ""}|${p.botTag ?? ""}|${p.connected ? 1 : 0}|${p.ready ? 1 : 0}|${p.nicknameRerollsRemaining ?? ""}|${p.nicknameLockedByHost ? 1 : 0}`,
    )
    .join("\n");
  return `${teamHeader}\n${playerLines}`;
}

export function resolveEditableAvatar(player: Player): PlayerAvatar {
  const fallback = getFallbackAvatar(player.id);
  return {
    emoji: isValidAvatarEmoji(player.avatarEmoji) ? player.avatarEmoji : fallback.emoji,
    color: isValidAvatarColor(player.avatarColor) ? player.avatarColor : fallback.color,
  };
}

interface PlayerRosterOptions {
  initialRoom: RoomState;
  isHost: boolean;
  isSpectator: boolean;
  soloMode: boolean;
  localPlayerId: string | null;
  initialPeerStatus: PeerStatus;
  uiLocale?: UiLocale;
  blockedPlayers?: readonly BlockedPlayerInfo[];
  relayFailoverActive?: boolean;
  hostPlayerTools?: HTMLElement | null;
  getFocusFallbacks: () => Array<HTMLElement | null>;
  onUpdateAvatar?: (avatar: PlayerAvatar) => void;
  onUpdateNickname?: (nickname: string) => void;
  onRerollNickname?: () => void;
  onKickPlayer: (playerId: string) => void;
  onRenamePlayer?: (playerId: string, nickname: string) => void;
  onRerollPlayerNickname?: (playerId: string) => void;
  onAssignPlayerTeam?: (playerId: string, teamId: string) => void;
  onRenameTeam?: (teamId: string, name: string) => void;
  onAutoBalanceTeams?: () => void;
  onTransferHost?: (playerId: string) => void;
  onUnblockPlayer?: (playerId: string) => void;
  onUnblockAllPlayers?: () => void;
  onNotify: (message: string, options?: ToastOptions) => void;
}

interface PlayerRosterHandle {
  playersCard: HTMLElement | null;
  playerList: HTMLUListElement;
  soloBotsCountHint: HTMLElement | null;
  sync: (
    room: RoomState,
    peerStatus: PeerStatus,
    blockedPlayers?: readonly BlockedPlayerInfo[],
    relayFailoverActive?: boolean,
  ) => void;
  dispose: () => void;
}

export function createPlayerRoster(options: PlayerRosterOptions): PlayerRosterHandle {
  const {
    initialRoom,
    isHost,
    isSpectator,
    soloMode,
    localPlayerId,
    initialPeerStatus,
    uiLocale,
    hostPlayerTools,
    getFocusFallbacks,
    onUpdateAvatar,
    onUpdateNickname,
    onRerollNickname,
    onKickPlayer,
    onRenamePlayer,
    onRerollPlayerNickname,
    onAssignPlayerTeam,
    onRenameTeam,
    onAutoBalanceTeams,
    onTransferHost,
    onUnblockPlayer,
    onUnblockAllPlayers,
    onNotify,
  } = options;

  let currentRoom = initialRoom;
  let currentPeerStatus: PeerStatus = initialPeerStatus;
  let disposed = false;
  let relayFailoverActive = Boolean(options.relayFailoverActive);
  let transferArmedPlayerId: string | null = null;
  let hostRenamePlayerId: string | null = null;
  let hostRenameDraft = "";
  let hostRenameError: string | null = null;
  let editingTeamId: string | null = null;
  let teamRenameDraft = "";
  let isLobbyPickerOpen = false;
  let lobbyAvatarPicker: AvatarPickerView | null = null;
  let isEditingGuestNick = false;
  let guestNickDraft = "";
  let guestNickError: string | null = null;
  let lastPlayerListSignature: string | null = null;
  let lastFriendlySelfNickname: string | null =
    initialRoom.settings.friendlyNicknames === true && localPlayerId
      ? (initialRoom.players[localPlayerId]?.nickname ?? null)
      : null;

  const LOBBY_AVATAR_BADGE_BASE_LABEL = t("lobby.avatarChange");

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
    initialBlockedPlayers: options.blockedPlayers ?? [],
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
    onUnblockPlayer,
    onUnblockAllPlayers,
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

  const isTransferEligiblePlayer = (player: Player): boolean =>
    Boolean(
      isHost &&
        !soloMode &&
        relayFailoverActive &&
        onTransferHost &&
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

  const clearHostRenameState = (): void => {
    hostRenamePlayerId = null;
    hostRenameDraft = "";
    hostRenameError = null;
  };

  const isHostRenameEligiblePlayer = (player: Player): boolean =>
    Boolean(
      isHost &&
        !soloMode &&
        currentRoom.phase === "lobby" &&
        (onRenamePlayer || onRerollPlayerNickname) &&
        !player.isHost &&
        !player.isBot &&
        player.connected,
    );

  const armTransferHost = (playerId: string): void => {
    kickConfirmController.reset();
    clearHostRenameState();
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
        clearHostRenameState();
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
    if (hostRenamePlayerId !== null) {
      const target = players.find((p) => p.id === hostRenamePlayerId);
      if (!target || room.phase !== "lobby" || !isHostRenameEligiblePlayer(target)) {
        clearHostRenameState();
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
            on: { click: () => onKickPlayer(bot.id) },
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
        fallbacks: getFocusFallbacks(),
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

    const activeHostRenameInput =
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLInputElement &&
      document.activeElement.id === "inp-host-rename-player"
        ? document.activeElement
        : null;
    const savedHostRenameSelection = activeHostRenameInput
      ? {
          start: activeHostRenameInput.selectionStart,
          end: activeHostRenameInput.selectionEnd,
          direction: activeHostRenameInput.selectionDirection ?? undefined,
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
      const isTeamMode = !soloMode && room.settings.teamMode === true;
      const orderedTeams = isTeamMode ? getOrderedTeams(room) : [];
      if (!isTeamMode || (editingTeamId && !orderedTeams.some((tm) => tm.id === editingTeamId))) {
        editingTeamId = null;
        teamRenameDraft = "";
      }

      const buildPlayerRowNodes = (player: Player): HTMLElement[] => {
        const nodes: HTMLElement[] = [];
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
                    if (onNotify) {
                      onNotify(errMsg);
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
        const canEditGuestNickname =
          isMe &&
          !player.isHost &&
          !friendlyNicknamesActive &&
          player.nicknameLockedByHost !== true;
        const canRerollGuestNickname = isMe && !player.isHost && friendlyNicknamesActive;
        if (isMe && !canEditGuestNickname && isEditingGuestNick) {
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
          onUpdateNickname?.(trimmed);
          renderPlayerList(currentRoom);
          playerList.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.focus();
        };

        const remainingRerolls = Math.max(
          0,
          typeof player.nicknameRerollsRemaining === "number"
            ? player.nicknameRerollsRemaining
            : MAX_NICKNAME_REROLLS,
        );
        const rerollDisabled = remainingRerolls <= 0 || currentPeerStatus !== "ready";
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
                    if (remainingRerolls <= 0 || currentPeerStatus !== "ready") return;
                    onRerollNickname?.();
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
                      onUpdateAvatar?.(next);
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
        const canHostRenamePlayer = isHostRenameEligiblePlayer(player);
        const isHostRenaming = canHostRenamePlayer && hostRenamePlayerId === player.id;

        const startHostRename = (): void => {
          kickConfirmController.reset();
          transferArmedPlayerId = null;
          hostRenamePlayerId = player.id;
          hostRenameDraft = player.nickname;
          hostRenameError = null;
          renderPlayerList(currentRoom);
          const nextInput = playerList.querySelector<HTMLInputElement>("#inp-host-rename-player");
          if (nextInput) {
            nextInput.focus();
            nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
          }
        };

        const cancelHostRename = (): void => {
          clearHostRenameState();
          renderPlayerList(currentRoom);
          playerList
            .querySelector<HTMLButtonElement>(`[data-host-rename-player-id="${player.id}"]`)
            ?.focus();
        };

        const commitHostRename = (): void => {
          const trimmed = hostRenameDraft.trim().slice(0, 18);
          if (trimmed.length < 2) {
            hostRenameError = t("lobby.guestNickMinError");
            announceAssertive(hostRenameError);
            renderPlayerList(currentRoom);
            playerList.querySelector<HTMLInputElement>("#inp-host-rename-player")?.focus();
            return;
          }
          clearHostRenameState();
          onRenamePlayer?.(player.id, trimmed);
          renderPlayerList(currentRoom);
          playerList
            .querySelector<HTMLButtonElement>(`[data-host-rename-player-id="${player.id}"]`)
            ?.focus();
        };

        const applyHostSafeName = (): void => {
          clearHostRenameState();
          onRerollPlayerNickname?.(player.id);
          renderPlayerList(currentRoom);
          playerList
            .querySelector<HTMLButtonElement>(`[data-host-rename-player-id="${player.id}"]`)
            ?.focus();
        };

        let hostRenameContent: HTMLElement | null = null;
        if (isHostRenaming) {
          const hostRenameErrorEl = el("p", {
            id: "host-rename-error",
            className: "text-xs font-semibold text-rose-300",
            text: hostRenameError ?? "",
            attrs: {
              hidden: !hostRenameError,
            },
          });

          const hostRenameInput = el("input", {
            id: "inp-host-rename-player",
            className:
              "namesis-input min-h-[44px] w-full rounded-xl bg-slate-950/90 border border-amber-400/80 ring-2 ring-amber-400/35 focus:border-amber-400 focus:ring-2 focus:ring-amber-400/50 px-3 text-base sm:text-sm font-bold text-white text-start placeholder:text-slate-400",
            attrs: {
              type: "text",
              lang: getLocale(),
              dir: getLocaleDir(),
              enterkeyhint: "done",
              maxlength: "18",
              "aria-label": t("lobby.hostRenameInputAria", { nickname: player.nickname }),
              placeholder: t("lobby.guestNickPlaceholder"),
            },
            dataset: {
              hostRenameInput: "true",
              hostRenameTargetId: player.id,
            },
            on: {
              input: (ev) => {
                const target = ev.currentTarget as HTMLInputElement;
                hostRenameDraft = target.value;
                if (hostRenameError && hostRenameDraft.trim().length >= 2) {
                  hostRenameError = null;
                  hostRenameErrorEl.hidden = true;
                  hostRenameErrorEl.textContent = "";
                  setFieldError(target, "host-rename-error", false);
                }
              },
              keydown: (ev) => {
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  commitHostRename();
                } else if (ev.key === "Escape") {
                  ev.preventDefault();
                  cancelHostRename();
                }
              },
            },
          });
          hostRenameInput.value = hostRenameDraft;
          setFieldError(hostRenameInput, "host-rename-error", Boolean(hostRenameError));

          const safeNameBtn = onRerollPlayerNickname
            ? el(
                "button",
                {
                  className:
                    "min-h-[44px] px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-amber-200 hover:text-amber-100 text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors active:scale-95 whitespace-nowrap",
                  attrs: {
                    type: "button",
                    "aria-label": t("lobby.hostSafeNameAria", { nickname: player.nickname }),
                  },
                  dataset: {
                    hostSafeNameBtn: "true",
                    hostSafeNamePlayerId: player.id,
                  },
                  on: { click: applyHostSafeName },
                },
                icon(Sparkles, "w-3.5 h-3.5 shrink-0"),
                el("span", { text: t("lobby.hostSafeNameBtn") }),
              )
            : null;

          const saveHostRenameBtn = onRenamePlayer
            ? el("button", {
                className:
                  "min-h-[44px] px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold inline-flex items-center justify-center transition-colors active:scale-95 whitespace-nowrap",
                text: t("lobby.save"),
                attrs: { type: "button" },
                dataset: {
                  hostRenameSaveBtn: "true",
                  hostRenameSavePlayerId: player.id,
                },
                on: { click: commitHostRename },
              })
            : null;

          const cancelHostRenameBtn = el("button", {
            className:
              "min-h-[44px] px-4 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-slate-200 hover:text-white text-xs font-bold inline-flex items-center justify-center transition-colors active:scale-95 whitespace-nowrap",
            text: t("lobby.cancel"),
            attrs: { type: "button" },
            dataset: {
              hostRenameCancelBtn: "true",
              hostRenameCancelPlayerId: player.id,
            },
            on: { click: cancelHostRename },
          });

          hostRenameContent = el(
            "div",
            {
              className: "flex flex-col gap-2 min-w-0 flex-1",
              dataset: { hostRenameEditor: "true" },
            },
            hostRenameInput,
            hostRenameErrorEl,
            el(
              "div",
              { className: "flex flex-wrap items-center gap-2" },
              safeNameBtn,
              saveHostRenameBtn,
              cancelHostRenameBtn,
            ),
          );
        }

        const hostRenameBtn =
          canHostRenamePlayer && !isHostRenaming && !isArmed && !isTransferArmed
            ? el(
                "button",
                {
                  className:
                    "min-h-[44px] min-w-[44px] rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-slate-300 hover:text-white inline-flex items-center justify-center transition-colors active:scale-95 shrink-0",
                  attrs: {
                    type: "button",
                    "aria-label": t("lobby.hostRenameAria", { nickname: player.nickname }),
                    title: t("lobby.hostRenameBtn"),
                  },
                  dataset: {
                    hostRenameBtn: "true",
                    hostRenamePlayerId: player.id,
                  },
                  on: { click: startHostRename },
                },
                icon(Pencil, "w-4 h-4"),
              )
            : null;

        const kickControls =
          isHost && !player.isHost && !isTransferArmed && !isHostRenaming
            ? createKickPlayerControls({
                player,
                controller: kickConfirmController,
                onKick: (id) => onKickPlayer(id),
              })
            : null;

        const transferControls =
          canTransferToPlayer && !isArmed && !isHostRenaming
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
                          onTransferHost?.(player.id);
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

        const teamSwitchBtn =
          isTeamMode &&
          isHost &&
          onAssignPlayerTeam &&
          orderedTeams.length >= 2 &&
          !isArmed &&
          !isTransferArmed &&
          !isHostRenaming
            ? el(
                "button",
                {
                  className:
                    "min-h-[36px] px-2.5 rounded-xl bg-slate-800/90 hover:bg-slate-700/90 border border-slate-600/70 text-slate-100 text-xs font-bold inline-flex items-center gap-1 transition shrink-0",
                  attrs: {
                    type: "button",
                    "aria-label": t("lobby.teamSwitchAria", { nickname: player.nickname }),
                  },
                  dataset: {
                    teamSwitchPlayerId: player.id,
                  },
                  on: {
                    click: () => {
                      const nextTeamId = getNextTeamId(room, player.teamId);
                      if (nextTeamId) {
                        onAssignPlayerTeam(player.id, nextTeamId);
                      }
                    },
                  },
                },
                icon(ArrowLeftRight, "w-3.5 h-3.5 shrink-0"),
                el("span", { text: t("lobby.teamSwitch") }),
              )
            : null;

        nodes.push(
          el(
            "li",
            {
              className: isHostRenaming
                ? `flex items-start justify-between gap-3 rounded-2xl border px-3.5 py-3 transition ${HOST_RENAME_ROW_CLASS}`
                : isArmed
                  ? `flex items-center justify-between gap-2 rounded-2xl border px-3.5 py-2 transition ${KICK_ARMED_ROW_CLASS}`
                  : isTransferArmed
                    ? `flex items-center justify-between gap-2 rounded-2xl border px-3.5 py-2 transition ${TRANSFER_ARMED_ROW_CLASS}`
                    : "flex items-center justify-between gap-3 rounded-2xl bg-slate-900/65 border border-slate-700/60 px-3.5 py-2 transition",
              dataset: {
                lobbyPlayerId: player.id,
                ...(isArmed ? { kickArmed: "true" } : {}),
                ...(isTransferArmed ? { transferArmed: "true" } : {}),
                ...(isHostRenaming ? { hostRenaming: "true" } : {}),
              },
            },
            el(
              "div",
              {
                className: `flex ${isEditingThisRow || isHostRenaming ? "items-start" : "items-center"} gap-3 min-w-0 flex-1`,
              },
              avatarNode,
              hostRenameContent ??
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
            isHostRenaming
              ? null
              : el(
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
                  teamSwitchBtn,
                  hostRenameBtn,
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
                onUpdateAvatar?.(next);
              },
              onClose: () => {
                closeLobbyPicker();
              },
            });
          } else if (lobbyAvatarPicker) {
            lobbyAvatarPicker.setValue(currentAvatar);
          }

          if (lobbyAvatarPicker) {
            nodes.push(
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
        return nodes;
      };

      if (isTeamMode && orderedTeams.length > 0) {
        const membersByTeam = new Map<string, Player[]>();
        for (const tm of orderedTeams) {
          membersByTeam.set(tm.id, []);
        }
        const fallbackTeamId = orderedTeams[0]?.id;
        for (const player of players) {
          const bucket =
            (player.teamId ? membersByTeam.get(player.teamId) : undefined) ??
            (fallbackTeamId ? membersByTeam.get(fallbackTeamId) : undefined);
          bucket?.push(player);
        }

        for (const team of orderedTeams) {
          const tokens = getTeamColorTokens(team.color);
          const members = membersByTeam.get(team.id) ?? [];
          const isEditingThisTeam = isHost && editingTeamId === team.id;

          let teamHeaderLeft: HTMLElement;
          if (isEditingThisTeam) {
            const commitTeamRename = (): void => {
              const trimmed = teamRenameDraft.trim().slice(0, 20);
              editingTeamId = null;
              teamRenameDraft = "";
              if (trimmed.length > 0) {
                onRenameTeam?.(team.id, trimmed);
              }
              renderPlayerList(currentRoom);
            };
            const cancelTeamRename = (): void => {
              editingTeamId = null;
              teamRenameDraft = "";
              renderPlayerList(currentRoom);
            };
            const renameInput = el("input", {
              id: `inp-rename-team-${team.id}`,
              className:
                "namesis-input min-h-[36px] flex-1 min-w-0 rounded-xl bg-slate-950/80 border border-white/20 px-2.5 text-sm font-bold text-white",
              attrs: {
                type: "text",
                maxlength: "20",
                "aria-label": t("lobby.teamRenameInputAria"),
              },
              on: {
                input: (ev) => {
                  teamRenameDraft = (ev.currentTarget as HTMLInputElement).value;
                },
                keydown: (ev) => {
                  if (ev.key === "Enter") {
                    ev.preventDefault();
                    commitTeamRename();
                  } else if (ev.key === "Escape") {
                    ev.preventDefault();
                    cancelTeamRename();
                  }
                },
              },
            });
            renameInput.value = teamRenameDraft;
            teamHeaderLeft = el(
              "div",
              { className: "flex items-center gap-1.5 flex-1 min-w-0" },
              el("span", {
                className: `w-2.5 h-2.5 rounded-full shrink-0 ${tokens.dot}`,
                attrs: { "aria-hidden": "true" },
              }),
              renameInput,
              el("button", {
                className:
                  "min-h-[36px] px-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold shrink-0",
                text: t("lobby.save"),
                attrs: { type: "button" },
                on: { click: commitTeamRename },
              }),
              el("button", {
                className:
                  "min-h-[36px] px-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-slate-200 text-xs font-bold shrink-0",
                text: t("lobby.cancel"),
                attrs: { type: "button" },
                on: { click: cancelTeamRename },
              }),
            );
          } else {
            teamHeaderLeft = el(
              "div",
              { className: "flex items-center gap-2 min-w-0" },
              el("span", {
                className: `w-2.5 h-2.5 rounded-full shrink-0 ${tokens.dot}`,
                attrs: { "aria-hidden": "true" },
              }),
              el("bdi", {
                className: `text-sm font-black truncate ${tokens.headerText}`,
                text: team.name,
              }),
              el("span", {
                className:
                  "text-xs font-bold text-slate-300 bg-slate-950/50 border border-white/10 rounded-full px-2 py-0.5 shrink-0",
                text: String(members.length),
              }),
            );
          }

          const renameTeamBtn =
            isHost && onRenameTeam && !isEditingThisTeam
              ? el(
                  "button",
                  {
                    className:
                      "min-h-[36px] min-w-[36px] rounded-xl bg-white/5 hover:bg-white/15 border border-white/10 text-slate-200 inline-flex items-center justify-center transition shrink-0",
                    attrs: {
                      type: "button",
                      "aria-label": t("lobby.teamRenameAria", { name: team.name }),
                      title: t("lobby.teamRenameAria", { name: team.name }),
                    },
                    dataset: { renameTeamId: team.id },
                    on: {
                      click: () => {
                        editingTeamId = team.id;
                        teamRenameDraft = team.name;
                        renderPlayerList(currentRoom);
                        const inputEl = playerList.querySelector<HTMLInputElement>(
                          `#inp-rename-team-${team.id}`,
                        );
                        inputEl?.focus();
                        inputEl?.select();
                      },
                    },
                  },
                  icon(Pencil, "w-3.5 h-3.5"),
                )
              : null;

          const teamMembersList = el("ul", { className: "space-y-2" });
          if (members.length === 0) {
            teamMembersList.appendChild(
              el("li", {
                className:
                  "rounded-xl border border-dashed border-white/15 bg-slate-950/30 px-3 py-2.5 text-center text-xs text-slate-400",
                text: t("lobby.teamEmpty"),
              }),
            );
          } else {
            for (const member of members) {
              for (const node of buildPlayerRowNodes(member)) {
                teamMembersList.appendChild(node);
              }
            }
          }

          fragment.appendChild(
            el(
              "li",
              {
                className: `rounded-2xl border p-3 space-y-2.5 ${tokens.card}`,
                dataset: { teamCardId: team.id, teamColor: team.color },
              },
              el(
                "div",
                { className: "flex items-center justify-between gap-2" },
                teamHeaderLeft,
                renameTeamBtn,
              ),
              teamMembersList,
            ),
          );
        }
      } else {
        for (const player of players) {
          for (const node of buildPlayerRowNodes(player)) {
            fragment.appendChild(node);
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
      fallbacks: [...getFocusFallbacks(), playerCountHeading],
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

    if (savedHostRenameSelection) {
      const restoredHostInput =
        playerList.querySelector<HTMLInputElement>("#inp-host-rename-player");
      if (restoredHostInput && document.activeElement === restoredHostInput) {
        try {
          restoredHostInput.setSelectionRange(
            savedHostRenameSelection.start,
            savedHostRenameSelection.end,
            savedHostRenameSelection.direction,
          );
        } catch {
          // benign-catch: ignore selection restoration errors on unsupported input types
        }
      }
    }
  };

  let autoFailoverPill: HTMLElement | null = null;
  let autoBalanceTeamsBtn: HTMLButtonElement | null = null;
  let playersCard: HTMLElement | null = null;

  if (!soloMode) {
    autoFailoverPill = el(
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

    if (isHost && onAutoBalanceTeams) {
      autoBalanceTeamsBtn = el(
        "button",
        {
          id: "btn-auto-balance-teams",
          className:
            "min-h-[36px] px-3 rounded-xl bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/40 text-indigo-100 text-xs font-bold inline-flex items-center gap-1.5 transition shrink-0",
          attrs: {
            type: "button",
            "aria-label": t("lobby.teamAutoBalanceAria"),
            hidden: initialRoom.settings.teamMode !== true,
          },
          on: {
            click: () => onAutoBalanceTeams(),
          },
        },
        icon(Shuffle, "w-3.5 h-3.5 shrink-0"),
        el("span", { text: t("lobby.teamAutoBalance") }),
      );
    }

    playersCard = el(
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
        el(
          "div",
          { className: "flex items-center gap-2 flex-wrap" },
          autoBalanceTeamsBtn,
          autoFailoverPill,
        ),
      ),
      playerList,
      isHost ? blockedPlayersBanner : null,
      isHost ? (hostPlayerTools ?? null) : null,
    );
  }

  const sync = (
    room: RoomState,
    peerStatus: PeerStatus,
    blockedPlayers?: readonly BlockedPlayerInfo[],
    nextRelayFailoverActive?: boolean,
  ): void => {
    currentRoom = room;
    currentPeerStatus = peerStatus;
    if (nextRelayFailoverActive !== undefined) {
      relayFailoverActive = nextRelayFailoverActive;
      if (autoFailoverPill) {
        autoFailoverPill.hidden = !relayFailoverActive;
      }
    }
    renderBlockedPlayersBanner(blockedPlayers);

    if (autoBalanceTeamsBtn) {
      const showAutoBalance =
        !soloMode && room.settings.teamMode === true && Object.keys(room.players).length >= 2;
      autoBalanceTeamsBtn.hidden = !showAutoBalance;
    }

    const nextPlayerListSignature = `${getPlayerListSignature(room)}|phase:${room.phase}|failover:${relayFailoverActive ? 1 : 0}|fn:${room.settings.friendlyNicknames === true ? 1 : 0}|peer:${peerStatus === "ready" ? 1 : 0}`;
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
  };

  return {
    playersCard,
    playerList,
    soloBotsCountHint,
    sync,
    dispose: () => {
      disposed = true;
      blockedPlayersController.dispose();
      kickConfirmController.dispose();
      transferArmedPlayerId = null;
      clearHostRenameState();
      if (isHost && !soloMode && typeof document !== "undefined") {
        document.removeEventListener("pointerdown", handleTransferDocumentPointerDown);
        document.removeEventListener("keydown", handleTransferDocumentKeyDown);
      }
    },
  };
}
