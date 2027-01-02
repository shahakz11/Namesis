/**
 * Lobby screen mount builder and lobby-phase mutations:
 * settings updates, country switching, custom constraint pool reconciliation,
 * bot relocalization, friendly nicknames, profile updates, and team mutations.
 */

import type { NameDatabase } from "@/engine/database";
import { assignPlayerToTeam, autoBalanceTeams, ensureRoomTeams, renameTeam } from "@/engine/teams";
import { t } from "@/i18n";
import {
  isCuratedFriendlyNickname,
  MAX_NICKNAME_REROLLS,
  pickUniqueFriendlyNickname,
} from "@/i18n/friendlyNicknames";
import { saveHostSettings } from "@/network/storage/hostSettings";
import { saveHomeCountry } from "@/network/storage/preferences";
import { savePlayerAvatar, savePlayerProfile } from "@/network/storage/profile";
import type { loadPlayerSession } from "@/network/storage/sessions";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import {
  type GameCountry,
  type GameSettings,
  getOwnRecordValue,
  isValidAvatarColor,
  isValidAvatarEmoji,
  type PeerStatus,
  type PlayerAvatar,
  type ReactionEmoji,
  type RoomState,
  resolveGameCountry,
  resolveRoundDurationSec,
} from "@/types";
import { announcePolite } from "../announcer";
import { runDeferredModule } from "../lazyLoader";
import { constraintsLoader, roomEngineLoader } from "../loaders/engineLoaders";
import {
  countdownScreenLoader,
  inputScreenLoader,
  lobbyScreenLoader,
} from "../loaders/screenLoaders";
import type { BlockedPlayerInfo } from "../screens/lobby";
import { clearShadowGuess } from "../shadowGuessStore";
import {
  type CreateHostSessionOptions,
  didCoreMatchRulesChange,
  getDefaultHostNickname,
  hostPlayerIdFor,
  type PhaseMountContext,
  type SessionProfileBridge,
  type SessionServices,
  type SessionState,
} from "./types";

interface LobbyScreenMountDeps {
  state: SessionState;
  services: Pick<
    SessionServices,
    | "toastController"
    | "connectivity"
    | "publicBaseUrl"
    | "isDisposed"
    | "getActiveUiLocale"
    | "getOfflinePackReadiness"
  >;
  profile: Pick<
    SessionProfileBridge,
    | "setSelectedHomeCountry"
    | "getPreferredAvatar"
    | "setPreferredAvatar"
    | "setPreferredNickname"
    | "updateUrlCountryParam"
  >;
  database: {
    ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
    getNamesDbLoadErrToast: () => string;
    relocalizeHostBots: (
      country: GameCountry,
      onAsyncApplied: () => void,
      failureStage: "country_relocalize" | "locale_relocalize",
    ) => boolean;
  };
  overlays: {
    getEffectiveRoomPeerStatus: () => PeerStatus;
    handleHostReconnect: () => void;
    sendLocalReaction: (emoji: ReactionEmoji) => void;
  };
  persistence: {
    broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
    patchCurrentPlayerSession: (
      patch: Partial<
        Pick<
          NonNullable<ReturnType<typeof loadPlayerSession>>,
          "avatarEmoji" | "avatarColor" | "nickname"
        >
      >,
    ) => void;
  };
  bots: {
    addBotsToRoom: (count: number) => void;
  };
  moderation: {
    getHideRoomCode: () => boolean;
    getActiveBlockedPlayers: () => BlockedPlayerInfo[];
    unblockPlayerFromRoom: (playerId: string) => boolean;
    unblockAllPlayersFromRoom: () => void;
    toggleRoomLock: () => void;
    toggleHideRoomCode: () => void;
    kickPlayerFromRoom: (playerId: string) => void;
    renamePlayerInRoom?: (playerId: string, nickname: string) => void;
    rerollPlayerNicknameInRoom?: (playerId: string) => void;
    updateInviteModalSpectators: (allowed: boolean) => void;
  };
  rounds: {
    ensureHostPlayer: (targetRoom: RoomState, enabled: boolean, rawNick: string) => void;
    startRound: (targetRound?: number) => void;
  };
  lifecycle: {
    isRelayFailoverActive: () => boolean;
    handleManualHostTransfer: (targetPlayerId: string) => void;
    claimOpenSeat: (nextNickname?: string, nextAvatar?: PlayerAvatar) => boolean;
    createHostSession: (options: CreateHostSessionOptions) => void;
  };
}

