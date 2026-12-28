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
  "home.dailyGridAria": "טבלת נדירות: {grid}",
  "home.phaseLobby": "בלובי",
  "home.phaseResults": "תוצאות סיבוב {round} מתוך {roundsCount}",
  "home.phasePodium": "מסך הסיום",
  "home.phaseRound": "סיבוב {round} מתוך {roundsCount}",
} as const;

export type TranslationKey = keyof typeof heCatalog;
