/**
 * Active Input & Finalizing Screen (`room.phase === "input" | "finalizing"`).
 *
 * CRITICAL GUARANTEE (Fixes #6 P0-2 & P0-3):
 * - Mounted ONCE per round when entering `input`.
 * - `#inp-guess` is NEVER destroyed or recreated on timer ticks or incoming `SYNC_ROOM` packets!
 * - Timer (`#timer-seconds`, `#timer-bar-fill`), submission chips (`#submission-status-chips`),
 *   host early-finish enablement, and `finalizing` overlay patch strictly in-place.
 */

import { Check, Clock, Loader2, Lock, Send, SkipForward, Sparkles, X } from "lucide";
import { getConstraintById, validateLiveInput } from "@/engine";
import type { AppRole, LiveInputValidation, Player, RoomState } from "@/types";
import { el, icon, setFieldError } from "../dom";

const LIVE_FEEDBACK_BASE_CLASS = "text-xs sm:text-sm font-bold text-center";
const SUBMIT_BTN_BASE_CLASS =
  "w-full min-h-[54px] rounded-2xl disabled:opacity-45 disabled:pointer-events-none font-black text-lg px-5 inline-flex items-center justify-center gap-2 transition";
const SUBMIT_BTN_READY_CLASS = `${SUBMIT_BTN_BASE_CLASS} btn-primary-glow text-white`;
const SUBMIT_BTN_BLOCKED_CLASS = `${SUBMIT_BTN_BASE_CLASS} bg-slate-800/80 border border-slate-700/80 text-slate-300 hover:bg-slate-800`;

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
}

export interface InputView {
  element: HTMLElement;
  updateTimer: (remainingMs: number, totalMs: number) => void;
  patchRoom: (room: RoomState) => void;
  focusInput: () => void;
  dispose?: () => void;
}

const GUESS_SEND_TIMEOUT_MS = 8_000;

