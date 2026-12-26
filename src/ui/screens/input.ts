/**
 * Active Input & Finalizing Screen (`room.phase === "input" | "finalizing"`).
 *
 * CRITICAL GUARANTEE (Fixes #6 P0-2 & P0-3):
 * - Mounted ONCE per round when entering `input`.
 * - `#inp-guess` is NEVER destroyed or recreated on timer ticks or incoming `SYNC_ROOM` packets!
 * - Timer (`#timer-seconds`, `#timer-bar-fill`), submission chips (`#submission-status-chips`),
 *   host early-finish enablement, and `finalizing` overlay patch strictly in-place.
 */

import {
  Check,
  Clock,
  LoaderCircle,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  Send,
  SkipForward,
  Sparkles,
  TriangleAlert,
  X,
} from "lucide";
import { getConstraintById, validateLiveInput } from "@/engine";
import {
  type AppRole,
  getOwnRecordValue,
  type LiveInputValidation,
  type Player,
  type RoomState,
} from "@/types";
import { createPlayerAvatarBadge } from "../components/avatarBadge";
import { el, icon, setFieldError } from "../dom";

const LIVE_FEEDBACK_BASE_CLASS = "text-xs sm:text-sm font-bold text-center";
const SUBMIT_BTN_BASE_CLASS =
  "w-full min-h-[54px] rounded-2xl disabled:opacity-45 disabled:pointer-events-none font-black text-lg px-5 inline-flex items-center justify-center gap-2 transition";
const SUBMIT_BTN_READY_CLASS = `${SUBMIT_BTN_BASE_CLASS} btn-primary-glow text-white`;
const SUBMIT_BTN_BLOCKED_CLASS = `${SUBMIT_BTN_BASE_CLASS} bg-slate-800/80 border border-slate-700/80 text-slate-300 hover:bg-slate-800`;
const ROUND_EXTENSION_MS = 15_000;
const MAX_ROUND_EXTENSIONS = 3;

function getLiveFeedbackToneClass(result: LiveInputValidation): string {
  if (result.level === "valid") {
    return result.matchesConstraint === "deferred" ? "text-sky-300" : "text-emerald-300";
  }
  if (result.level === "warning") return "text-amber-300";
  if (result.level === "error") return "text-rose-300";
  return "text-slate-300";
}

export interface InputCallbacks {
  onSubmitGuess: (guess: string) => boolean | Promise<boolean> | void;
  onFinishRoundEarly: () => void;
  onKickPlayer: (playerId: string) => void;
  onTogglePause?: () => void;
  onExtendTimer?: () => void;
}

export interface InputView {
  element: HTMLElement;
  updateTimer: (remainingMs: number, totalMs: number) => void;
  patchRoom: (room: RoomState) => void;
  focusInput: () => void;
  dispose: () => void;
}

const GUESS_SEND_TIMEOUT_MS = 8_000;
const KICK_CONFIRM_RESET_MS = 5_000;

