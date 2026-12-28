/**
 * Default Hebrew (`he`) UI string catalog for Namesis.
 *
 * Kept compact in the main bundle; the English (`en`) catalog is strictly typed
 * against `TranslationKey` and loaded lazily via dynamic `import()`.
 */

export const heCatalog = {
  // Document titles
  "title.home": "Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת",
  "title.suffix": "Namesis",
  "title.roundOf": "סיבוב {round} מתוך {roundsCount}",
  "title.round": "סיבוב {round}",
  "title.soloLobby": "משחק יחיד",
  "title.lobby": "לובי המשחק",
  "title.countdown": "ספירה לאחור",
  "title.chooseName": "בחירת שם",
  "title.resultsWithRound": "תוצאות {roundLabel}",
  "title.results": "תוצאות הסיבוב",
  "title.podium": "פודיום המנצחים",

  // Persistent navigation & chrome
  "nav.skipToMain": "דלג לתוכן הראשי",
  "nav.topBarAria": "סרגל ניווט עליון",
  "nav.exit": "יציאה",
  "nav.exitRoomAria": "יציאה מהחדר",
  "nav.exitGameAria": "יציאה מהמשחק",
  "nav.inviteAria": "הזמנת שחקנים לחדר",
  "nav.inviteTitle": "הצגת קוד QR וקישור הזמנה לחדר",
  "nav.inviteCodeAria": "הצגת קוד QR וקישור הזמנה לחדר {code}",
  "nav.specs": "צופים: {count}",
  "nav.specsAria": "{count} צופים מחוברים בחדר",
  "nav.locked": "החדר נעול",
  "nav.open": "החדר פתוח",
  "nav.lockedAria": "החדר נעול — לחצו לפתיחת החדר",
  "nav.openAria": "החדר פתוח — לחצו לנעילת החדר",
  "nav.help": "איך משחקים?",
  "nav.helpErr": "שגיאה בטעינת מדריך המשחק — נסו שוב",
  "nav.mute": "השתקת צלילים",
  "nav.unmute": "הפעלת צלילים",
  "nav.muteTitle": "השתק צלילים (Alt+M)",
  "nav.unmuteTitle": "הפעל צלילים (Alt+M)",
  "nav.mutedToast": "הצלילים הושתקו",
  "nav.unmutedToast": "הצלילים הופעלו",
  "nav.langEnAria": "עב | EN — החלפת שפה לאנגלית",
  "nav.langHeAria": "עב | EN — החלפת שפה לעברית",
  "nav.langTitle": "החלפת שפה: עברית / English",
  "nav.langSwitched": "שפת הממשק הוחלפה לעברית",

  // Recovery banners & startup errors
  "rec.head": "המשחק לא נטען",
  "rec.desc": "נראה שיש בעיית חיבור או תקלה זמנית בטעינת העמוד. נסו לרענן כדי לחזור למשחק.",
  "rec.reload": "רענן עמוד",
  "rec.runtime": "אירעה תקלה זמנית במשחק. אם המסך לא מגיב, נסו לרענן את העמוד.",
  "rec.dismissAria": "סגור הודעת תקלה",
  "rec.dismiss": "סגור",

  // Country dataset labels & Home hero copy
  "country.selectorAria": "בחירת מדינת מאגר השמות",
  "country.il.short": "ישראל",
  "country.il.selector": "🇮🇱 ישראל",
  "country.il.homeBadge": "מאגר הלמ״ס המלא • {count} שמות ישראליים",
  "country.il.homeTagline":
    "בחרו שם פרטי ישראלי שקיים אצל כמה שפחות אנשים במדינה — אבל אצל לפחות אדם אחד!",
  "country.us.short": "ארה״ב",
  "country.us.selector": "🇺🇸 ארה״ב",
  "country.us.homeBadge": "מאגר השמות האמריקאי (SSA) • {count} שמות בארה״ב",
  "country.us.homeTagline":
    "בחרו שם פרטי אמריקאי באנגלית שקיים אצל כמה שפחות אנשים בארה״ב — אבל אצל לפחות אדם אחד!",
  "country.selectedAnnouncement": "נבחר מאגר שמות: {country}",

  // Count nouns
  "count.player.one": "שחקן אחד",
  "count.player.other": "שחקנים",
  "count.points": "{score} נק׳",

  // Home screen
  "home.dismiss": "התעלם",
  "home.joinRoomHeading": "הצטרפות לחדר קיים",
  "home.joinRoomDeepLinkPrefix": "הצטרפות לחדר ",
  "home.changeRoom": "החלף חדר",
  "home.roomCodeLabel": "קוד חדר",
  "home.roomCodePlaceholder": "למשל: K7P2M",
  "home.nicknameLabel": "כינוי במשחק ",
  "home.nicknameHint": "(2–18 תווים)",
  "home.nicknamePlaceholder": "הכינוי שלך",
  "home.joinBtn": "הצטרפות למשחק",
  "home.joiningBtn": "מתחבר למארח...",
  "home.spectateBtn": "הצטרף כצופה",
  "home.quickPlayHeading": "מתחילים לשחק תוך שניות",
  "home.quickPlayDesc": "רוצים סיבוב מהיר עכשיו מול 3 בוטים חכמים, או לארח מסיבה על המסך הגדול?",
  "home.soloQuickPlayBtn": "שחק/י לבד מול בוטים",
  "home.createRoomBtn": "יצירת משחק חדש (מארח לחברים)",
  "home.dailyHeadingPrefix": "אתגר יומי ",
  "home.dailyAria": "אתגר יומי #{number}",
  "home.dailySubtitle": "5 סיבובים זהים לכולם היום • תוצאה ללא ספוילרים",
  "home.dailyPlayBtn": "שחק/י את האתגר היומי",
  "home.dailySummaryBtn": "צפייה בסיכום ושיתוף תוצאה",
  "home.dailyCompleted": "הושלם",
  "home.dailyStreakOne": "רצף יום 1",
  "home.dailyStreakMany": "רצף {count} ימים",
  "home.dailyNextIn": "האתגר הבא בעוד ",
  "home.phaseLobby": "בלובי",
  "home.phaseResults": "תוצאות סיבוב {round} מתוך {roundsCount}",
  "home.phasePodium": "מסך הסיום",
  "home.phaseRound": "סיבוב {round} מתוך {roundsCount}",

  // Default fallback role nicknames
  "role.host": "מארח",
  "role.spectator": "צופה",

  // Wire join rejection reason codes
  "wj.ROOM_INACTIVE": "החדר אינו פעיל",
  "wj.INVALID_PLAYER_ID": "מזהה שחקן לא תקין",
  "wj.RESERVED_PLAYER_ID": "מזהה השחקן שמור למארח או לבוט",
  "wj.INVALID_REJOIN": "לא הצלחנו לשחזר את החיבור הקודם לחדר. נסו להצטרף מחדש.",
  "wj.DUPLICATE_PLAYER_ID": "שחקן עם מזהה זה כבר מחובר לחדר",
  "wj.DUPLICATE_SPECTATOR_ID": "צופה עם מזהה זה כבר מחובר לחדר",
  "wj.PLAYER_BLOCKED": "הוסרת מהחדר על ידי המארח ולא ניתן להצטרף מחדש כרגע",
  "wj.SPECTATORS_DISABLED": "המארח כיבה כרגע את מצב הצפייה בחדר",
  "wj.SPECTATORS_FULL": "מכסת הצופים בחדר מלאה (מקסימום {max} צופים)",
  "wj.ROOM_LOCKED": "החדר נעול על ידי המארח ולא ניתן להצטרף כרגע",
  "wj.ROOM_LOCKED_SPEC": "החדר נעול להצטרפות שחקנים — אפשר לצפות במשחק בזמן אמת.",
  "wj.ROOM_FULL": "החדר מלא (מקסימום {max} שחקנים)",
  "wj.ROOM_FULL_SPEC": "החדר מלא ({max}/{max} שחקנים) — אפשר לצפות במשחק בזמן אמת.",
  "wj.CLAIM_SEAT_LOBBY_ONLY": "ניתן לתפוס מושב רק בלובי",
  "wj.CLAIM_SEAT_SPECTATORS_ONLY": "רק צופים מחוברים יכולים לתפוס מושב",

  // Wire kick reason codes
  "wk.host": "המארח הסיר אותך מהחדר",
  "wk.default": "הוסרת מהחדר על ידי המארח",

  // Client transport & host wire error codes
  "we.CONNECTION_FAILED": "לא ניתן להתחבר למארח",
  "we.JOIN_REJECTED": "ההצטרפות לחדר נדחתה",
  "we.CONNECT_TIMEOUT": "פג זמן ההתחברות למארח. בדקו שהחדר עדיין פתוח או נסו מרשת Wi-Fi אחרת.",
  "we.INVALID_JOIN_PAYLOAD": "פרטי ההצטרפות אינם תקינים",
  "we.PEER_UNAVAILABLE": "החדר לא נמצא או שהמארח לא מחובר. ודאו שהחדר פתוח ושקוד החדר מדויק.",
  "we.ROOM_FULL": "החדר מלא, לא ניתן להצטרף כרגע",
  "we.ROOM_NOT_FOUND": "החדר לא נמצא או שהמארח סגר את החדר",
  "we.INVALID_ROOM_CODE": "קוד חדר לא תקין",
  "we.UNAUTHORIZED": "חיבור לא מאומת — נסו להצטרף מחדש לחדר",
  "we.FORBIDDEN": "פעולה לא מורשית עבור מזהה שחקן זה",
  "we.ALREADY_BOUND": "החיבור כבר משויך לשחקן אחר",
  "we.INVALID_PHASE": "לא ניתן לבצע פעולה זו בשלב הנוכחי של המשחק",
  "we.AVATAR_LOBBY_ONLY": "ניתן לשנות אווטאר רק בלובי",
  "we.NICKNAME_LOBBY_ONLY": "ניתן לשנות כינוי רק בלובי",
  "we.READY_LOBBY_ONLY": "ניתן לסמן מוכנות רק בלובי",
  "we.INVALID_ROLE": "רק צופים יכולים לתפוס מושב פנוי",
  "we.CLAIM_SEAT_REJECTED": "לא ניתן לתפוס מושב כרגע",
  "we.INVALID_MESSAGE": "הודעה לא תקינה",
  "we.RATE_LIMITED": "יותר מדי הודעות, החיבור נסגר",
  "we.TOO_MANY_INVALID_MESSAGES": "יותר מדי הודעות לא תקינות, החיבור נסגר",
  "we.homeDef": "שגיאת חיבור לחדר",
  "we.roomDef": "שגיאת תקשורת עם המארח",

  // Scoring error recovery banner
  "se.head": "לא הצלחנו לחשב את תוצאות הסיבוב",
  "se.db": "שגיאה בטעינת מאגר השמות",
  "se.calc": "שגיאה בחישוב תוצאות הסיבוב",
  "se.many": "{reason}. כל {count} הניחושים שמורים ולא אבדו.",
  "se.one": "{reason}. הניחוש שהוגש שמור ולא אבד.",
  "se.zero": "{reason}. אפשר לנסות שוב או לדלג על הסיבוב.",
  "se.gDb": "שגיאה בטעינת מאגר השמות. המארח מנסה שוב, והניחושים שלכם שמורים.",
  "se.gCalc": "שגיאה בחישוב התוצאות. המארח מנסה שוב, והניחושים שלכם שמורים.",
  "se.retry": "נסה לחשב שוב",
  "se.skip": "דלג על הסיבוב (0 נק׳)",
  "se.skipOk": "אישור דילוג (0 נק׳)",
  "se.cancel": "ביטול",
  "se.skipMsg":
    "דילוג על הסיבוב יעביר את כולם למסך התוצאות עם 0 נק׳ לסיבוב זה. הניקוד הקודם יישמר.",
} as const;

export type TranslationKey = keyof typeof heCatalog;