export function createInputScreen(
  initialRoom: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  callbacks: InputCallbacks,
): InputView {
  const isHost = role === "host";
  const constraint = getConstraintById(initialRoom.constraint);
  const localPlayer = localPlayerId ? initialRoom.players[localPlayerId] : undefined;
  const localCanPlay = Boolean(localPlayer && !localPlayer.joinedMidRound);
  const localJoinedMidRound = Boolean(localPlayer && localPlayer.joinedMidRound);

  let hasSubmittedLocally = Boolean(
    localPlayerId && initialRoom.submissions[initialRoom.round]?.[localPlayerId],
  );
  let submitState: "idle" | "sending" | "locked" = hasSubmittedLocally ? "locked" : "idle";
  let isFinalizingRoom = initialRoom.phase === "finalizing";
  let pendingSubmitToken = 0;
  let sendTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let submittedGuessText =
    (localPlayerId && initialRoom.submissions[initialRoom.round]?.[localPlayerId]?.rawName) || "";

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

  const initialMaxSecs = Math.max(1, Math.round(initialRoom.settings.roundDurationSec));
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
    el("div", {
      className: "text-xl sm:text-2xl font-black text-white",
      text: constraint.label,
    }),
    el("p", {
      className: "text-sm text-slate-200",
      text: constraint.description,
    }),
  );

  // Guess Card Slot (only swaps ONCE when player submission is confirmed; NEVER touched on sync/timer ticks!)
  const guessCardSlot = el("div", { id: "guess-card-slot", className: "w-full" });
  let guessInput: HTMLInputElement | null = null;
  let submitBtn: HTMLButtonElement | null = null;
  let submittedCountHint: HTMLElement | null = null;

  const renderLockedSubmissionCard = (guessText: string): void => {
    clearSendTimeout();
    pendingSubmitToken += 1;
    hasSubmittedLocally = true;
    submitState = "locked";
    submittedCountHint = el("p", {
      className: "text-sm text-slate-300 font-medium",
      text: "ממתינים לשאר השחקנים...",
    });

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
      ),
    );
    guessInput = null;
    submitBtn = null;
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

      const submitBtnEl = el(
        "button",
        {
          id: "btn-submit-guess",
          className: SUBMIT_BTN_BLOCKED_CLASS,
          attrs: { type: "submit", "aria-disabled": "true" },
        },
        icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
        el("span", { text: "שלח שם!" }),
      );
      submitBtn = submitBtnEl;

      const setSendingVisualState = (sending: boolean): void => {
        if (sending) {
          submitBtnEl.disabled = true;
          submitBtnEl.setAttribute("aria-busy", "true");
          submitBtnEl.replaceChildren(
            icon(Loader2, "w-5 h-5 animate-spin"),
            el("span", { text: "שולח..." }),
          );
          if (guessInput) {
            guessInput.disabled = true;
          }
        } else {
          submitBtnEl.disabled = isFinalizingRoom;
          submitBtnEl.removeAttribute("aria-busy");
          submitBtnEl.replaceChildren(
            icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
            el("span", { text: "שלח שם!" }),
          );
          if (guessInput) {
            guessInput.disabled = isFinalizingRoom;
          }
        }
      };

      const syncSubmitButtonState = (canSubmit: boolean): void => {
        if (canSubmit) {
          submitBtnEl.removeAttribute("aria-disabled");
          submitBtnEl.className = SUBMIT_BTN_READY_CLASS;
        } else {
          submitBtnEl.setAttribute("aria-disabled", "true");
          submitBtnEl.className = SUBMIT_BTN_BLOCKED_CLASS;
        }
      };

      guessInput = el("input", {
        id: "inp-guess",
        className:
          "w-full min-h-[60px] rounded-2xl bg-slate-950/85 border-2 border-slate-600/80 focus:border-amber-400 px-4 text-center text-2xl sm:text-3xl font-black text-white placeholder:text-slate-500 placeholder:text-lg placeholder:font-medium transition",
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
                hasSubmittedLocally ||
                submitState !== "idle" ||
                isFinalizingRoom
              ) {
                return;
              }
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
        submitBtnEl,
      );

      guessCardSlot.appendChild(form);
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

  // Host Early-Finish CTA
  const earlyFinishBtn = isHost
    ? el(
        "button",
        {
          id: "btn-finish-round-early",
          className:
            "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
          attrs: { type: "button", disabled: true },
          on: { click: () => callbacks.onFinishRoundEarly() },
        },
        icon(SkipForward, "w-4 h-4 text-amber-300 rtl:scale-x-[-1]"),
        el("span", { text: "סיים סיבוב עכשיו" }),
      )
    : null;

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
    earlyFinishBtn ? el("div", { className: "pt-1 flex justify-center" }, earlyFinishBtn) : null,
  );

  // Finalizing Banner (shown in-place when `phase === "finalizing"`)
  const finalizingBanner = el(
    "div",
    {
      id: "finalizing-banner",
      className:
        "w-full rounded-2xl border border-amber-400/45 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-200 flex items-center justify-center gap-2.5",
      attrs: { role: "status", "aria-live": "polite", hidden: true },
    },
    icon(Loader2, "w-4 h-4 animate-spin text-amber-300"),
    el("span", { text: "בודק שמות במאגר הלמ״ס ומחשב נקודות..." }),
  );

  const main = el(
    "main",
    {
      className:
        "relative z-10 flex-1 w-full max-w-2xl mx-auto px-4 pb-10 pt-2 flex flex-col items-center gap-4",
    },
    topStrip,
    constraintBanner,
    finalizingBanner,
    localCanPlay || localJoinedMidRound ? guessCardSlot : null,
    progressCard,
  );

  let alertedUrgent = false;
  let lastAriaSecs = initialSecs;
  let lastAriaMaxSecs = initialMaxSecs;

  const updateTimer = (remainingMs: number, totalMs: number): void => {
    const secs = Math.max(0, Math.ceil(remainingMs / 1000));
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

    const pct = totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : 0;
    timerBarFill.style.width = `${pct.toFixed(1)}%`;

    const isUrgent = secs <= 5 && secs > 0;
    if (isUrgent) {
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

    if (earlyFinishBtn) {
      const elapsedMs = Math.max(0, totalMs - remainingMs);
      const enableEarly =
        elapsedMs >= 5000 || (initialRoom.settings.hostPlays && hasSubmittedLocally);
      earlyFinishBtn.disabled = !enableEarly;
    }
  };

  const patchRoom = (room: RoomState): void => {
    const activePlayers: Player[] = Object.values(room.players).filter((p) => !p.joinedMidRound);
    const submittedSet = new Set(room.submittedPlayerIds);

    // If local player's submission came back via SYNC_ROOM (e.g., after reconnect), lock cleanly
    if (
      localPlayerId &&
      !hasSubmittedLocally &&
      (submittedSet.has(localPlayerId) || Boolean(room.submissions[room.round]?.[localPlayerId]))
    ) {
      hasSubmittedLocally = true;
      submittedGuessText =
        room.submissions[room.round]?.[localPlayerId]?.rawName || submittedGuessText || "נשלח";
      renderLockedSubmissionCard(submittedGuessText);
    }

    const submittedCount = activePlayers.filter((p) => submittedSet.has(p.id)).length;
    submittedCounter.textContent = `הוגשו ${submittedCount} מתוך ${activePlayers.length}`;

    if (submittedCountHint) {
      submittedCountHint.textContent = `${submittedCount} מתוך ${activePlayers.length} שחקנים כבר הגישו`;
    }

    const frag = document.createDocumentFragment();
    for (const player of activePlayers) {
      const done = submittedSet.has(player.id);
      const disconnected = !player.connected && !player.isBot;

      const chipTone = done
        ? "border-emerald-400/45 bg-emerald-500/15 text-emerald-100"
        : disconnected
          ? "border-rose-400/40 bg-rose-500/10 text-rose-200"
          : "border-slate-700/80 bg-slate-900/70 text-slate-200";

      const kickMidRoundBtn =
        isHost && disconnected && !player.isHost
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
                on: { click: () => callbacks.onKickPlayer(player.id) },
              },
              icon(X, "w-4 h-4"),
            )
          : null;

      frag.appendChild(
        el(
          "div",
          {
            className: `inline-flex items-center gap-2 px-3.5 py-2 rounded-2xl border text-sm font-bold ${chipTone}`,
          },
          done
            ? icon(Check, "w-4 h-4 text-emerald-300 shrink-0")
            : el("span", {
                className: `w-2 h-2 rounded-full shrink-0 ${disconnected ? "bg-rose-400" : "bg-amber-400 animate-pulse"}`,
              }),
          el("span", {
            className: "truncate max-w-[140px]",
            text: player.nickname,
          }),
          el("span", {
            className: "text-xs opacity-80",
            text: done ? "הוגש" : disconnected ? "מנותק" : "...",
          }),
          kickMidRoundBtn,
        ),
      );
    }
    chipsGrid.replaceChildren(frag);

    const isFinalizing = room.phase === "finalizing";
    isFinalizingRoom = isFinalizing;
    finalizingBanner.hidden = !isFinalizing;
    if (isFinalizing) {
      if (guessInput) {
        guessInput.disabled = true;
      }
      if (submitBtn) {
        submitBtn.disabled = true;
      }
    }
    if (earlyFinishBtn && isFinalizing) {
      earlyFinishBtn.disabled = true;
    }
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
      clearSendTimeout();
      pendingSubmitToken += 1;
    },
  };
}
