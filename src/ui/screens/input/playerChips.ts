/**
 * Input screen live player submission chips (`#submission-status-chips`)
 * with keyed DOM reconciliation and inline host kick confirmation.
 */

import { Check, Moon } from "lucide";
import { t } from "@/i18n";
import { getOwnRecordValue, type Player, type RoomState } from "@/types";
import { createPlayerAvatarBadge } from "../../components/avatarBadge";
import {
  createKickConfirmationController,
  createKickPlayerControls,
  requiresKickConfirmation,
} from "../../components/kickPlayerButton";
import { getTeamColorTokens } from "../../components/teamBadge";
import {
  createTransferHostConfirmationController,
  createTransferHostControls,
  isTransferEligiblePlayer,
} from "../../components/transferHostButton";
import { el, icon } from "../../dom";
import { mutateContainerPreservingFocus } from "../../domFocus";

function getPlayerChipItemSignature(
  player: Player,
  done: boolean,
  isHostView: boolean,
  confirmingKickPlayerId: string | null,
  canHostTransfer: boolean,
  confirmingTransferPlayerId: string | null,
): string {
  const canKick = isHostView && !player.isHost;
  const isConfirmingKick =
    canKick && requiresKickConfirmation(player) && confirmingKickPlayerId === player.id;
  const canTransfer = canHostTransfer && isTransferEligiblePlayer(player);
  const isConfirmingTransfer = canTransfer && confirmingTransferPlayerId === player.id;
  return `${player.id}|${player.nickname}|${player.teamId ?? ""}|${player.isHost ? 1 : 0}|${player.isBot ? 1 : 0}|${player.avatarEmoji ?? ""}|${player.avatarColor ?? ""}|${player.botEmoji ?? ""}|${player.connected ? 1 : 0}|${player.isAfkBenched ? 1 : 0}|${done ? 1 : 0}|${canKick ? 1 : 0}|${isConfirmingKick ? 1 : 0}|${canTransfer ? 1 : 0}|${isConfirmingTransfer ? 1 : 0}`;
}

function getPlayerChipSignature(
  activePlayers: readonly Player[],
  submittedSet: ReadonlySet<string>,
  isHostView: boolean,
  confirmingKickPlayerId: string | null,
  canHostTransfer: boolean,
  confirmingTransferPlayerId: string | null,
): string {
  return activePlayers
    .map((p) =>
      getPlayerChipItemSignature(
        p,
        submittedSet.has(p.id),
        isHostView,
        confirmingKickPlayerId,
        canHostTransfer,
        confirmingTransferPlayerId,
      ),
    )
    .join("\n");
}

interface PlayerChipsControllerOptions {
  isSoloMode: boolean;
  canHostKick: boolean;
  canHostTransfer?: boolean;
  onKickPlayer: (playerId: string) => void;
  onTransferHost?: (playerId: string) => void;
  getLatestRoom: () => RoomState;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null | undefined>;
}

interface PlayerChipsController {
  chipsGrid: HTMLElement;
  render: (
    room: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
    focusTransferConfirmForId?: string,
    focusTransferTriggerForId?: string,
  ) => void;
  dispose: () => void;
}

