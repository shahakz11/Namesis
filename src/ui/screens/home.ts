/**
 * Home Screen (`screen === "home"`).
 *
 * - Hero logo + tagline + DB badge
 * - 1-click "שחק/י לבד מול בוטים" (Solo Quick Play)
 * - Join Existing Room card (with sanitized `?room=` deep-link, auto-uppercase code, proper labels)
 * - Create Host Room CTA
 * - Patchable joining/error state without ever wiping `#inp-room` or `#inp-nick`!
 */

import { Bot, Crown, Loader2, LogIn, Sparkles, Users } from "lucide";
import { NAMES_DB_COUNT } from "@/data/namesDb";
import { sanitizeRoomCode } from "@/types";
import { el, formatNumber, icon } from "../dom";

export interface HomeScreenCallbacks {
  onSoloQuickPlay: (nickname: string) => void;
  onCreateHostRoom: () => void;
  onJoinRoom: (roomCode: string, nickname: string) => void;
  onClearDeepLink: () => void;
}

export interface HomeScreenState {
  initialRoomCode: string;
  initialNickname: string;
  isDeepLinked: boolean;
  isJoining: boolean;
  errorMessage: string;
  dbCount?: number;
}

export interface HomeScreenView {
  element: HTMLElement;
  updateJoinStatus: (isJoining: boolean, errorMessage: string) => void;
  focusPrimaryInput: () => void;
}

