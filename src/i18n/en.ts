/**
 * Lazy-loaded English (`en`) UI string catalog for Namesis.
 *
 * Strictly typed against `TranslationKey` so any missing or misspelled key
 * fails `npm run typecheck` at compile time. Loaded on demand via dynamic
 * `import("./en")` so Hebrew visitors never download English strings upfront.
 */

import type { TranslationKey } from "./he";

export const enCatalog: Record<TranslationKey, string> = {
  // Document titles
  "title.home": "Namesis — The Rare Names Party Game | Real-Time Multiplayer",
  "title.suffix": "Namesis",
  "title.roundOf": "Round {round} of {roundsCount}",
  "title.round": "Round {round}",
  "title.soloLobby": "Solo Game",
  "title.lobby": "Game Lobby",
  "title.countdown": "Countdown",
  "title.chooseName": "Choose a Name",
  "title.resultsWithRound": "{roundLabel} Results",
  "title.results": "Round Results",
  "title.podium": "Winners Podium",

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

  // Recovery banners & startup errors
  "rec.head": "Game failed to load",
  "rec.desc":
    "There seems to be a connection issue or temporary error loading the page. Try reloading to get back into the game.",
  "rec.reload": "Reload page",
  "rec.runtime":
    "A temporary error occurred in the game. If the screen is unresponsive, try reloading the page.",
  "rec.dismissAria": "Dismiss error message",
  "rec.dismiss": "Dismiss",

  // App controller defaults and Home/loader errors
  "app.defaultHostNick": "Host",
  "app.defaultPlayerNick": "Player",
  "app.defaultSpectatorNick": "Spectator",
  "app.inviteLoadErr": "Failed to load invite dialog — please try again",
  "app.hostConnectionLost": "Lost connection to host — try reconnecting",
  "app.namesDbLoadErr": "Failed to load names dataset — please try again",
  "app.transportLoadErr": "Failed to load networking module — check your connection and try again",
  "app.invalidRoomCode": "Room code must be 4 to 6 English letters or digits",
  "app.invalidNickname": "Nickname must be 2 to 18 characters long",
  "app.joinFailedHelp":
    "Could not connect to the room. Check the room code, make sure the host is open, or try another Wi-Fi network.",
  "app.joinRejected": "Room join was rejected",
  "app.kickedDefault": "You were removed from the room by the host",
  "app.roomConnErr": "Room connection error",
  "app.hostCommErr": "Communication error with host",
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
};
