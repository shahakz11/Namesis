/**
 * Lazy-loaded English (`en`) UI string catalog for Namesis.
 *
 * Strictly typed against `TranslationKey` so any missing or misspelled key
 * fails `npm run typecheck` at compile time. Loaded on demand via dynamic
 * `import("./en")` so Hebrew visitors never download English strings upfront.
 */

import type { TranslationKey } from "./he";

export const enCatalog: Record<TranslationKey, string> = {
  // Document titles (Home)
  "title.home": "Namesis — The Rare Names Party Game | Real-Time Multiplayer",
  "title.suffix": "Namesis",

  // Persistent navigation & chrome
  "nav.skipToMain": "Skip to main content",
  "nav.topBarAria": "Top navigation bar",
  "nav.exit": "Exit",
  "nav.exitRoomAria": "Leave room",
  "nav.exitGameAria": "Exit game",
  "nav.inviteAria": "Invite players to room",
  "nav.inviteTitle": "Show QR code and invite link",
  "nav.inviteCodeAria": "Show QR code and invite link for room {code}",
  "nav.specs": "Spectators: {count}",
  "nav.specsAria": "{count} spectators connected in room",
  "nav.locked": "Room locked",
  "nav.open": "Room open",
  "nav.lockedAria": "Room locked — click to unlock room",
  "nav.openAria": "Room open — click to lock room",
  "nav.help": "How to play?",
  "nav.helpErr": "Failed to load game guide — please try again",
  "nav.mute": "Mute sounds",
  "nav.unmute": "Unmute sounds",
  "nav.muteTitle": "Mute sounds (Alt+M)",
  "nav.unmuteTitle": "Unmute sounds (Alt+M)",
  "nav.mutedToast": "Sounds muted",
  "nav.unmutedToast": "Sounds enabled",
  "nav.langEnAria": "עב | EN — Switch language to English",
  "nav.langHeAria": "עב | EN — Switch language to Hebrew",
  "nav.langHeCode": "עב",
  "nav.langTitle": "Switch language: עברית / English",
  "nav.langSwitched": "Interface language switched to English",
  "nav.specsNoneAria": "No spectators connected in room",
  "nav.specsOneAria": "1 spectator connected in room",
  "nav.toastsAria": "System notifications",
  "nav.dismissToastAria": "Dismiss notification",

  // App controller defaults and Home/loader errors
  "app.defaultPlayerNick": "Player",
  "app.inviteLoadErr": "Failed to load invite dialog — please try again",
  "app.hostConnectionLost": "Lost connection to host — try reconnecting",
  "app.namesDbLoadErr": "Failed to load names dataset — please try again",
  "app.transportLoadErr": "Failed to load networking module — check your connection and try again",
  "app.invalidRoomCode": "Room code must be 4 to 6 English letters or digits",
  "app.invalidNickname": "Nickname must be 2 to 18 characters long",
  "app.joinFailedHelp":
    "Could not connect to the room. Check the room code, make sure the host is open, or try another Wi-Fi network.",
  "app.clientLoadErr": "Failed to load connection module — check your connection and try again",
  "app.exitModalLoadErr": "Failed to load exit dialog — please try again",
  "app.dailySummaryLoadErr": "Failed to load daily challenge summary — please try again",
  "app.dailyArchiveLoadErr": "Failed to load archive and stats — please try again",
  "app.screenLoadErr": "Failed to load screen — check your connection and try again",

  // Country dataset labels & Home metadata
  "country.selectorAria": "Choose name dataset country",
  "country.il.short": "Israel",
  "country.il.selector": "🇮🇱 Israel",
  "country.il.sourceShort": "CBS",
  "country.il.datasetName": "Israeli CBS Names Dataset",
  "country.il.homeBadge": "Full Israeli CBS Dataset • {count} Israeli names",
  "country.il.homeTagline":
    "Pick a real Israeli first name held by as few people as possible — but at least one!",
  "country.il.inCountry": "in Israel",
  "country.us.short": "USA",
  "country.us.selector": "🇺🇸 USA",
  "country.us.sourceShort": "SSA",
  "country.us.datasetName": "US SSA Names Dataset",
  "country.us.homeBadge": "US SSA Names Dataset • {count} US names",
  "country.us.homeTagline":
    "Pick a real US first name held by as few people as possible — but at least one!",
  "country.us.inCountry": "in the US",
  "country.selectedAnnouncement": "Selected name dataset: {country}",

  // Count nouns
  "count.player.one": "1 player",
  "count.player.other": "players",
  "count.points": "{score} pts",

  // Home screen
  "home.dismiss": "Dismiss",
  "home.joinRoomHeading": "Join Existing Room",
  "home.joinRoomDeepLinkPrefix": "Join Room ",
  "home.changeRoom": "Change room",
  "home.roomCodeLabel": "Room Code",
  "home.roomCodePlaceholder": "e.g. K7P2M",
  "home.nicknameLabel": "Nickname ",
  "home.nicknameHint": "(2–18 chars)",
  "home.nicknamePlaceholder": "Your nickname",
  "home.joinBtn": "Join Game",
  "home.joiningBtn": "Connecting to host...",
  "home.spectateBtn": "Join as Spectator",
  "home.retryBtn": "Try Again",
  "home.tryOtherCodeBtn": "Enter Another Code",
  "home.openNewRoomBtn": "Create New Room",
  "home.quickPlayHeading": "Start Playing in Seconds",
  "home.quickPlayDesc":
    "Want a quick round right now against 3 smart bots, or host a party on the big screen?",
  "home.soloQuickPlayBtn": "Play Solo vs. Bots",
  "home.createRoomBtn": "Create New Game (Host for Friends)",
  "home.dailyHeadingPrefix": "Daily Challenge ",
  "home.dailyAria": "Daily Challenge #{number}",
  "home.dailySubtitle": "5 identical rounds for everyone today • Spoiler-free results",
  "home.dailyPlayBtn": "Play Daily Challenge",
  "home.dailySummaryBtn": "View Summary & Share Result",
  "home.dailyArchiveBtn": "Archive & Stats",
  "home.dailyCompleted": "Completed",
  "home.dailyStreakOne": "1 day streak",
  "home.dailyStreakMany": "{count} day streak",
  "home.dailyNextIn": "Next challenge in ",
  "home.resumeHostHeading": "Resume Hosting Active Room",
  "home.resumeHostRoomPrefix": "Room ",
  "home.resumeHostBody":
    " ({phaseLabel}{playersSuffix}) was saved after refresh — click to resume and reconnect players.",
  "home.resumeHostAction": "Resume Hosting Room",
  "home.resumeHostDismissAria": "Dismiss resume hosting banner",
  "home.resumePlayerHeading": "Return to Active Game",
  "home.resumePlayerPrefix": "Accidentally left room ",
  "home.resumePlayerMid": "? Rejoin as ",
  "home.resumePlayerAction": "Return to Game",
  "home.resumePlayerDismissAria": "Dismiss return to game banner",
  "home.phaseLobby": "in lobby",
  "home.phaseResults": "Round {round} of {roundsCount} results",
  "home.phasePodium": "podium screen",
  "home.phaseRound": "Round {round} of {roundsCount}",

  // Default fallback role nicknames
  "role.host": "Host",
  "role.spectator": "Spectator",

  // Wire join rejection reason codes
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
  "we.ROOM_NOT_FOUND": "Room not found or the host closed the room",
  "we.INVALID_ROOM_CODE": "Invalid room code",
  "we.UNAUTHORIZED": "Unauthenticated connection — please rejoin the room",
  "we.FORBIDDEN": "Action not permitted for this player ID",
  "we.ALREADY_BOUND": "This connection is already bound to another player",
  "we.INVALID_PHASE": "This action is not allowed in the current game phase",
  "we.AVATAR_LOBBY_ONLY": "You can only change your avatar in the lobby",
  "we.NICKNAME_LOBBY_ONLY": "You can only change your nickname in the lobby",
  "we.READY_LOBBY_ONLY": "You can only toggle ready status in the lobby",
  "we.INVALID_ROLE": "Only spectators can claim an open seat",
  "we.CLAIM_SEAT_REJECTED": "Cannot claim a seat right now",
  "we.INVALID_MESSAGE": "Invalid message",
  "we.RATE_LIMITED": "Too many messages — connection closed",
  "we.TOO_MANY_INVALID_MESSAGES": "Too many invalid messages — connection closed",
  "we.homeDef": "Room connection error",
  "we.roomDef": "Communication error with host",
};
