/**
 * Deferred English (`en`) strings — meta domain sub-catalog.
 */

import type { deferredMetaHe } from "./metaHe";

export const deferredMetaEn = {
  // In-room app controller toasts & host join/claim errors
  "app.defaultKickedLabel": "Player",
  "app.minPlayersToStart": "At least 2 players are required to start",
  "app.customRuleRequired": "Select at least one rule in custom mode",
  "app.readyNewGameSolo": "Ready for a new game!",
  "app.readyNewGameParty": "Room is ready for a new game!",
  "app.readySendFailed": "Couldn't update ready status while reconnecting — try again in a moment",
  "app.rulesChangedReadyResetHost": "Match rules updated — guests need to ready up again",
  "app.rulesChangedReadyResetGuest": "Host updated the match rules — tap Ready again to confirm",
  "app.roomFullMax": "Room is full (max {max} players)",
  "app.maxBotsSolo": "You reached the maximum number of bots in this game (6)",
  "app.maxBotsParty": "Reached the maximum number of bots in the room (6)",
  "app.playerUnblocked": "{name} was unblocked and can rejoin",
  "app.singleBlockCleared": "Temporary block cleared — player can rejoin",
  "app.allBlocksCleared": "All {count} temporary blocks cleared — players can rejoin",
  "app.roomLockedToast": "Room locked for new joins",
  "app.roomUnlockedWithBlocks": "Room unlocked for new joins and all temporary blocks cleared",
  "app.roomUnlockedToast": "Room unlocked for new joins",
  "app.spectatorsEnabled": "Spectator mode enabled for room",
  "app.spectatorsDisabled": "Spectator mode disabled for room",
  "app.friendlyNicknamesEnabled": "Friendly Nicknames enabled",
  "app.friendlyNicknamesDisabled": "Friendly Nicknames disabled",
  "app.finalRoundMultiplierEnabled": "Final Round 2× points enabled",
  "app.finalRoundMultiplierDisabled": "Final Round 2× points disabled",
  "app.playerRemovedGame": "{name} was removed from the game",
  "app.playerRemovedRoom": "{name} was removed from the room",
  "app.playerRemovedBlocked": "{name} was removed from the room and blocked for 5 minutes",
  "app.unblock": "Unblock",
  "app.unblockAria": "Unblock {name}",
  "app.reconnected": "Reconnected to room!",
  "app.partyOpened": "Party room opened with your settings and nickname!",
  "app.seatClaimed": "You claimed a seat in the game!",
  "app.seatClaimedNextRound": "Seat claimed! You will play starting next round.",
  "app.newGameSeatsAvailable": "New game opened! Open seats are available in the lobby — join now",
  "app.seatClaimRetry": "Cannot claim a seat right now — please try again",

  // Deferred country metadata (screens & modals)
  "country.il.peopleInCountry": "{count} people in Israel",
  "country.il.onlyInCountry": "Only {count} in Israel",
  "country.il.countInCountry": "{count} in Israel",
  "country.il.ultraRareBonus":
    "Ultra-rare bonus +{bonusPoints} (fewer than {threshold} people in Israel) for {namesList}",
  "country.il.inputLabel": "Type a Hebrew first name",
  "country.il.inputPlaceholder": "Type a Hebrew first name...",
  "country.il.openConstraint": "Any valid Israeli first name",
  "country.il.finalizingBanner":
    "Checking names in the Israeli CBS dataset and calculating scores...",
  "country.il.insightsBtn": "CBS Stats",
  "country.il.insightsBtnAria": "Show CBS stats for {name}",
  "country.il.roundInsightsAria": "Pick a name from this round to view CBS stats",
  "country.il.podiumInsightsAria": "Pick a highlight name to view CBS stats",
  "country.il.howToPlayStep2":
    "Each round gives you a rule — pick a real Israeli first name held by as few people in Israel as possible.",
  "country.il.howToPlayStep4":
    "1st place earns 100 pts, 2nd earns 70, 3rd earns 50, and any valid name earns 25. A name with fewer than 15 people in Israel earns a +20 ultra-rare bonus!",
  "country.il.howToPlayHeading": "Example from the Israeli dataset (CBS)",
  "country.us.peopleInCountry": "{count} people in the US",
  "country.us.onlyInCountry": "Only {count} in the US",
  "country.us.countInCountry": "{count} in the US",
  "country.us.ultraRareBonus":
    "Ultra-rare bonus +{bonusPoints} (fewer than {threshold} people in the US) for {namesList}",
  "country.us.inputLabel": "Type an English first name",
  "country.us.inputPlaceholder": "Type an English first name...",
  "country.us.openConstraint": "Any valid US first name",
  "country.us.finalizingBanner": "Checking names in the US SSA dataset and calculating scores...",
  "country.us.insightsBtn": "SSA Stats",
  "country.us.insightsBtnAria": "Show SSA stats for {name}",
  "country.us.roundInsightsAria": "Pick a name from this round to view SSA stats",
  "country.us.podiumInsightsAria": "Pick a highlight name to view SSA stats",
  "country.us.howToPlayStep2":
    "Each round gives you a rule — pick a real US first name in English held by as few people in the US as possible.",
  "country.us.howToPlayStep4":
    "1st place earns 100 pts, 2nd earns 70, 3rd earns 50, and any valid name earns 25. A name with fewer than 50 people in the US earns a +20 ultra-rare bonus!",
  "country.us.howToPlayHeading": "Example from the US dataset (SSA)",
  "country.example.tooCommon": "Too common",
  "country.example.greatPick": "Great pick",
  "country.example.ultraRare": "Ultra-rare bonus +20",

  // Wire join rejection reason codes (deferred with client/host transports)
  "wj.ROOM_INACTIVE": "Room is no longer active",
  "wj.INVALID_PLAYER_ID": "Invalid player ID",
  "wj.RESERVED_PLAYER_ID": "This player ID is reserved for the host or a bot",
  "wj.INVALID_REJOIN": "Could not restore your previous room session. Please join again.",
  "wj.DUPLICATE_PLAYER_ID": "A player with this ID is already connected to the room",
  "wj.DUPLICATE_SPECTATOR_ID": "A spectator with this ID is already connected to the room",
  "wj.PLAYER_BLOCKED": "You were removed by the host and cannot rejoin right now",
  "wj.SPECTATORS_DISABLED": "The host has disabled spectator mode for this room",
  "wj.SPECTATORS_FULL": "Spectator capacity is full (max {max} spectators)",
  "wj.ROOM_LOCKED": "Room is locked by the host and cannot be joined right now",
  "wj.ROOM_LOCKED_SPEC": "Room is locked for new players — you can watch live as a spectator.",
  "wj.ROOM_FULL": "Room is full (max {max} players)",
  "wj.ROOM_FULL_SPEC": "Room is full ({max}/{max} players) — you can watch live as a spectator.",
  "wj.CLAIM_SEAT_LOBBY_ONLY": "You can only claim a seat in the lobby",
  "wj.CLAIM_SEAT_SPECTATORS_ONLY": "Only connected spectators can claim a seat",

  // Wire kick reason codes
  "wk.host": "The host removed you from the room",
  "wk.default": "You were removed from the room by the host",

  // Client transport & host wire error codes
  "we.CONNECTION_FAILED": "Unable to connect to the host",
  "we.JOIN_REJECTED": "Unable to join the room",
  "we.CONNECT_TIMEOUT":
    "Connection to host timed out. Check that the room is still open or try another Wi-Fi network.",
  "we.INVALID_JOIN_PAYLOAD": "Invalid join details",
  "we.PEER_UNAVAILABLE":
    "Room not found or host is offline. Make sure the room is open and the code is correct.",
  "we.ROOM_FULL": "The room is full and cannot be joined right now",
  "we.ROOM_CLOSED": "This room was closed by the host",
  "we.ROOM_NOT_FOUND": "Room not found or the host closed the room",
  "we.INVALID_ROOM_CODE": "Invalid room code",
  "we.UNAUTHORIZED": "Unauthenticated connection — please rejoin the room",
  "we.FORBIDDEN": "Action not permitted for this player ID",
  "we.ALREADY_BOUND": "This connection is already bound to another player",
  "we.INVALID_PHASE": "This action is not allowed in the current game phase",
  "we.AVATAR_LOBBY_ONLY": "You can only change your avatar in the lobby",
  "we.NICKNAME_LOBBY_ONLY": "You can only change your nickname in the lobby",
  "we.FRIENDLY_NICKNAMES_ENFORCED":
    "Custom nicknames are disabled while Friendly Nicknames mode is active",
  "we.FRIENDLY_NICKNAMES_INACTIVE":
    "Nickname reroll is only available while Friendly Nicknames mode is active",
  "we.NICKNAME_REROLLS_EXHAUSTED": "No nickname rerolls remaining",
  "we.NICKNAME_LOCKED_BY_HOST": "Your nickname was locked by the host",
  "we.READY_LOBBY_ONLY": "You can only toggle ready status in the lobby or on the podium",
  "we.INVALID_ROLE": "Only spectators can claim an open seat",
  "we.CLAIM_SEAT_REJECTED": "Cannot claim a seat right now",
  "we.INVALID_MESSAGE": "Invalid message",
  "we.RATE_LIMITED": "Too many messages — connection closed",
  "we.TOO_MANY_INVALID_MESSAGES": "Too many invalid messages — connection closed",
  "we.homeDef": "Room connection error",
  "we.roomDef": "Communication error with host",
  "app.hostPromotedSelf": "You are now the room host!",
  "app.hostChangedToast": "{nickname} is now the room host",
  "app.hostTransferStarted": "Host transferred to {nickname}",
  "app.hostTransferFailed": "Could not transfer host right now. Make sure the player is connected.",
  "app.hostSupersededToast": "Another player took over hosting. You can rejoin as a guest.",
} satisfies Record<keyof typeof deferredMetaHe, string>;