export function createPlayerChipsController(
  options: PlayerChipsControllerOptions,
): PlayerChipsController {
  const {
    isSoloMode,
    canHostKick,
    onKickPlayer,
    onTransferHost,
    getLatestRoom,
    getFocusFallbacks,
  } = options;
  const canHostTransfer = Boolean(options.canHostTransfer && onTransferHost);

  const chipsGrid = el("div", {
    id: "submission-status-chips",
    className: "flex flex-wrap items-center justify-center gap-2",
  });

  let lastChipsSignature = "";
  const chipEntries = new Map<string, { node: HTMLElement; signature: string }>();

  const transferConfirmController = createTransferHostConfirmationController({
    enabled: canHostTransfer,
    container: chipsGrid,
    getArmedRow: (playerId) => chipEntries.get(playerId)?.node ?? null,
    onStateChange: (change) => {
      if (change.reason === "arm") {
        kickConfirmController.reset();
      }
      render(
        getLatestRoom(),
        undefined,
        undefined,
        change.focusConfirmForId,
        change.focusTriggerForId,
      );
    },
  });

  const kickConfirmController = createKickConfirmationController({
    enabled: canHostKick,
    container: chipsGrid,
    getArmedRow: (playerId) => chipEntries.get(playerId)?.node ?? null,
    onStateChange: (change) => {
      if (change.reason === "arm") {
        transferConfirmController.reset();
      }
      render(getLatestRoom(), change.focusConfirmForId, change.focusKickForId);
    },
  });

  const buildPlayerChip = (player: Player, done: boolean): HTMLElement => {
    const disconnected = !player.connected && !player.isBot;
    const away = Boolean(player.isAfkBenched) && !done && !disconnected;
    const isConfirmingKick =
      canHostKick && requiresKickConfirmation(player) && kickConfirmController.isArmed(player.id);
    const canTransfer = canHostTransfer && isTransferEligiblePlayer(player);
    const isConfirmingTransfer = canTransfer && transferConfirmController.isArmed(player.id);

    const chipTone = isConfirmingKick
      ? "border-rose-400/70 bg-rose-500/15 text-rose-100"
      : isConfirmingTransfer
        ? "border-amber-400/70 bg-amber-500/15 text-amber-100"
        : done
          ? "border-emerald-400/45 bg-emerald-500/15 text-emerald-100"
          : disconnected
            ? "border-rose-400/40 bg-rose-500/10 text-rose-200"
            : away
              ? "border-slate-600/50 bg-slate-800/45 text-slate-400"
              : "border-slate-700/80 bg-slate-900/70 text-slate-200";

    const transferMidRoundBtn =
      canTransfer && !isConfirmingKick && onTransferHost
        ? createTransferHostControls({
            player,
            controller: transferConfirmController,
            onTransferHost,
            variant: "compact",
            buttonExtraClassName: "-my-2 -me-1",
            armedGroupExtraClassName: "-my-2 -me-1",
          })
        : null;

    const kickMidRoundBtn =
      canHostKick && !player.isHost && !isConfirmingTransfer
        ? createKickPlayerControls({
            player,
            controller: kickConfirmController,
            onKick: (id) => onKickPlayer(id),
            buttonExtraClassName: "-my-2 -me-2",
            armedGroupExtraClassName: "-my-2 -me-1",
            title: t("input.kickPlayerTitle"),
            disconnectedAriaLabel: t("input.kickDisconnectedAria", { nickname: player.nickname }),
            disconnectedTitle: t("input.kickDisconnectedTitle"),
            disconnectedExtraClassName: "-my-2 -me-2",
          })
        : null;

    const latestRoom = getLatestRoom();
    const playerTeam =
      latestRoom.settings.teamMode === true && player.teamId
        ? getOwnRecordValue(latestRoom.teams, player.teamId)
        : undefined;
    const teamDot = playerTeam
      ? el("span", {
          className: `w-2 h-2 rounded-full shrink-0 ${getTeamColorTokens(playerTeam.color).dot}`,
          attrs: { title: playerTeam.name, "aria-hidden": "true" },
        })
      : null;

    return el(
      "div",
      {
        className: `inline-flex items-center gap-2 px-3 py-1.5 rounded-2xl border text-sm font-bold ${chipTone}`,
        dataset: {
          playerChipId: player.id,
          ...(away ? { playerAway: "true" } : {}),
          ...(isConfirmingTransfer ? { transferArmed: "true" } : {}),
        },
      },
      teamDot,
      createPlayerAvatarBadge(player, { size: "xs" }),
      done
        ? icon(Check, "w-4 h-4 text-emerald-300 shrink-0")
        : away
          ? icon(Moon, "w-3.5 h-3.5 text-amber-300/75 shrink-0")
          : el("span", {
              className: `w-2 h-2 rounded-full shrink-0 ${disconnected ? "bg-rose-400" : "bg-amber-400 animate-pulse"}`,
              attrs: { "aria-hidden": "true" },
            }),
      el("span", {
        className: "truncate max-w-[140px]",
        text: player.nickname,
      }),
      done || disconnected || away
        ? el("span", {
            className: "text-xs opacity-80",
            text: done
              ? t("input.statusSubmitted")
              : disconnected
                ? t("input.statusDisconnected")
                : t("input.statusAway"),
          })
        : el(
            "span",
            { className: "text-xs opacity-80" },
            el("span", {
              attrs: { "aria-hidden": "true" },
              text: "...",
            }),
            el("span", {
              className: "sr-only",
              text: t("input.statusWaitingSr"),
            }),
          ),
      transferMidRoundBtn,
      kickMidRoundBtn,
    );
  };

  const render = (
    room: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
    focusTransferConfirmForId?: string,
    focusTransferTriggerForId?: string,
  ): void => {
    const activePlayers: Player[] = Object.values(room.players).filter((p) => !p.joinedMidRound);
    const displayPlayers = isSoloMode ? activePlayers.filter((p) => p.isBot) : activePlayers;
    const submittedSet = new Set(room.submittedPlayerIds);

    kickConfirmController.reconcile(displayPlayers);
    transferConfirmController.reconcile(displayPlayers);
    const armedKickPlayerId = kickConfirmController.getArmedPlayerId();
    const armedTransferPlayerId = transferConfirmController.getArmedPlayerId();

    const nextChipsSignature = getPlayerChipSignature(
      displayPlayers,
      submittedSet,
      canHostKick,
      armedKickPlayerId,
      canHostTransfer,
      armedTransferPlayerId,
    );
    if (nextChipsSignature !== lastChipsSignature) {
      lastChipsSignature = nextChipsSignature;

      mutateContainerPreservingFocus(
        chipsGrid,
        () => {
          if (chipEntries.size === 0 && displayPlayers.length > 0) {
            const frag = document.createDocumentFragment();
            for (const player of displayPlayers) {
              const done = submittedSet.has(player.id);
              const itemSig = getPlayerChipItemSignature(
                player,
                done,
                canHostKick,
                armedKickPlayerId,
                canHostTransfer,
                armedTransferPlayerId,
              );
              const node = buildPlayerChip(player, done);
              chipEntries.set(player.id, { node, signature: itemSig });
              frag.appendChild(node);
            }
            chipsGrid.appendChild(frag);
          } else {
            const displayIds = new Set(displayPlayers.map((p) => p.id));
            for (const [id, entry] of chipEntries) {
              if (!displayIds.has(id)) {
                entry.node.remove();
                chipEntries.delete(id);
              }
            }

            for (let i = 0; i < displayPlayers.length; i += 1) {
              const player = displayPlayers[i];
              if (!player) continue;
              const done = submittedSet.has(player.id);
              const itemSig = getPlayerChipItemSignature(
                player,
                done,
                canHostKick,
                armedKickPlayerId,
                canHostTransfer,
                armedTransferPlayerId,
              );
              const existing = chipEntries.get(player.id);

              if (!existing) {
                const node = buildPlayerChip(player, done);
                chipEntries.set(player.id, { node, signature: itemSig });
                chipsGrid.insertBefore(node, chipsGrid.children[i] ?? null);
              } else if (existing.signature !== itemSig) {
                const node = buildPlayerChip(player, done);
                existing.node.replaceWith(node);
                existing.node = node;
                existing.signature = itemSig;
                if (chipsGrid.children[i] !== node) {
                  chipsGrid.insertBefore(node, chipsGrid.children[i] ?? null);
                }
              } else if (chipsGrid.children[i] !== existing.node) {
                chipsGrid.insertBefore(existing.node, chipsGrid.children[i] ?? null);
              }
            }
          }
        },
        {
          itemSelector: 'button[data-kick-btn="true"], button[data-transfer-host-btn="true"]',
          fallbacks: getFocusFallbacks(),
        },
      );
    }

    kickConfirmController.applyFocus(chipsGrid, focusConfirmForId, focusKickForId);
    transferConfirmController.applyFocus(
      chipsGrid,
      focusTransferConfirmForId,
      focusTransferTriggerForId,
    );
  };

  return {
    chipsGrid,
    render,
    dispose: () => {
      kickConfirmController.dispose();
      transferConfirmController.dispose();
    },
  };
}