export function createInputScreen(
  initialRoom: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  callbacks: InputCallbacks,
): InputView {
  const isHost = role === "host";
  const constraint = getConstraintById(initialRoom.constraint);
  const localPlayer = localPlayerId
    ? getOwnRecordValue(initialRoom.players, localPlayerId)
    : undefined;
  const localCanPlay = Boolean(localPlayer && !localPlayer.joinedMidRound);
  const localJoinedMidRound = Boolean(localPlayer && localPlayer.joinedMidRound);

  const initialSubmission = localPlayerId
    ? getOwnRecordValue(initialRoom.submissions[initialRoom.round], localPlayerId)
    : undefined;
  let hasSubmittedLocally = Boolean(initialSubmission);
  let submitState: "idle" | "sending" | "locked" = hasSubmittedLocally ? "locked" : "idle";
  let pendingSubmitToken = 0;
  let sendTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let submittedGuessText = initialSubmission?.rawName || "";
  let isEditingSubmitted = false;
  let currentPhase: RoomState["phase"] = initialRoom.phase;
  let latestRoom: RoomState = initialRoom;
  let latestRemainingMs = Math.max(0, initialRoom.roundRemainingMs);
  let latestSubmittedCountHintText = "ממתינים לשאר השחקנים...";
  let confirmingKickPlayerId: string | null = null;
  let kickConfirmResetTimer: ReturnType<typeof setTimeout> | null = null;

  const clearKickConfirmResetTimer = (): void => {
    if (kickConfirmResetTimer !== null) {
      clearTimeout(kickConfirmResetTimer);
      kickConfirmResetTimer = null;
    }
  };

  const resetKickConfirm = (): void => {
    confirmingKickPlayerId = null;
    clearKickConfirmResetTimer();
  };

  const clearSendTimeout = (): void => {
    if (sendTimeoutHandle !== null) {
      clearTimeout(sendTimeoutHandle);
      sendTimeoutHandle = null;
    }
  };

  // Top Timer Bar & Pill (updated in-place without touching input!)
  const timerSecondsEl = el("span", {
    id: "timer-seconds",
    className: "text-xl font-black tabular-nums",
    text: String(Math.max(0, Math.ceil(initialRoom.roundRemainingMs / 1000))),
  });

  const timerPill = el(
    "div",
    {
      id: "timer-pill",
      className:
        "inline-flex items-center gap-2 px-4 py-2 rounded-2xl glass-pill border border-indigo-400/35 text-white transition-colors",
      attrs: { "aria-live": "off" },
    },
    icon(Clock, "w-5 h-5 text-amber-300"),
    timerSecondsEl,
    el("span", { className: "text-xs font-bold text-slate-300", text: "שנ׳" }),
  );

  // Separate polite/assertive sr-only announcement for 5s warning so screen readers don't spam every second
  const timerSrAlert = el("div", {
    className: "sr-only",
    attrs: { "aria-live": "assertive", "aria-atomic": "true" },
  });

  const timerBarFill = el("div", {
    id: "timer-bar-fill",
    className:
      "h-full rounded-full bg-gradient-to-l from-amber-400 via-pink-500 to-violet-500 transition-[width] duration-150 ease-linear",
    attrs: { style: "width: 100%;" },
  });

  const initialMaxSecs =
    initialRoom.roundTotalDurationMs > 0
      ? Math.max(1, Math.ceil(initialRoom.roundTotalDurationMs / 1000))
      : Math.max(1, Math.round(initialRoom.settings.roundDurationSec));
  const initialSecs = Math.max(0, Math.ceil(initialRoom.roundRemainingMs / 1000));

  const timerProgressBar = el(
    "div",
    {
      className:
        "w-full h-2.5 rounded-full bg-slate-900/90 border border-slate-700/70 overflow-hidden",
      attrs: {
        role: "progressbar",
        "aria-label": "זמן שנותר לסיבוב",
        "aria-valuemin": "0",
        "aria-valuemax": String(initialMaxSecs),
        "aria-valuenow": String(initialSecs),
        "aria-valuetext": `${initialSecs} שניות`,
      },
    },
    timerBarFill,
  );

  const topStrip = el(
    "div",
    { className: "w-full space-y-2.5" },
    el(
      "div",
      { className: "flex items-center justify-between gap-3" },
      el("div", {
        className:
          "px-3.5 py-1.5 rounded-full glass-pill text-xs sm:text-sm font-black text-indigo-200",
        text: `סיבוב ${initialRoom.round} / ${initialRoom.settings.roundsCount}`,
      }),
      timerPill,
    ),
    timerProgressBar,
    timerSrAlert,
  );

  // Constraint Banner
  const constraintBanner = el(
    "section",
    {
      className: "glass-card-highlight w-full rounded-3xl px-5 py-4 text-center space-y-1",
    },
    el(
      "div",
      { className: "inline-flex items-center gap-1.5 text-xs font-bold text-amber-300" },
      icon(Sparkles, "w-3.5 h-3.5"),
      el("span", { text: "אילוץ הסיבוב" }),
    ),
    el("h1", {
      className: "text-xl sm:text-2xl font-black text-white",
      text: constraint.label,
    }),
    el("p", {
      className: "text-sm text-slate-200",
      text: constraint.description,
    }),
  );

  // Guess Card Slot (only swaps on explicit confirmed submit / edit toggle; NEVER touched on sync/timer ticks!)
  const guessCardSlot = el("div", { id: "guess-card-slot", className: "w-full" });
  let guessInput: HTMLInputElement | null = null;
  let submitBtn: HTMLButtonElement | null = null;
  let editGuessBtn: HTMLButtonElement | null = null;
  let submittedCountHint: HTMLElement | null = null;
  let isRoomPaused = Boolean(initialRoom.isPaused);
  let isRoomFinalizing = initialRoom.phase === "finalizing" || initialRoom.isFinalizingRound;
  const initialTotalMs =
    initialRoom.roundTotalDurationMs > 0
      ? initialRoom.roundTotalDurationMs
      : initialRoom.settings.roundDurationSec * 1000;
  let lastElapsedMs = Math.max(0, initialTotalMs - initialRoom.roundRemainingMs);
  let prevPausedForSr = isRoomPaused;
  let prevTotalDurationMs = initialTotalMs;

  const canEditSubmitted = (): boolean =>
    currentPhase === "input" && !isRoomFinalizing && !isRoomPaused && latestRemainingMs > 0;

  const syncInteractiveLockState = (): void => {
    const locked = !canEditSubmitted();
    if (editGuessBtn) {
      editGuessBtn.disabled = locked;
    }
    const inputDisabled = locked || submitState === "sending";
    if (guessInput) {
      guessInput.disabled = inputDisabled;
    }
    if (submitBtn) {
      submitBtn.disabled = inputDisabled;
    }
  };

  const renderGuessForm = (initialValue = ""): void => {
    editGuessBtn = null;
    submittedCountHint = null;

    const liveFeedbackMsg = el("p", {
      id: "live-constraint-feedback",
      className: `${LIVE_FEEDBACK_BASE_CLASS} text-slate-300`,
      attrs: { "aria-live": "polite", hidden: true },
    });

    const submitErrorMsg = el("p", {
      id: "submit-error-msg",
      className: `${LIVE_FEEDBACK_BASE_CLASS} text-rose-300`,
      attrs: { role: "alert", "aria-live": "assertive", hidden: true },
    });

    const feedbackSlot = el(
      "div",
      {
        id: "guess-feedback-slot",
        className: "min-h-[2.25rem] flex items-center justify-center",
      },
      liveFeedbackMsg,
      submitErrorMsg,
    );

    const localSubmitBtn = el(
      "button",
      {
        id: "btn-submit-guess",
        className: SUBMIT_BTN_BLOCKED_CLASS,
        attrs: { type: "submit", "aria-disabled": "true" },
      },
      icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
      el("span", { text: isEditingSubmitted ? "עדכן שם!" : "שלח שם!" }),
    );
    submitBtn = localSubmitBtn;

    const setSendingVisualState = (sending: boolean): void => {
      if (sending) {
        localSubmitBtn.disabled = true;
        localSubmitBtn.setAttribute("aria-busy", "true");
        localSubmitBtn.replaceChildren(
          icon(LoaderCircle, "w-5 h-5 animate-spin"),
          el("span", { text: "שולח..." }),
        );
        if (guessInput) {
          guessInput.disabled = true;
        }
      } else {
        const locked = !canEditSubmitted();
        localSubmitBtn.disabled = locked;
        localSubmitBtn.removeAttribute("aria-busy");
        localSubmitBtn.replaceChildren(
          icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
          el("span", { text: isEditingSubmitted ? "עדכן שם!" : "שלח שם!" }),
        );
        if (guessInput) {
          guessInput.disabled = locked;
        }
      }
    };

    const syncSubmitButtonState = (canSubmit: boolean): void => {
      if (canSubmit) {
        localSubmitBtn.removeAttribute("aria-disabled");
        localSubmitBtn.className = SUBMIT_BTN_READY_CLASS;
      } else {
        localSubmitBtn.setAttribute("aria-disabled", "true");
        localSubmitBtn.className = SUBMIT_BTN_BLOCKED_CLASS;
      }
    };

    guessInput = el("input", {
      id: "inp-guess",
      className:
        "w-full min-h-[60px] rounded-2xl bg-slate-950/85 border-2 border-slate-600/80 px-4 text-center text-2xl sm:text-3xl font-black text-white placeholder:text-slate-500 placeholder:text-lg placeholder:font-medium transition",
      attrs: {
        type: "text",
        dir: "rtl",
        lang: "he",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
        enterkeyhint: "send",
        maxlength: "30",
        placeholder: "הקלידו שם פרטי בעברית...",
        "aria-describedby": "live-constraint-feedback",
      },
    });
    guessInput.value = initialValue;

    const clearLiveFeedback = (): void => {
      if (!liveFeedbackMsg.hidden || liveFeedbackMsg.textContent) {
        liveFeedbackMsg.hidden = true;
        liveFeedbackMsg.textContent = "";
      }
    };

    const updateLiveFeedback = (rawValue: string): void => {
      if (!rawValue.trim()) {
        clearLiveFeedback();
        syncSubmitButtonState(false);
        return;
      }
      const result = validateLiveInput(rawValue, initialRoom.constraint);
      syncSubmitButtonState(result.canSubmit);
      liveFeedbackMsg.textContent = result.message;
      liveFeedbackMsg.className = `${LIVE_FEEDBACK_BASE_CLASS} ${getLiveFeedbackToneClass(result)}`;
      liveFeedbackMsg.hidden = false;
    };

    const clearSubmitError = (): void => {
      if (!submitErrorMsg.hidden || submitErrorMsg.textContent) {
        submitErrorMsg.hidden = true;
        submitErrorMsg.textContent = "";
      }
      setFieldError(guessInput, "submit-error-msg", false);
    };

    // Show spoiler-free syntax and deterministic-constraint feedback while typing;
    // NEVER query NAMES_DB or reveal dictionary membership.
    guessInput.addEventListener("input", () => {
      if (!submitErrorMsg.hidden || guessInput?.getAttribute("aria-invalid") === "true") {
        clearSubmitError();
      }
      if (guessInput) {
        updateLiveFeedback(guessInput.value);
      }
    });

    const showSubmitError = (msg: string): void => {
      clearLiveFeedback();
      submitErrorMsg.textContent = msg;
      submitErrorMsg.hidden = false;
      setFieldError(guessInput, "submit-error-msg", true);
      guessInput?.focus();
    };

    const handleSendFailure = (msg: string): void => {
      clearSendTimeout();
      if (submitState === "locked") return;
      submitState = "idle";
      setSendingVisualState(false);
      showSubmitError(msg);
    };

    const form = el(
      "form",
      {
        className: "glass-card rounded-3xl p-5 sm:p-6 space-y-3.5",
        attrs: { novalidate: true },
        on: {
          submit: (ev) => {
            ev.preventDefault();
            if (
              !guessInput ||
              guessInput.disabled ||
              !canEditSubmitted() ||
              submitState !== "idle"
            ) {
              return;
            }
            if (hasSubmittedLocally && !isEditingSubmitted) return;
            const raw = guessInput.value.trim();
            const result = validateLiveInput(raw, initialRoom.constraint);

            if (!result.canSubmit) {
              syncSubmitButtonState(false);
              showSubmitError(result.message);
              return;
            }

            clearLiveFeedback();
            clearSubmitError();
            submittedGuessText = raw;

            let submitOutcome: boolean | Promise<boolean> | void;
            try {
              submitOutcome = callbacks.onSubmitGuess(raw);
            } catch {
              handleSendFailure("שליחת הניחוש נכשלה. בדקו את החיבור ונסו שוב.");
              return;
            }

            if (submitOutcome === undefined || submitOutcome === true) {
              renderLockedSubmissionCard(raw);
              return;
            }

            if (submitOutcome === false) {
              handleSendFailure("שליחת הניחוש נכשלה. בדקו את החיבור ונסו שוב.");
              return;
            }

            // Asynchronous delivery confirmation
            submitState = "sending";
            setSendingVisualState(true);
            pendingSubmitToken += 1;
            const token = pendingSubmitToken;

            clearSendTimeout();
            sendTimeoutHandle = setTimeout(() => {
              sendTimeoutHandle = null;
              if (token !== pendingSubmitToken || submitState !== "sending") return;
              handleSendFailure("לא התקבל אישור מהמארח. נסו לשלוח שוב.");
            }, GUESS_SEND_TIMEOUT_MS);

            void Promise.resolve(submitOutcome).then(
              (delivered) => {
                if (token !== pendingSubmitToken || submitState !== "sending") return;
                if (delivered) {
                  renderLockedSubmissionCard(raw);
                } else {
                  handleSendFailure("שליחת הניחוש נכשלה. בדקו את החיבור ונסו שוב.");
                }
              },
              () => {
                if (token !== pendingSubmitToken || submitState !== "sending") return;
                handleSendFailure("שליחת הניחוש נכשלה. בדקו את החיבור ונסו שוב.");
              },
            );
          },
        },
      },
      el("label", {
        className: "sr-only",
        text: "הקלידו שם פרטי בעברית",
        attrs: { for: "inp-guess" },
      }),
      guessInput,
      feedbackSlot,
      localSubmitBtn,
    );

    if (initialValue.trim()) {
      updateLiveFeedback(initialValue);
    }

    guessCardSlot.replaceChildren(form);
    syncInteractiveLockState();
  };

  const renderLockedSubmissionCard = (guessText: string): void => {
    clearSendTimeout();
    pendingSubmitToken += 1;
    hasSubmittedLocally = true;
    submitState = "locked";
    isEditingSubmitted = false;
    guessInput = null;
    submitBtn = null;
    submittedCountHint = el("p", {
      className: "text-sm text-slate-300 font-medium",
      text: latestSubmittedCountHintText,
    });

    editGuessBtn = el(
      "button",
      {
        id: "btn-edit-guess",
        className:
          "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button", disabled: !canEditSubmitted() },
        on: {
          click: () => {
            if (!canEditSubmitted()) return;
            isEditingSubmitted = true;
            submitState = "idle";
            renderGuessForm(submittedGuessText);
            if (guessInput && !guessInput.disabled) {
              guessInput.focus();
              const len = guessInput.value.length;
              guessInput.setSelectionRange(len, len);
            }
          },
        },
      },
      icon(Pencil, "w-4 h-4 text-amber-300"),
      el("span", { text: "ערוך ניחוש" }),
    );

    guessCardSlot.replaceChildren(
      el(
        "section",
        {
          className:
            "glass-card rounded-3xl p-6 text-center space-y-3 border border-emerald-400/35",
          attrs: { role: "status", "aria-live": "polite" },
        },
        el(
          "div",
          {
            className:
              "w-14 h-14 mx-auto rounded-2xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 flex items-center justify-center",
          },
          icon(Lock, "w-7 h-7"),
        ),
        el("h2", {
          className: "text-xl font-black text-white",
          text: "הניחוש נשלח! 🔒",
        }),
        el("div", {
          className:
            "inline-block px-5 py-2 rounded-2xl bg-slate-950/80 border border-slate-700 text-2xl font-black text-amber-300",
          text: guessText,
        }),
        submittedCountHint,
        el("div", { className: "pt-1 flex justify-center" }, editGuessBtn),
      ),
    );
  };

  if (localJoinedMidRound) {
    guessCardSlot.appendChild(
      el(
        "section",
        {
          className: "glass-card rounded-3xl p-6 text-center space-y-2.5",
        },
        el("h2", {
          className: "text-xl font-black text-amber-300",
          text: "הצטרפת באמצע הסיבוב!",
        }),
        el("p", {
          className: "text-sm text-slate-200 leading-relaxed",
          text: "תצפו בסיבוב הנוכחי ותשתתפו אוטומטית בסיבוב הבא.",
        }),
      ),
    );
  } else if (localCanPlay) {
    if (hasSubmittedLocally) {
      renderLockedSubmissionCard(submittedGuessText);
    } else {
      renderGuessForm();
    }
  }

  // Live Player Submission Chips (`#submission-status-chips`) — NEVER reveals guesses!
  const submittedCounter = el("span", {
    id: "submitted-counter",
    className: "text-xs font-bold text-slate-300",
  });

  const chipsGrid = el("div", {
    id: "submission-status-chips",
    className: "flex flex-wrap items-center justify-center gap-2",
    attrs: { "aria-live": "polite" },
  });

  // Host Round Controls: Pause/Resume, +15s Extension, Early-Finish CTA & Inline Two-Tap Confirmation Strip
  const pauseToggleBtn = isHost
    ? el(
        "button",
        {
          id: "btn-toggle-pause",
          className:
            "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
          attrs: { type: "button", "aria-pressed": "false" },
          on: { click: () => callbacks.onTogglePause?.() },
        },
        icon(Pause, "w-4 h-4 text-amber-300"),
        el("span", { text: "השהה סיבוב" }),
      )
    : null;

  const extendTimerBtn = isHost
    ? el(
        "button",
        {
          id: "btn-extend-timer",
          className:
            "min-h-[44px] px-4 rounded-xl bg-indigo-600/85 hover:bg-indigo-500 disabled:opacity-40 disabled:pointer-events-none border border-indigo-400/60 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 transition",
          attrs: { type: "button", "aria-label": "הוספת 15 שניות לסיבוב" },
          on: { click: () => callbacks.onExtendTimer?.() },
        },
        icon(Plus, "w-4 h-4 text-amber-300"),
        el("span", { text: "15 שנ׳" }),
      )
    : null;

  let pendingHumanCount = 0;
  let pendingBotCount = 0;
  let isConfirmingEarlyFinish = false;
  let confirmResetTimeout: number | null = null;

  const formatEarlyFinishLabel = (humansPending: number, botsPending: number): string => {
    if (humansPending > 0) {
      return humansPending === 1
        ? "סיים סיבוב מוקדם (נותר שחקן 1)"
        : `סיים סיבוב מוקדם (נותרו ${humansPending} שחקנים)`;
    }
    if (botsPending > 0) {
      return "זרז בוטים וסיים עכשיו";
    }
    return "סיים סיבוב עכשיו";
  };

  const formatConfirmWarningText = (humansPending: number, botsPending: number): string => {
    const humanPart =
      humansPending === 1
        ? "שחקן 1 טרם הגיש ויקבל 0 נק׳"
        : `${humansPending} שחקנים טרם הגישו ויקבלו 0 נק׳`;
    return botsPending > 0 ? `${humanPart} (הבוטים יושלמו אוטומטית)` : humanPart;
  };

  const formatConfirmButtonLabel = (humansPending: number): string =>
    humansPending === 1
      ? "אישור סיום: שחקן 1 יקבל 0 נק׳"
      : `אישור סיום: ${humansPending} שחקנים יקבלו 0 נק׳`;

  const earlyFinishLabel = isHost
    ? el("span", {
        text: "סיים סיבוב עכשיו",
      })
    : null;

  const earlyFinishConfirmWarningText = isHost ? el("span", { text: "" }) : null;
  const earlyFinishConfirmBtn = isHost
    ? el("button", {
        id: "btn-confirm-finish-round-early",
        className:
          "flex-1 min-h-[44px] py-2.5 px-4 rounded-2xl bg-rose-600 hover:bg-rose-500 active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none text-white text-sm font-bold shadow-lg shadow-rose-900/30 transition",
        attrs: { type: "button" },
      })
    : null;

  const earlyFinishCancelBtn = isHost
    ? el("button", {
        id: "btn-cancel-finish-round-early",
        className:
          "min-h-[44px] py-2.5 px-4 rounded-2xl bg-slate-800/90 hover:bg-slate-700 active:scale-[0.98] border border-white/10 text-slate-200 text-sm font-semibold transition shrink-0",
        attrs: { type: "button" },
        text: "ביטול",
      })
    : null;

  const earlyFinishConfirmBar =
    isHost && earlyFinishConfirmWarningText && earlyFinishConfirmBtn && earlyFinishCancelBtn
      ? el(
          "div",
          {
            id: "early-finish-confirm-bar",
            className: "w-full flex flex-col gap-2.5 pt-1",
            attrs: { hidden: true, role: "alert", "aria-live": "polite" },
          },
          el(
            "div",
            {
              className:
                "flex items-start gap-2 px-3.5 py-2.5 rounded-2xl bg-rose-500/10 border border-rose-400/25 text-rose-200 text-xs leading-relaxed",
            },
            icon(TriangleAlert, "w-4 h-4 text-rose-400 shrink-0 mt-0.5"),
            earlyFinishConfirmWarningText,
          ),
          el(
            "div",
            { className: "flex items-center gap-2.5" },
            earlyFinishConfirmBtn,
            earlyFinishCancelBtn,
          ),
        )
      : null;

  const clearConfirmResetTimeout = (): void => {
    if (confirmResetTimeout !== null) {
      window.clearTimeout(confirmResetTimeout);
      confirmResetTimeout = null;
    }
  };

  let earlyFinishBtn: HTMLButtonElement | null = null;

  const resetEarlyFinishConfirm = (): void => {
    clearConfirmResetTimeout();
    isConfirmingEarlyFinish = false;
    if (earlyFinishConfirmBar) {
      earlyFinishConfirmBar.hidden = true;
    }
    if (earlyFinishBtn) {
      earlyFinishBtn.hidden = false;
    }
  };

  const syncEarlyFinishCopy = (): void => {
    if (earlyFinishLabel) {
      earlyFinishLabel.textContent = formatEarlyFinishLabel(pendingHumanCount, pendingBotCount);
    }
    if (earlyFinishConfirmWarningText && pendingHumanCount > 0) {
      earlyFinishConfirmWarningText.textContent = formatConfirmWarningText(
        pendingHumanCount,
        pendingBotCount,
      );
    }
    if (earlyFinishConfirmBtn && pendingHumanCount > 0) {
      earlyFinishConfirmBtn.textContent = formatConfirmButtonLabel(pendingHumanCount);
    }
  };

  const enterEarlyFinishConfirm = (): void => {
    if (!earlyFinishBtn || !earlyFinishConfirmBar || isRoomFinalizing || pendingHumanCount <= 0) {
      return;
    }
    isConfirmingEarlyFinish = true;
    syncEarlyFinishCopy();
    earlyFinishBtn.hidden = true;
    earlyFinishConfirmBar.hidden = false;
    clearConfirmResetTimeout();
    confirmResetTimeout = window.setTimeout(() => {
      resetEarlyFinishConfirm();
    }, 5000);
  };

  if (isHost && earlyFinishLabel) {
    earlyFinishBtn = el(
      "button",
      {
        id: "btn-finish-round-early",
        className:
          "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button", disabled: true },
        on: {
          click: () => {
            if (isRoomFinalizing || earlyFinishBtn?.disabled) return;
            if (pendingHumanCount > 0) {
              enterEarlyFinishConfirm();
            } else {
              callbacks.onFinishRoundEarly();
            }
          },
        },
      },
      icon(SkipForward, "w-4 h-4 text-amber-300 rtl:scale-x-[-1] shrink-0"),
      earlyFinishLabel,
    );
  }

  if (earlyFinishCancelBtn) {
    earlyFinishCancelBtn.addEventListener("click", () => {
      resetEarlyFinishConfirm();
    });
  }

  if (earlyFinishConfirmBtn) {
    earlyFinishConfirmBtn.addEventListener("click", () => {
      if (isRoomFinalizing) return;
      resetEarlyFinishConfirm();
      callbacks.onFinishRoundEarly();
    });
  }

  const progressCard = el(
    "section",
    { className: "glass-card w-full rounded-3xl p-4 sm:p-5 space-y-3" },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      el("h2", {
        className: "text-sm font-black text-white",
        text:
          isHost && !initialRoom.settings.hostPlays ? "סטטוס שחקנים בזמן אמת" : "התקדמות הסיבוב",
      }),
      submittedCounter,
    ),
    chipsGrid,
    isHost
      ? el(
          "div",
          { className: "pt-1 flex flex-col items-center w-full gap-2.5" },
          el(
            "div",
            { className: "flex flex-wrap items-center justify-center gap-2.5" },
            pauseToggleBtn,
            extendTimerBtn,
            earlyFinishBtn,
          ),
          earlyFinishConfirmBar,
        )
      : null,
  );

  // Paused Banner (shown in-place on all screens when `room.isPaused && !isFinalizing`)
  const pausedBanner = el(
    "div",
    {
      id: "paused-banner",
      className:
        "w-full rounded-2xl border border-amber-400/50 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-100 flex items-center justify-center gap-2.5",
      attrs: { role: "status", "aria-live": "polite", hidden: true },
    },
    icon(Pause, "w-4 h-4 text-amber-300 shrink-0"),
    el("span", {
      text: isHost
        ? "הסיבוב מושהה — לחצו על ״המשך סיבוב״ כדי להמשיך"
        : "הסיבוב מושהה על ידי המארח — ממתינים להמשך...",
    }),
  );

  // Screen-reader polite status region for pause/resume/+15s transitions
  const roundControlSrStatus = el("div", {
    id: "round-control-sr-status",
    className: "sr-only",
    attrs: { "aria-live": "polite", "aria-atomic": "true" },
  });

  // Finalizing Banner (shown in-place when `phase === "finalizing"`)
  const finalizingBanner = el(
    "div",
    {
      id: "finalizing-banner",
      className:
        "w-full rounded-2xl border border-amber-400/45 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-200 flex items-center justify-center gap-2.5",
      attrs: { role: "status", "aria-live": "polite", hidden: true },
    },
    icon(LoaderCircle, "w-4 h-4 animate-spin text-amber-300"),
    el("span", { text: "בודק שמות במאגר הלמ״ס ומחשב נקודות..." }),
  );

  const main = el(
    "div",
    {
      className:
        "relative z-10 flex-1 w-full max-w-2xl mx-auto px-4 pb-10 pt-2 flex flex-col items-center gap-4",
    },
    topStrip,
    constraintBanner,
    pausedBanner,
    finalizingBanner,
    roundControlSrStatus,
    localCanPlay || localJoinedMidRound ? guessCardSlot : null,
    progressCard,
  );

  let alertedUrgent = false;
  let lastAriaSecs = initialSecs;
  let lastAriaMaxSecs = initialMaxSecs;

  const syncEarlyFinishAvailability = (): void => {
    if (!earlyFinishBtn) return;
    if (isRoomFinalizing || currentPhase !== "input" || latestRemainingMs <= 0) {
      earlyFinishBtn.disabled = true;
      return;
    }
    const enableEarly =
      isRoomPaused ||
      lastElapsedMs >= 5000 ||
      (initialRoom.settings.hostPlays && hasSubmittedLocally);
    earlyFinishBtn.disabled = !enableEarly;
  };

  const updateTimer = (remainingMs: number, totalMs: number): void => {
    latestRemainingMs = Math.max(0, remainingMs);
    const secs = Math.max(0, Math.ceil(latestRemainingMs / 1000));
    timerSecondsEl.textContent = String(secs);

    const maxSecs =
      totalMs > 0
        ? Math.max(1, Math.ceil(totalMs / 1000))
        : Math.max(1, Math.round(initialRoom.settings.roundDurationSec));
    if (maxSecs !== lastAriaMaxSecs) {
      lastAriaMaxSecs = maxSecs;
      timerProgressBar.setAttribute("aria-valuemax", String(maxSecs));
    }
    if (secs !== lastAriaSecs) {
      lastAriaSecs = secs;
      timerProgressBar.setAttribute("aria-valuenow", String(secs));
      timerProgressBar.setAttribute("aria-valuetext", `${secs} שניות`);
    }

    const pct = totalMs > 0 ? Math.max(0, Math.min(100, (latestRemainingMs / totalMs) * 100)) : 0;
    timerBarFill.style.width = `${pct.toFixed(1)}%`;

    if (secs > 5) {
      alertedUrgent = false;
    }

    const isUrgent = !isRoomPaused && secs <= 5 && secs > 0;
    if (isRoomPaused) {
      timerPill.className =
        "inline-flex items-center gap-2 px-4 py-2 rounded-2xl border border-amber-400/65 bg-amber-500/20 text-amber-100 transition-colors";
      timerBarFill.className =
        "h-full rounded-full bg-gradient-to-l from-amber-400 via-amber-500 to-amber-400 transition-[width] duration-150 ease-linear";
    } else if (isUrgent) {
      timerPill.className =
        "timer-urgent inline-flex items-center gap-2 px-4 py-2 rounded-2xl border border-rose-400/70 bg-rose-500/20 text-rose-100 transition-colors";
      timerBarFill.className =
        "h-full rounded-full bg-gradient-to-l from-rose-500 to-amber-500 transition-[width] duration-150 ease-linear";
      if (!alertedUrgent) {
        alertedUrgent = true;
        timerSrAlert.textContent = "נותרו 5 שניות לסיום הסיבוב!";
      }
    } else {
      timerPill.className =
        "inline-flex items-center gap-2 px-4 py-2 rounded-2xl glass-pill border border-indigo-400/35 text-white transition-colors";
      timerBarFill.className =
        "h-full rounded-full bg-gradient-to-l from-amber-400 via-pink-500 to-violet-500 transition-[width] duration-150 ease-linear";
    }

    lastElapsedMs = Math.max(0, totalMs - latestRemainingMs);
    syncInteractiveLockState();
    syncEarlyFinishAvailability();
  };

  const renderPlayerChips = (room: RoomState, focusConfirmForId?: string): void => {
    const activePlayers: Player[] = Object.values(room.players).filter((p) => !p.joinedMidRound);
    const submittedSet = new Set(room.submittedPlayerIds);

    if (confirmingKickPlayerId !== null) {
      const target = activePlayers.find((p) => p.id === confirmingKickPlayerId);
      const targetDisconnected = Boolean(target && !target.connected && !target.isBot);
      if (!target || target.isHost || targetDisconnected) {
        resetKickConfirm();
      }
    }

    const frag = document.createDocumentFragment();
    for (const player of activePlayers) {
      const done = submittedSet.has(player.id);
      const disconnected = !player.connected && !player.isBot;
      const isConfirmingKick =
        isHost && !player.isHost && !disconnected && confirmingKickPlayerId === player.id;

      const chipTone = isConfirmingKick
        ? "border-rose-400/70 bg-rose-500/15 text-rose-100"
        : done
          ? "border-emerald-400/45 bg-emerald-500/15 text-emerald-100"
          : disconnected
            ? "border-rose-400/40 bg-rose-500/10 text-rose-200"
            : "border-slate-700/80 bg-slate-900/70 text-slate-200";

      const kickMidRoundBtn =
        isHost && !player.isHost
          ? disconnected
            ? el(
                "button",
                {
                  className:
                    "min-h-[44px] min-w-[44px] -my-2 -me-2 rounded-xl hover:bg-rose-500/25 text-rose-200 inline-flex items-center justify-center transition",
                  attrs: {
                    type: "button",
                    "aria-label": `הסרת שחקן מנותק ${player.nickname}`,
                    title: "הסרת שחקן מנותק",
                  },
                  dataset: { kickPlayerId: player.id },
                  on: {
                    click: () => {
                      resetKickConfirm();
                      callbacks.onKickPlayer(player.id);
                    },
                  },
                },
                icon(X, "w-4 h-4"),
              )
            : isConfirmingKick
              ? el(
                  "button",
                  {
                    className:
                      "min-h-[44px] px-3 -my-2 -me-1 rounded-xl bg-rose-600 hover:bg-rose-500 border border-rose-400/60 text-white text-xs font-black inline-flex items-center justify-center whitespace-nowrap transition",
                    attrs: {
                      type: "button",
                      "aria-label": `אישור הסרת ${player.nickname}`,
                    },
                    dataset: { confirmKickPlayerId: player.id },
                    on: {
                      click: () => {
                        resetKickConfirm();
                        callbacks.onKickPlayer(player.id);
                      },
                    },
                  },
                  "אשר הסרה",
                )
              : el(
                  "button",
                  {
                    className:
                      "min-h-[44px] min-w-[44px] -my-2 -me-2 rounded-xl text-slate-300 hover:text-rose-200 hover:bg-rose-500/25 inline-flex items-center justify-center transition",
                    attrs: {
                      type: "button",
                      "aria-label": `הסרת שחקן ${player.nickname}`,
                      title: "הסרת שחקן",
                    },
                    dataset: { kickPlayerId: player.id },
                    on: {
                      click: () => {
                        confirmingKickPlayerId = player.id;
                        clearKickConfirmResetTimer();
                        kickConfirmResetTimer = setTimeout(() => {
                          confirmingKickPlayerId = null;
                          kickConfirmResetTimer = null;
                          renderPlayerChips(latestRoom);
                        }, KICK_CONFIRM_RESET_MS);
                        renderPlayerChips(latestRoom, player.id);
                      },
                    },
                  },
                  icon(X, "w-4 h-4"),
                )
          : null;

      frag.appendChild(
        el(
          "div",
          {
            className: `inline-flex items-center gap-2 px-3 py-1.5 rounded-2xl border text-sm font-bold ${chipTone}`,
            dataset: { playerChipId: player.id },
          },
          createPlayerAvatarBadge(player, { size: "xs" }),
          done
            ? icon(Check, "w-4 h-4 text-emerald-300 shrink-0")
            : el("span", {
                className: `w-2 h-2 rounded-full shrink-0 ${disconnected ? "bg-rose-400" : "bg-amber-400 animate-pulse"}`,
                attrs: { "aria-hidden": "true" },
              }),
          el("span", {
            className: "truncate max-w-[140px]",
            text: player.nickname,
          }),
          done || disconnected
            ? el("span", {
                className: "text-xs opacity-80",
                text: done ? "הוגש" : "מנותק",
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
                  text: "ממתין להגשה",
                }),
              ),
          kickMidRoundBtn,
        ),
      );
    }
    chipsGrid.replaceChildren(frag);

    if (focusConfirmForId) {
      chipsGrid
        .querySelector<HTMLButtonElement>(`[data-confirm-kick-player-id="${focusConfirmForId}"]`)
        ?.focus();
    }
  };

  const patchRoom = (room: RoomState): void => {
    latestRoom = room;
    currentPhase = room.phase;
    if (room.phase === "finalizing" || room.roundRemainingMs <= 0) {
      latestRemainingMs = 0;
    } else if (room.isPaused || latestRemainingMs === 0) {
      latestRemainingMs = room.roundRemainingMs;
    }

    const activePlayers: Player[] = Object.values(room.players).filter((p) => !p.joinedMidRound);
    const submittedSet = new Set(room.submittedPlayerIds);

    // If local player's submission came back via SYNC_ROOM (e.g., after reconnect), lock cleanly —
    // never tear down `#inp-guess` if the player is actively editing a submitted guess!
    const currentSubmission = localPlayerId
      ? getOwnRecordValue(room.submissions[room.round], localPlayerId)
      : undefined;
    if (
      localPlayerId &&
      !hasSubmittedLocally &&
      !isEditingSubmitted &&
      (submittedSet.has(localPlayerId) || Boolean(currentSubmission))
    ) {
      hasSubmittedLocally = true;
      submittedGuessText = currentSubmission?.rawName || submittedGuessText || "נשלח";
      renderLockedSubmissionCard(submittedGuessText);
    }

    const submittedCount = activePlayers.filter((p) => submittedSet.has(p.id)).length;
    submittedCounter.textContent = `הוגשו ${submittedCount} מתוך ${activePlayers.length}`;

    latestSubmittedCountHintText = `${submittedCount} מתוך ${activePlayers.length} שחקנים כבר הגישו`;
    if (submittedCountHint) {
      submittedCountHint.textContent = latestSubmittedCountHintText;
    }

    renderPlayerChips(room);

    const isFinalizing = room.phase === "finalizing" || room.isFinalizingRound;
    const isPaused = Boolean(room.isPaused) && !isFinalizing;
    isRoomFinalizing = isFinalizing;
    isRoomPaused = isPaused;
    pendingHumanCount = activePlayers.filter(
      (p) => !p.isBot && p.connected && !submittedSet.has(p.id),
    ).length;
    pendingBotCount = activePlayers.filter((p) => p.isBot && !submittedSet.has(p.id)).length;

    if (isConfirmingEarlyFinish && (pendingHumanCount === 0 || isFinalizing)) {
      resetEarlyFinishConfirm();
    }
    syncEarlyFinishCopy();

    finalizingBanner.hidden = !isFinalizing;
    pausedBanner.hidden = !isPaused;
    syncInteractiveLockState();

    if (pauseToggleBtn) {
      pauseToggleBtn.disabled = isFinalizing;
      pauseToggleBtn.setAttribute("aria-pressed", String(isPaused));
      if (isPaused) {
        pauseToggleBtn.className =
          "min-h-[44px] px-4 rounded-xl bg-emerald-600/90 hover:bg-emerald-500 disabled:opacity-40 disabled:pointer-events-none border border-emerald-400/70 text-white text-sm font-bold inline-flex items-center justify-center gap-2 transition";
        pauseToggleBtn.replaceChildren(
          icon(Play, "w-4 h-4 text-white"),
          el("span", { text: "המשך סיבוב" }),
        );
      } else {
        pauseToggleBtn.className =
          "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition";
        pauseToggleBtn.replaceChildren(
          icon(Pause, "w-4 h-4 text-amber-300"),
          el("span", { text: "השהה סיבוב" }),
        );
      }
    }
    const baseDurationMs = room.settings.roundDurationSec * 1000;
    const effectiveTotalMs =
      room.roundTotalDurationMs > 0 ? room.roundTotalDurationMs : baseDurationMs;
    const extensionsUsed = Math.floor(
      Math.max(0, effectiveTotalMs - baseDurationMs) / ROUND_EXTENSION_MS,
    );

    if (extendTimerBtn) {
      const maxedOut = extensionsUsed >= MAX_ROUND_EXTENSIONS;
      extendTimerBtn.disabled = isFinalizing || maxedOut;
      extendTimerBtn.title = maxedOut
        ? "הגעתם למקסימום ההארכות לסיבוב (+45 שנ׳)"
        : "הוספת 15 שניות לסיבוב";
    }

    if (earlyFinishConfirmBtn) {
      earlyFinishConfirmBtn.disabled = isFinalizing;
    }

    syncEarlyFinishAvailability();

    if (isPaused !== prevPausedForSr) {
      prevPausedForSr = isPaused;
      roundControlSrStatus.textContent = isPaused ? "הסיבוב הושהה" : "הסיבוב חודש";
    } else if (effectiveTotalMs > prevTotalDurationMs) {
      roundControlSrStatus.textContent = "נוספו 15 שניות לסיבוב";
    }
    prevTotalDurationMs = effectiveTotalMs;
  };

  patchRoom(initialRoom);

  return {
    element: main,
    updateTimer,
    patchRoom,
    focusInput: () => {
      if (guessInput && !guessInput.disabled) {
        guessInput.focus();
      }
    },
    dispose: () => {
      clearConfirmResetTimeout();
      clearKickConfirmResetTimer();
      clearSendTimeout();
      pendingSubmitToken += 1;
    },
  };
}