export function createHomeScreen(
  initial: HomeScreenState,
  callbacks: HomeScreenCallbacks,
): HomeScreenView {
  let deepLinked = initial.isDeepLinked && Boolean(initial.initialRoomCode);

  const sanitizedInitialCode = sanitizeRoomCode(initial.initialRoomCode);

  const joinHeading = el("h2", {
    className: "text-lg sm:text-xl font-black text-white",
    text: deepLinked ? `הצטרפות לחדר ${sanitizedInitialCode}` : "הצטרפות לחדר קיים",
  });

  const clearRoomBtn = el("button", {
    className:
      "min-h-[44px] px-3 rounded-xl text-xs font-bold text-amber-300 hover:text-amber-200 hover:bg-amber-400/10 transition",
    text: "החלף חדר",
    attrs: { type: "button" },
  });

  if (!deepLinked) {
    clearRoomBtn.classList.add("hidden");
  }

  const roomInput = el("input", {
    id: "inp-room",
    className:
      "w-full min-h-[48px] rounded-2xl bg-slate-950/75 border border-slate-600/70 focus:border-amber-400 px-4 text-center text-xl font-black tracking-[0.22em] text-white placeholder:text-slate-500 placeholder:tracking-normal placeholder:font-medium transition",
    attrs: {
      type: "text",
      name: "roomCode",
      dir: "ltr",
      inputmode: "text",
      autocomplete: "off",
      autocapitalize: "characters",
      spellcheck: "false",
      maxlength: "6",
      placeholder: "למשל: K7P2M",
      value: sanitizedInitialCode,
    },
  });

  roomInput.addEventListener("input", () => {
    const clean = sanitizeRoomCode(roomInput.value);
    if (roomInput.value !== clean) {
      roomInput.value = clean;
    }
  });

  const roomFieldWrapper = el(
    "div",
    { className: deepLinked ? "hidden" : "space-y-1.5" },
    el("label", {
      className: "block text-sm font-semibold text-slate-200",
      text: "קוד חדר",
      attrs: { for: "inp-room" },
    }),
    roomInput,
  );

  clearRoomBtn.addEventListener("click", () => {
    deepLinked = false;
    roomInput.value = "";
    joinHeading.textContent = "הצטרפות לחדר קיים";
    clearRoomBtn.classList.add("hidden");
    roomFieldWrapper.className = "space-y-1.5";
    callbacks.onClearDeepLink();
    roomInput.focus();
  });

  const nickInput = el("input", {
    id: "inp-nick",
    className:
      "w-full min-h-[48px] rounded-2xl bg-slate-950/75 border border-slate-600/70 focus:border-amber-400 px-4 text-base font-bold text-white placeholder:text-slate-400 transition",
    attrs: {
      type: "text",
      name: "nickname",
      autocomplete: "nickname",
      maxlength: "18",
      placeholder: "השם או הכינוי שלך (2–18 תווים)",
      value: initial.initialNickname,
    },
  });

  const errorBanner = el("div", {
    id: "home-error-banner",
    className:
      "hidden rounded-2xl border border-rose-400/45 bg-rose-500/15 px-3.5 py-2.5 text-sm font-semibold text-rose-200",
    attrs: {
      role: "alert",
      "aria-live": "assertive",
    },
  });

  const joinBtnLabel = el("span", { text: "הצטרפות למשחק" });
  const joinBtnIcon = el("span", { className: "inline-flex" }, icon(LogIn, "w-5 h-5"));
  const joinBtnSpinner = el(
    "span",
    { className: "hidden inline-flex" },
    icon(Loader2, "w-5 h-5 animate-spin"),
  );

  const joinBtn = el(
    "button",
    {
      id: "btn-join-room",
      className:
        "w-full min-h-[52px] rounded-2xl bg-indigo-500 hover:bg-indigo-400 disabled:opacity-60 text-white font-black text-base px-5 inline-flex items-center justify-center gap-2 shadow-lg shadow-indigo-950/50 transition",
      attrs: { type: "submit" },
    },
    joinBtnIcon,
    joinBtnSpinner,
    joinBtnLabel,
  );

  const joinForm = el(
    "form",
    {
      className: "space-y-3.5",
      attrs: { novalidate: true },
      on: {
        submit: (ev) => {
          ev.preventDefault();
          const cleanCode = sanitizeRoomCode(roomInput.value);
          roomInput.value = cleanCode;
          callbacks.onJoinRoom(cleanCode, nickInput.value.trim());
        },
      },
    },
    roomFieldWrapper,
    el(
      "div",
      { className: "space-y-1.5" },
      el("label", {
        className: "block text-sm font-semibold text-slate-200",
        text: "כינוי במשחק",
        attrs: { for: "inp-nick" },
      }),
      nickInput,
    ),
    errorBanner,
    joinBtn,
  );

  const joinCard = el(
    "section",
    { className: "glass-card rounded-3xl p-5 sm:p-6 space-y-4" },
    el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el(
        "div",
        { className: "flex items-center gap-2.5" },
        el(
          "span",
          {
            className:
              "w-9 h-9 rounded-xl bg-indigo-500/20 border border-indigo-400/35 text-indigo-300 flex items-center justify-center shrink-0",
          },
          icon(Users, "w-5 h-5"),
        ),
        joinHeading,
      ),
      clearRoomBtn,
    ),
    joinForm,
  );

  // Solo Quick Play & Create Room Card
  const soloBtn = el(
    "button",
    {
      id: "btn-solo-quick-play",
      className:
        "w-full min-h-[56px] rounded-2xl btn-primary-glow text-white font-black text-base sm:text-lg px-5 inline-flex items-center justify-center gap-2.5",
      attrs: { type: "button" },
      on: {
        click: () => {
          callbacks.onSoloQuickPlay(nickInput.value.trim());
        },
      },
    },
    icon(Bot, "w-5 h-5"),
    el("span", { text: "שחק/י לבד מול בוטים" }),
  );

  const createHostBtn = el(
    "button",
    {
      id: "btn-create-room",
      className:
        "w-full min-h-[52px] rounded-2xl bg-slate-800/85 hover:bg-slate-700/85 border border-slate-600/70 text-white font-bold text-base px-5 inline-flex items-center justify-center gap-2.5 transition",
      attrs: { type: "button" },
      on: { click: () => callbacks.onCreateHostRoom() },
    },
    icon(Crown, "w-5 h-5 text-amber-300"),
    el("span", { text: "יצירת משחק חדש (מארח לחברים)" }),
  );

  const startCard = el(
    "section",
    { className: "glass-card-highlight rounded-3xl p-5 sm:p-6 space-y-3.5" },
    el(
      "div",
      { className: "space-y-1 text-center sm:text-start" },
      el("h2", {
        className: "text-lg sm:text-xl font-black text-white",
        text: "מתחילים לשחק תוך שניות",
      }),
      el("p", {
        className: "text-sm text-slate-300",
        text: "רוצים סיבוב מהיר עכשיו מול 3 בוטים חכמים, או לארח מסיבה על המסך הגדול?",
      }),
    ),
    soloBtn,
    createHostBtn,
  );

  // Hero Header
  const dbCount = initial.dbCount ?? NAMES_DB_COUNT;
  const hero = el(
    "header",
    { className: "text-center space-y-3.5 pt-2 pb-1" },
    el(
      "div",
      {
        className:
          "inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-200 text-xs sm:text-sm font-bold",
      },
      icon(Sparkles, "w-4 h-4 text-amber-300"),
      el("span", {
        text: `משחק מסיבות בזמן אמת • ${formatNumber(dbCount)} שמות ישראליים`,
      }),
    ),
    el("h1", {
      className: "brand-wordmark text-5xl sm:text-6xl font-black tracking-tight leading-none",
      text: "Namesis",
      attrs: { dir: "ltr" },
    }),
    el("p", {
      className: "text-slate-200 text-base sm:text-lg max-w-md mx-auto leading-relaxed",
      text: "בחרו שם פרטי ישראלי שקיים אצל כמה שפחות אנשים במדינה — אבל אצל לפחות אדם אחד!",
    }),
  );

  const main = el(
    "main",
    {
      className:
        "relative z-10 flex-1 w-full max-w-xl mx-auto px-4 pb-10 pt-2 flex flex-col gap-5",
    },
    hero,
    deepLinked ? joinCard : startCard,
    deepLinked ? startCard : joinCard,
  );

  const updateJoinStatus = (isJoining: boolean, errorMessage: string): void => {
    joinBtn.disabled = isJoining;
    if (isJoining) {
      joinBtnIcon.classList.add("hidden");
      joinBtnSpinner.classList.remove("hidden");
      joinBtnLabel.textContent = "מתחבר למארח...";
    } else {
      joinBtnIcon.classList.remove("hidden");
      joinBtnSpinner.classList.add("hidden");
      joinBtnLabel.textContent = "הצטרפות למשחק";
    }

    if (errorMessage) {
      errorBanner.textContent = errorMessage;
      errorBanner.classList.remove("hidden");
    } else {
      errorBanner.textContent = "";
      errorBanner.classList.add("hidden");
    }
  };

  updateJoinStatus(initial.isJoining, initial.errorMessage);

  return {
    element: main,
    updateJoinStatus,
    focusPrimaryInput: () => {
      if (deepLinked) {
        nickInput.focus();
      }
    },
  };
}