export function createLobbyScreenMount(deps: LobbyScreenMountDeps) {
  const {
    state,
    services,
    profile,
    database,
    overlays,
    persistence,
    bots,
    moderation,
    rounds,
    lifecycle,
  } = deps;
  const showToast = services.toastController.showToast;

  const mountLobbyScreen = (ctx: PhaseMountContext): void => {
    clearShadowGuess();
    const mountLobby = (mod: typeof import("../screens/lobby")): void => {
      if (!ctx.isMountCurrent() || !state.room) return;
      const lobbyView = mod.createLobbyScreen(
        state.room,
        state.role,
        state.localPlayerId,
        overlays.getEffectiveRoomPeerStatus(),
        services.publicBaseUrl,
        state.isSoloSession ? state.soloNicknameInputValue : state.hostNickname,
        {
          onUpdateSettings: (patch: Partial<GameSettings>) => {
            if (!state.room || state.role !== "host") return;
            const prevSettings = state.room.settings;
            const prevCountry = resolveGameCountry(prevSettings.country);
            const nextCountry = resolveGameCountry(patch.country ?? prevSettings.country);
            const nextRoundDurationSec = resolveRoundDurationSec(
              patch.roundDurationSec ?? prevSettings.roundDurationSec,
              {
                soloMode: state.isSoloSession,
                dailyChallenge: Boolean(state.activeDailyChallenge),
              },
            );
            state.room.settings = {
              ...prevSettings,
              ...patch,
              country: nextCountry,
              roundDurationSec: nextRoundDurationSec,
            };
            const persistRoomSettings = (settings: GameSettings): void => {
              if (state.activeDailyChallenge) return;
              if (state.isSoloSession) {
                const { hostPlays: _ignoredHostPlays, ...soloPersistableSettings } = settings;
                saveHostSettings(soloPersistableSettings);
              } else {
                saveHostSettings(settings);
              }
            };
            if (nextCountry !== prevCountry) {
              const applyPoolReconciliation = (
                constraintsMod: typeof import("@/engine/constraints"),
                target: RoomState,
              ): void => {
                const { nextPool } = constraintsMod.reconcileCustomConstraintPoolForCountrySwitch(
                  target.settings.customConstraintPool,
                  prevCountry,
                  nextCountry,
                );
                target.settings = {
                  ...target.settings,
                  customConstraintPool: nextPool,
                  customConstraintId: nextPool[0] ?? "none",
                };
              };
              const constraintsMod = constraintsLoader.get();
              if (constraintsMod) {
                applyPoolReconciliation(constraintsMod, state.room);
              } else {
                const targetRoom = state.room;
                const expectedPool = state.room.settings.customConstraintPool;
                void constraintsLoader
                  .load()
                  .then((loadedMod) => {
                    if (
                      services.isDisposed() ||
                      state.room !== targetRoom ||
                      state.role !== "host" ||
                      resolveGameCountry(state.room.settings.country) !== nextCountry ||
                      state.room.settings.customConstraintPool !== expectedPool
                    ) {
                      return;
                    }
                    applyPoolReconciliation(loadedMod, state.room);
                    persistRoomSettings(state.room.settings);
                    persistence.broadcastHostRoom();
                    state.mountedView?.lobby?.patch(
                      state.room,
                      overlays.getEffectiveRoomPeerStatus(),
                    );
                  })
                  .catch(() => {
                    // benign-catch: best-effort async pool reconciliation; startRound retries constraintsLoader.load()
                  });
              }
              database.relocalizeHostBots(
                nextCountry,
                () => {
                  if (state.room) {
                    state.mountedView?.lobby?.patch(
                      state.room,
                      overlays.getEffectiveRoomPeerStatus(),
                    );
                  }
                },
                "country_relocalize",
              );
              profile.setSelectedHomeCountry(nextCountry);
              saveHomeCountry(nextCountry);
              profile.updateUrlCountryParam(nextCountry);
              void database.ensureHostDb(nextCountry).catch((err) => {
                reportDiagnostic("ui.db_preload", err, {
                  failureStage: "country_change",
                  country: nextCountry,
                  errorKind: classifyErrorKind(err),
                });
                if (!services.isDisposed() && state.screen === "room" && state.role === "host") {
                  showToast(database.getNamesDbLoadErrToast());
                }
              });
            }
            if (didCoreMatchRulesChange(prevSettings, state.room.settings)) {
              let resetGuestReadyCount = 0;
              for (const p of Object.values(state.room.players)) {
                if (!p.isHost && !p.isBot && p.connected) {
                  if (p.ready === true) {
                    resetGuestReadyCount += 1;
                  }
                  p.ready = false;
                }
              }
              if (resetGuestReadyCount > 0) {
                lobbyView.showRulesResetNotice?.();
                showToast(t("app.rulesChangedReadyResetHost"));
              }
            }
            if (patch.botDifficulty) {
              for (const p of Object.values(state.room.players)) {
                if (p.isBot) p.botDifficulty = patch.botDifficulty;
              }
            }
            if (patch.allowSpectators !== undefined) {
              moderation.updateInviteModalSpectators(patch.allowSpectators !== false);
              showToast(
                patch.allowSpectators !== false
                  ? t("app.spectatorsEnabled")
                  : t("app.spectatorsDisabled"),
              );
            }
            if (patch.friendlyNicknames !== undefined) {
              const enabled = patch.friendlyNicknames === true;
              if (enabled) {
                const roomLocale = services.getActiveUiLocale();
                const roomEngine = roomEngineLoader.get();
                for (const p of Object.values(state.room.players)) {
                  if (p.isHost || p.isBot) continue;
                  const playerLocale = state.guestUiLocales.get(p.id) ?? roomLocale;
                  if (typeof p.nicknameRerollsRemaining !== "number") {
                    p.nicknameRerollsRemaining = MAX_NICKNAME_REROLLS;
                  }
                  if (!isCuratedFriendlyNickname(p.nickname, playerLocale)) {
                    const candidate = pickUniqueFriendlyNickname(state.room.players, playerLocale, {
                      excludePlayerId: p.id,
                    });
                    p.nickname = roomEngine
                      ? roomEngine.disambiguateNickname(
                          candidate,
                          state.room.players,
                          p.id,
                          playerLocale,
                        )
                      : candidate;
                  }
                }
                if (state.room.spectators) {
                  const specNames: string[] = [];
                  for (const spec of Object.values(state.room.spectators)) {
                    const specLocale = state.guestUiLocales.get(spec.id) ?? roomLocale;
                    if (!isCuratedFriendlyNickname(spec.nickname, specLocale)) {
                      const candidate = pickUniqueFriendlyNickname(state.room.players, specLocale, {
                        excludeNicknames: specNames,
                      });
                      spec.nickname = roomEngine
                        ? roomEngine.disambiguateNickname(
                            candidate,
                            state.room.players,
                            undefined,
                            specLocale,
                          )
                        : candidate;
                    }
                    specNames.push(spec.nickname);
                  }
                }
              }
              const friendlyNotice = enabled
                ? t("app.friendlyNicknamesEnabled")
                : t("app.friendlyNicknamesDisabled");
              showToast(friendlyNotice);
              announcePolite(friendlyNotice);
            }
            if (patch.finalRoundMultiplier !== undefined) {
              showToast(
                patch.finalRoundMultiplier !== false
                  ? t("app.finalRoundMultiplierEnabled")
                  : t("app.finalRoundMultiplierDisabled"),
              );
            }
            if (
              !state.isSoloSession &&
              !state.activeDailyChallenge &&
              (patch.teamMode !== undefined || patch.teamCount !== undefined) &&
              state.room.settings.teamMode === true
            ) {
              ensureRoomTeams(state.room, services.getActiveUiLocale());
            }
            persistRoomSettings(state.room.settings);
            persistence.broadcastHostRoom();
            lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
          },
          onToggleHostPlays: (enabled, nick) => {
            if (!state.room || state.role !== "host") return;
            rounds.ensureHostPlayer(state.room, enabled, nick);
            if (!state.activeDailyChallenge && !state.isSoloSession) {
              saveHostSettings(state.room.settings);
            }
            persistence.broadcastHostRoom();
            lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
          },
          onHostNicknameChange: (nick) => {
            if (!state.room || state.role !== "host") return;
            const trimmed = nick.trim().slice(0, 18);
            if (state.isSoloSession) {
              state.soloNicknameInputValue = nick.slice(0, 18);
              profile.setPreferredNickname(trimmed);
              savePlayerProfile({ nickname: trimmed || null });
              state.hostNickname = trimmed || t("app.defaultPlayerNick");
            } else {
              state.hostNickname = trimmed || getDefaultHostNickname();
            }
            const hId = hostPlayerIdFor(state.room.code);
            const hostPlayer = getOwnRecordValue(state.room.players, hId);
            if (hostPlayer) {
              const roomEngine = roomEngineLoader.get();
              hostPlayer.nickname = roomEngine
                ? roomEngine.disambiguateNickname(
                    state.hostNickname,
                    state.room.players,
                    hId,
                    services.getActiveUiLocale(),
                  )
                : state.hostNickname;
              persistence.broadcastHostRoom();
              lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
            }
          },
          onUpdateAvatar: (nextAvatar) => {
            if (state.room?.phase !== "lobby") return;
            if (!isValidAvatarEmoji(nextAvatar.emoji) || !isValidAvatarColor(nextAvatar.color)) {
              return;
            }
            profile.setPreferredAvatar({ ...nextAvatar });
            savePlayerAvatar(profile.getPreferredAvatar());

            if (state.role === "host") {
              const hId = hostPlayerIdFor(state.room.code);
              const hostPlayer = getOwnRecordValue(state.room.players, hId);
              if (hostPlayer) {
                hostPlayer.avatarEmoji = nextAvatar.emoji;
                hostPlayer.avatarColor = nextAvatar.color;
                persistence.broadcastHostRoom();
                lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
              }
              return;
            }

            if (state.role === "player" && state.localPlayerId && state.clientTransport) {
              state.clientTransport.updateAvatar?.(nextAvatar.emoji, nextAvatar.color);
              const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
              if (selfPlayer) {
                selfPlayer.avatarEmoji = nextAvatar.emoji;
                selfPlayer.avatarColor = nextAvatar.color;
                lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
              }
              persistence.patchCurrentPlayerSession({
                avatarEmoji: nextAvatar.emoji,
                avatarColor: nextAvatar.color,
              });
            }
          },
          onUpdateNickname: (nextNickname) => {
            if (state.room?.phase !== "lobby") return;
            if (state.room.settings.friendlyNicknames === true) return;
            if (state.role !== "player" || !state.localPlayerId || !state.clientTransport) return;
            const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
            if (selfPlayer?.nicknameLockedByHost === true) return;
            const trimmed = nextNickname.trim().slice(0, 18);
            if (trimmed.length < 2) return;
            const sent = state.clientTransport.updateNickname?.(trimmed);
            if (sent === false) return;
            if (selfPlayer) {
              selfPlayer.nickname = trimmed;
              lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
            }
            persistence.patchCurrentPlayerSession({ nickname: trimmed });
          },
          onRerollNickname: () => {
            if (state.room?.phase !== "lobby") return;
            if (state.room.settings.friendlyNicknames !== true) return;
            if (state.role !== "player" || !state.localPlayerId || !state.clientTransport) return;
            const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
            const remaining =
              typeof selfPlayer?.nicknameRerollsRemaining === "number"
                ? selfPlayer.nicknameRerollsRemaining
                : MAX_NICKNAME_REROLLS;
            if (remaining <= 0) return;
            state.clientTransport.rerollNickname?.();
          },
          onToggleReady: (ready) =>
            ctx.toggleLocalPlayerReady("lobby", ready, (nextRoom) =>
              lobbyView.patch(nextRoom, overlays.getEffectiveRoomPeerStatus()),
            ),
          onClaimSeat: (nextNickname, nextAvatar) =>
            lifecycle.claimOpenSeat(nextNickname, nextAvatar),
          onAddBot: (count) => bots.addBotsToRoom(count),
          onAssignPlayerTeam: (playerId, teamId) => {
            if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
            if (assignPlayerToTeam(state.room, playerId, teamId)) {
              persistence.broadcastHostRoom();
              lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
            }
          },
          onRenameTeam: (teamId, name) => {
            if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
            if (renameTeam(state.room, teamId, name)) {
              persistence.broadcastHostRoom();
              lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
            }
          },
          onAutoBalanceTeams: () => {
            if (!state.room || state.role !== "host" || state.room.phase !== "lobby") return;
            ensureRoomTeams(state.room, services.getActiveUiLocale());
            autoBalanceTeams(state.room);
            persistence.broadcastHostRoom();
            lobbyView.patch(state.room, overlays.getEffectiveRoomPeerStatus());
            showToast(t("lobby.teamAutoBalancedToast"));
          },
          onKickPlayer: (pid) => moderation.kickPlayerFromRoom(pid),
          onRenamePlayer: moderation.renamePlayerInRoom
            ? (pid, nickname) => moderation.renamePlayerInRoom?.(pid, nickname)
            : undefined,
          onRerollPlayerNickname: moderation.rerollPlayerNicknameInRoom
            ? (pid) => moderation.rerollPlayerNicknameInRoom?.(pid)
            : undefined,
          onTransferHost: (pid) => lifecycle.handleManualHostTransfer(pid),
          onUnblockPlayer: (pid) => moderation.unblockPlayerFromRoom(pid),
          onUnblockAllPlayers: () => moderation.unblockAllPlayersFromRoom(),
          onToggleRoomLock: () => moderation.toggleRoomLock(),
          onToggleHideRoomCode: () => moderation.toggleHideRoomCode(),
          onStartGame: () => rounds.startRound(),
          onSendReaction: state.isSoloSession
            ? undefined
            : (emoji) => overlays.sendLocalReaction(emoji),
          onNotify: showToast,
          onReconnect: overlays.handleHostReconnect,
          onSwitchToParty: () => {
            if (!state.room) {
              lifecycle.createHostSession({ soloMode: false });
              return;
            }
            lifecycle.createHostSession({
              soloMode: false,
              preserveFromSolo: {
                settings: { ...state.room.settings },
                nickname: state.hostNickname,
              },
            });
          },
        },
        {
          soloMode: state.isSoloSession,
          blockedPlayers:
            state.role === "host" && !state.isSoloSession
              ? moderation.getActiveBlockedPlayers()
              : [],
          spectatorAvatar:
            state.role === "spectator" ? { ...profile.getPreferredAvatar() } : undefined,
          locale: services.getActiveUiLocale(),
          initialPresetName: state.activeLobbyPresetName || undefined,
          relayFailoverActive: lifecycle.isRelayFailoverActive(),
          hideRoomCode: moderation.getHideRoomCode(),
          isOffline: services.connectivity.isOffline(),
          offlinePackReadiness: services.getOfflinePackReadiness?.(),
        },
      );
      ctx.finishRoomMount(
        {
          key: ctx.viewKey,
          screen: "room",
          phase: "lobby",
          round: state.room.round,
          lobby: lobbyView,
        },
        lobbyView.element,
      );
      countdownScreenLoader.prefetch();
      inputScreenLoader.prefetch();
    };

    runDeferredModule(lobbyScreenLoader, mountLobby, ctx.handleScreenLoadError);
  };

  return {
    mountLobbyScreen,
  };
}
