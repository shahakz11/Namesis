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
  Eye,
  LoaderCircle,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Send,
  SkipForward,
  Sparkles,
  TriangleAlert,
  X,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById, validateLiveInput } from "@/engine";
import {
  type AppRole,
  getOwnRecordValue,
  type LiveInputValidation,
  type Player,
  type RoomState,
  resolveGameCountry,
} from "@/types";
import { announceAssertive, announcePolite } from "../announcer";
import { createPlayerAvatarBadge } from "../components/avatarBadge";
import { createRecoveryActionButton, createRecoveryBanner } from "../components/recoveryBanner";
import {
  el,
  focusFirstAvailable,
  icon,
  isFocusWithin,
  mutateContainerPreservingFocus,
  setFieldError,
  transferFocusIfContained,
} from "../dom";

const LIVE_FEEDBACK_BASE_CLASS = "text-xs sm:text-sm font-bold text-center";
const SUBMIT_BTN_BASE_CLASS =
  "w-full min-h-[54px] rounded-2xl disabled:opacity-45 disabled:pointer-events-none font-black text-lg px-5 inline-flex items-center justify-center gap-2 transition";
const SUBMIT_BTN_READY_CLASS = `${SUBMIT_BTN_BASE_CLASS} btn-primary-glow text-white`;
const SUBMIT_BTN_BLOCKED_CLASS = `${SUBMIT_BTN_BASE_CLASS} bg-slate-800/80 border border-slate-700/80 text-slate-300 hover:bg-slate-800`;
const ROUND_EXTENSION_MS = 15_000;
const MAX_ROUND_EXTENSIONS = 3;
const LIVE_FEEDBACK_ANNOUNCE_DEBOUNCE_MS = 250;

const TIMER_PILL_BASE_CLASS =
  "inline-flex items-center gap-2 px-4 py-2 rounded-2xl border transition-colors";
const TIMER_PILL_NORMAL_CLASS = `${TIMER_PILL_BASE_CLASS} glass-pill border-indigo-400/35 text-white`;
const TIMER_PILL_URGENT_CLASS = `timer-urgent ${TIMER_PILL_BASE_CLASS} border-rose-400/70 bg-rose-500/20 text-rose-100`;
const TIMER_PILL_PAUSED_CLASS = `${TIMER_PILL_BASE_CLASS} border-amber-400/65 bg-amber-500/20 text-amber-100`;

const TIMER_BAR_BASE_CLASS =
  "h-full w-full rounded-full origin-left rtl:origin-right transition-transform duration-150 ease-linear will-change-transform";
const TIMER_BAR_NORMAL_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-amber-400 via-pink-500 to-violet-500`;
const TIMER_BAR_URGENT_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-rose-500 to-amber-500`;
const TIMER_BAR_PAUSED_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-amber-400 via-amber-500 to-amber-400`;

type TimerVisualState = "normal" | "urgent" | "paused";

function getPlayerChipItemSignature(
  player: Player,
  done: boolean,
  isHostView: boolean,
  confirmingKickPlayerId: string | null,
): string {
  const disconnected = !player.connected && !player.isBot;
  const canKick = isHostView && !player.isHost;
  const isConfirmingKick = canKick && !disconnected && confirmingKickPlayerId === player.id;
  return `${player.id}|${player.nickname}|${player.isHost ? 1 : 0}|${player.isBot ? 1 : 0}|${player.avatarEmoji ?? ""}|${player.avatarColor ?? ""}|${player.botEmoji ?? ""}|${player.connected ? 1 : 0}|${done ? 1 : 0}|${canKick ? 1 : 0}|${isConfirmingKick ? 1 : 0}`;
}

function getPlayerChipSignature(
  activePlayers: readonly Player[],
  submittedSet: ReadonlySet<string>,
  isHostView: boolean,
  confirmingKickPlayerId: string | null,
): string {
  return activePlayers
    .map((p) =>
      getPlayerChipItemSignature(p, submittedSet.has(p.id), isHostView, confirmingKickPlayerId),
    )
    .join("\n");
}

function getLiveFeedbackToneClass(result: LiveInputValidation): string {
  if (result.level === "valid") {
    return result.matchesConstraint === "deferred" ? "text-sky-300" : "text-emerald-300";
  }
  if (result.level === "warning") return "text-amber-300";
  if (result.level === "error") return "text-rose-300";
  return "text-slate-300";
}

export interface InputCallbacks {
  onSubmitGuess: (guess: string) => boolean | Promise<boolean> | undefined;
  onFinishRoundEarly: () => void;
  onKickPlayer: (playerId: string) => void;
  onTogglePause?: () => void;
  onExtendTimer?: () => void;
  onRetryScoring?: () => void;
  onSkipRound?: () => void;
}

export interface InputOptions {
  soloMode?: boolean;
}

export interface InputView {
  element: HTMLElement;
  updateTimer: (remainingMs: number, totalMs: number) => void;
  patchRoom: (room: RoomState) => void;
  focusInput: () => void;
  dispose: () => void;
}

const GUESS_SEND_TIMEOUT_MS = 8_000;

export function createInputScreen(
  initialRoom: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  callbacks: InputCallbacks,
  options: InputOptions = {},
): InputView {
  const isHost = role === "host";
  const isSpectator = role === "spectator";
  const isSoloMode = Boolean(options.soloMode);
  const canHostKick = isHost && !isSoloMode;
  const showEarlyFinishControls = isHost && !isSoloMode;
  const constraint = getConstraintById(initialRoom.constraint);
  const localPlayer =
    !isSpectator && localPlayerId
      ? getOwnRecordValue(initialRoom.players, localPlayerId)
      : undefined;
  const localCanPlay = Boolean(!isSpectator && localPlayer && !localPlayer.joinedMidRound);
  const localJoinedMidRound = Boolean(!isSpectator && localPlayer && localPlayer.joinedMidRound);

  const initialSubmission = localPlayerId
    ? getOwnRecordValue(initialRoom.submissions[initialRoom.round], localPlayerId)
    : undefined;
  let hasSubmittedLocally = Boolean(initialSubmission);
  let submitState: "idle" | "sending" | "locked" = hasSubmittedLocally ? "locked" : "idle";
  let pendingSubmitToken = 0;
  let sendTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let confirmedGuessText = initialSubmission?.rawName || "";
  let pendingGuessText = "";
  let isEditingSubmitted = false;
  let currentPhase: RoomState["phase"] = initialRoom.phase;
  let latestRoom: RoomState = initialRoom;
  let latestRemainingMs = Math.max(0, initialRoom.roundRemainingMs);
  let latestSubmittedCountHintText = isSoloMode ? "ממתינים לבוטים..." : "ממתינים לשאר השחקנים...";
  let confirmingKickPlayerId: string | null = null;
  let lastRenderedHintText = "";

  const resetKickConfirm = (): void => {
    confirmingKickPlayerId = null;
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
      className: TIMER_PILL_NORMAL_CLASS,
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
    className: TIMER_BAR_NORMAL_CLASS,
    attrs: { style: "transform: scaleX(1);" },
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
      text:
        initialRoom.constraint === "none"
          ? getCountryMeta(initialRoom.settings.country).openConstraintDescription
          : constraint.description,
    }),
  );

  // Guess Card Slot (only swaps on explicit confirmed submit / edit toggle; NEVER touched on sync/timer ticks!)
  const guessCardSlot = el("div", { id: "guess-card-slot", className: "w-full" });
  let guessInput: HTMLInputElement | null = null;
  let submitBtn: HTMLButtonElement | null = null;
  let cancelEditBtn: HTMLButtonElement | null = null;
  let lockedGuessIndicatorText: HTMLElement | null = null;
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
  let prevFinalizingForSr = isRoomFinalizing;
  let prevTotalDurationMs = initialTotalMs;
  const initialActivePlayers = Object.values(initialRoom.players).filter((p) => !p.joinedMidRound);
  const initialSubmittedSet = new Set(initialRoom.submittedPlayerIds);
  let prevSubmittedCount = initialActivePlayers.filter((p) => initialSubmittedSet.has(p.id)).length;

  const canAcceptInput = (): boolean =>
    currentPhase === "input" && !isRoomFinalizing && !isRoomPaused && latestRemainingMs > 0;

  const canEditSubmitted = (): boolean => !isSoloMode && canAcceptInput();

  const syncInteractiveLockState = (): void => {
    const editLocked = !canEditSubmitted();
    if (editGuessBtn && editGuessBtn.disabled !== editLocked) {
      editGuessBtn.disabled = editLocked;
    }
    const inputDisabled = !canAcceptInput() || submitState === "sending";
    if (guessInput && guessInput.disabled !== inputDisabled) {
      guessInput.disabled = inputDisabled;
    }
    if (submitBtn && submitBtn.disabled !== inputDisabled) {
      submitBtn.disabled = inputDisabled;
    }
    const cancelDisabled = submitState === "sending" || isRoomFinalizing;
    if (cancelEditBtn && cancelEditBtn.disabled !== cancelDisabled) {
      cancelEditBtn.disabled = cancelDisabled;
    }
  };

  let liveFeedbackAnnounceTimer: number | null = null;
  let lastAnnouncedLiveFeedback = "";

  const clearLiveFeedbackAnnounceTimer = (): void => {
    if (liveFeedbackAnnounceTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(liveFeedbackAnnounceTimer);
      liveFeedbackAnnounceTimer = null;
    }
  };

  const scheduleLiveFeedbackAnnounce = (message: string): void => {
    const normalized = message.trim();
    if (!normalized) {
      clearLiveFeedbackAnnounceTimer();
      lastAnnouncedLiveFeedback = "";
      return;
    }
    if (normalized === lastAnnouncedLiveFeedback) return;
    clearLiveFeedbackAnnounceTimer();
    if (typeof window === "undefined") {
      lastAnnouncedLiveFeedback = normalized;
      announcePolite(normalized);
      return;
    }
    liveFeedbackAnnounceTimer = window.setTimeout(() => {
      liveFeedbackAnnounceTimer = null;
      if (normalized !== lastAnnouncedLiveFeedback) {
        lastAnnouncedLiveFeedback = normalized;
        announcePolite(normalized);
      }
    }, LIVE_FEEDBACK_ANNOUNCE_DEBOUNCE_MS);
  };

  const renderGuessForm = (initialValue = ""): void => {
    clearLiveFeedbackAnnounceTimer();
    lastAnnouncedLiveFeedback = "";
    editGuessBtn = null;
    cancelEditBtn = null;
    lockedGuessIndicatorText = null;
    submittedCountHint = null;
    lastRenderedHintText = "";

    const liveFeedbackMsg = el("p", {
      id: "live-constraint-feedback",
      className: `${LIVE_FEEDBACK_BASE_CLASS} text-slate-300`,
      attrs: { hidden: true },
    });

    const submitErrorMsg = el("p", {
      id: "submit-error-msg",
      className: `${LIVE_FEEDBACK_BASE_CLASS} text-rose-300`,
      attrs: { hidden: true },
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

    const showEditControls = isEditingSubmitted && Boolean(confirmedGuessText);

    const cancelEdit = (): void => {
      if (submitState === "sending" || isRoomFinalizing || !confirmedGuessText) return;
      renderLockedSubmissionCard(confirmedGuessText);
      announcePolite(`העריכה בוטלה. הניחוש השמור: ${confirmedGuessText}`);
    };

    const localCancelEditBtn = showEditControls
      ? el(
          "button",
          {
            id: "btn-cancel-edit",
            className:
              "w-full min-h-[54px] rounded-2xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-45 disabled:pointer-events-none border border-slate-600/80 text-slate-200 font-bold text-base px-5 inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button", disabled: submitState === "sending" || isRoomFinalizing },
            on: { click: cancelEdit },
          },
          icon(X, "w-4 h-4 text-slate-400"),
          el("span", { text: "ביטול עריכה" }),
        )
      : null;
    cancelEditBtn = localCancelEditBtn;

    const lockedGuessIndicator = showEditControls
      ? (() => {
          const textEl = el("span", { text: `הניחוש השמור כרגע: ${confirmedGuessText}` });
          lockedGuessIndicatorText = textEl;
          return el(
            "div",
            { className: "flex justify-center" },
            el(
              "div",
              {
                id: "locked-guess-indicator",
                className:
                  "inline-flex items-center gap-2 bg-emerald-500/10 border border-emerald-500/35 text-emerald-300 text-xs font-bold px-3.5 py-1.5 rounded-full",
              },
              icon(Lock, "w-3.5 h-3.5 shrink-0"),
              textEl,
            ),
          );
        })()
      : null;

    const actionRow = localCancelEditBtn
      ? el(
          "div",
          { className: "grid grid-cols-1 sm:grid-cols-2 gap-3" },
          localSubmitBtn,
          localCancelEditBtn,
        )
      : localSubmitBtn;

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
        if (cancelEditBtn) {
          cancelEditBtn.disabled = true;
        }
      } else {
        const locked = !canAcceptInput();
        localSubmitBtn.disabled = locked;
        localSubmitBtn.removeAttribute("aria-busy");
        localSubmitBtn.replaceChildren(
          icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
          el("span", { text: isEditingSubmitted ? "עדכן שם!" : "שלח שם!" }),
        );
        if (guessInput) {
          guessInput.disabled = locked;
        }
        if (cancelEditBtn) {
          cancelEditBtn.disabled = isRoomFinalizing;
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

    const initialCountryMeta = getCountryMeta(initialRoom.settings.country);
    guessInput = el("input", {
      id: "inp-guess",
      className:
        "namesis-input w-full min-h-[60px] rounded-2xl bg-slate-950/85 border-2 px-4 text-center text-2xl sm:text-3xl font-black text-white placeholder:text-lg placeholder:font-medium transition",
      attrs: {
        type: "text",
        dir: initialCountryMeta.inputDir,
        lang: initialCountryMeta.inputLang,
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
        enterkeyhint: "send",
        maxlength: "30",
        placeholder: initialCountryMeta.inputPlaceholder,
        "aria-describedby": "live-constraint-feedback",
      },
    });
    guessInput.value = initialValue;

    const clearLiveFeedback = (): void => {
      clearLiveFeedbackAnnounceTimer();
      lastAnnouncedLiveFeedback = "";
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
      const result = validateLiveInput(
        rawValue,
        initialRoom.constraint,
        resolveGameCountry(latestRoom.settings.country),
      );
      syncSubmitButtonState(result.canSubmit);
      liveFeedbackMsg.textContent = result.message;
      liveFeedbackMsg.className = `${LIVE_FEEDBACK_BASE_CLASS} ${getLiveFeedbackToneClass(result)}`;
      liveFeedbackMsg.hidden = false;
      scheduleLiveFeedbackAnnounce(result.message);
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
      announceAssertive(msg);
      guessInput?.focus();
    };

    const handleSendFailure = (msg: string): void => {
      clearSendTimeout();
      pendingGuessText = "";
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
          keydown: (ev) => {
            if (
              ev.key === "Escape" &&
              isEditingSubmitted &&
              submitState !== "sending" &&
              !isRoomFinalizing &&
              confirmedGuessText
            ) {
              ev.preventDefault();
              ev.stopPropagation();
              cancelEdit();
            }
          },
          submit: (ev) => {
            ev.preventDefault();
            if (!guessInput || guessInput.disabled || !canAcceptInput() || submitState !== "idle") {
              return;
            }
            if (hasSubmittedLocally && !isEditingSubmitted) return;
            const raw = guessInput.value.trim();
            const result = validateLiveInput(
              raw,
              initialRoom.constraint,
              resolveGameCountry(latestRoom.settings.country),
            );

            if (!result.canSubmit) {
              syncSubmitButtonState(false);
              showSubmitError(result.message);
              return;
            }

            clearLiveFeedback();
            clearSubmitError();
            pendingGuessText = raw;

            let submitOutcome: boolean | Promise<boolean> | undefined;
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
            const focusedBeforeSend = isFocusWithin(guessCardSlot);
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
                  renderLockedSubmissionCard(raw, focusedBeforeSend);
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
      lockedGuessIndicator,
      el("label", {
        className: "sr-only",
        text: "הקלידו שם פרטי בעברית",
        attrs: { for: "inp-guess" },
      }),
      guessInput,
      feedbackSlot,
      actionRow,
    );

    if (initialValue.trim()) {
      updateLiveFeedback(initialValue);
    }

    guessCardSlot.replaceChildren(form);
    syncInteractiveLockState();
  };

  const renderLockedSubmissionCard = (guessText: string, restoreIfBody = false): void => {
    const shouldMoveFocus =
      isFocusWithin(guessCardSlot) ||
      (restoreIfBody &&
        typeof document !== "undefined" &&
        document.activeElement === document.body);
    clearSendTimeout();
    clearLiveFeedbackAnnounceTimer();
    lastAnnouncedLiveFeedback = "";
    pendingSubmitToken += 1;
    if (guessText) {
      confirmedGuessText = guessText;
    }
    pendingGuessText = "";
    hasSubmittedLocally = true;
    submitState = "locked";
    isEditingSubmitted = false;
    guessInput = null;
    submitBtn = null;
    cancelEditBtn = null;
    lockedGuessIndicatorText = null;
    submittedCountHint = el("p", {
      className: "text-sm text-slate-300 font-medium",
      text: latestSubmittedCountHintText,
    });
    lastRenderedHintText = latestSubmittedCountHintText;

    const lockedHeading = el("h2", {
      className: "text-xl font-black text-white",
      text: "הניחוש נשלח! 🔒",
      attrs: { tabindex: "-1" },
    });

    editGuessBtn = isSoloMode
      ? null
      : el(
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
                renderGuessForm(confirmedGuessText);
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

    const editActionRow = editGuessBtn
      ? el("div", { className: "pt-1 flex justify-center" }, editGuessBtn)
      : null;

    guessCardSlot.replaceChildren(
      el(
        "section",
        {
          className:
            "glass-card rounded-3xl p-6 text-center space-y-3 border border-emerald-400/35",
        },
        el(
          "div",
          {
            className:
              "w-14 h-14 mx-auto rounded-2xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 flex items-center justify-center",
          },
          icon(Lock, "w-7 h-7"),
        ),
        lockedHeading,
        el("div", {
          className:
            "inline-block px-5 py-2 rounded-2xl bg-slate-950/80 border border-slate-700 text-2xl font-black text-amber-300",
          text: guessText,
        }),
        submittedCountHint,
        editActionRow,
      ),
    );

    if (shouldMoveFocus) {
      focusFirstAvailable(editGuessBtn, lockedHeading);
    }
  };

  if (isSpectator) {
    guessCardSlot.appendChild(
      el(
        "section",
        {
          id: "spectator-watch-card",
          className:
            "glass-card rounded-3xl p-6 text-center space-y-3 border border-cyan-400/35 bg-gradient-to-b from-indigo-500/10 to-cyan-500/5",
          attrs: { role: "status", "aria-live": "polite" },
        },
        el(
          "div",
          {
            className:
              "w-12 h-12 mx-auto rounded-2xl bg-cyan-500/15 border border-cyan-400/35 text-cyan-300 flex items-center justify-center",
          },
          icon(Eye, "w-6 h-6"),
        ),
        el(
          "div",
          {
            className:
              "inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
          },
          el("span", { text: "מצב צפייה" }),
        ),
        el("h2", {
          className: "text-xl font-black text-white",
          text: "צופים בסיבוב בזמן אמת",
        }),
        el("p", {
          className: "text-sm text-slate-200 leading-relaxed max-w-md mx-auto",
          text: "אפשר לעקוב אחרי השעון, האילוץ והתקדמות ההגשות בלי להשתתף בניחוש או בניקוד.",
        }),
      ),
    );
  } else if (localJoinedMidRound) {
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
      renderLockedSubmissionCard(confirmedGuessText);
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
  });

  if (isHost) {
    chipsGrid.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && confirmingKickPlayerId !== null) {
        ev.preventDefault();
        ev.stopPropagation();
        const cancelledPlayerId = confirmingKickPlayerId;
        resetKickConfirm();
        renderPlayerChips(latestRoom, undefined, cancelledPlayerId);
      }
    });
  }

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
  let lastPauseButtonState = false;

  const extendTimerBtn = isHost
    ? el(
        "button",
        {
          id: "btn-extend-timer",
          className:
            "min-h-[44px] px-4 rounded-xl btn-action-indigo disabled:opacity-40 disabled:pointer-events-none border border-indigo-400/60 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 transition",
          attrs: { type: "button", "aria-label": "15 שנ׳ נוספות לסיבוב" },
          on: { click: () => callbacks.onExtendTimer?.() },
        },
        icon(Plus, "w-4 h-4 text-amber-300"),
        el("span", { text: "15 שנ׳" }),
      )
    : null;

  let pendingHumanCount = 0;
  let pendingBotCount = 0;
  let isConfirmingEarlyFinish = false;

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

  const earlyFinishLabel = showEarlyFinishControls
    ? el("span", {
        text: "סיים סיבוב עכשיו",
      })
    : null;

  const earlyFinishConfirmWarningText = showEarlyFinishControls ? el("span", { text: "" }) : null;
  const earlyFinishConfirmBtn = showEarlyFinishControls
    ? el("button", {
        id: "btn-confirm-finish-round-early",
        className:
          "flex-1 min-h-[44px] py-2.5 px-4 rounded-2xl btn-action-danger active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none text-white text-sm font-bold shadow-lg shadow-rose-900/30 transition",
        attrs: { type: "button" },
      })
    : null;

  const earlyFinishCancelBtn = showEarlyFinishControls
    ? el("button", {
        id: "btn-cancel-finish-round-early",
        className:
          "min-h-[44px] py-2.5 px-4 rounded-2xl bg-slate-800/90 hover:bg-slate-700 active:scale-[0.98] border border-white/10 text-slate-200 text-sm font-semibold transition shrink-0",
        attrs: { type: "button" },
        text: "ביטול",
      })
    : null;

  const earlyFinishConfirmBar =
    showEarlyFinishControls &&
    earlyFinishConfirmWarningText &&
    earlyFinishConfirmBtn &&
    earlyFinishCancelBtn
      ? el(
          "div",
          {
            id: "early-finish-confirm-bar",
            className: "w-full flex flex-col gap-2.5 pt-1",
            attrs: { hidden: true },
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

  const progressHeading = el("h2", {
    className: "text-sm font-black text-white",
    text: isHost && !initialRoom.settings.hostPlays ? "סטטוס שחקנים בזמן אמת" : "התקדמות הסיבוב",
    attrs: { tabindex: "-1" },
  });

  let earlyFinishBtn: HTMLButtonElement | null = null;

  const resetEarlyFinishConfirm = (): void => {
    isConfirmingEarlyFinish = false;
    if (earlyFinishBtn) {
      earlyFinishBtn.hidden = false;
    }
    if (earlyFinishConfirmBar) {
      transferFocusIfContained(
        earlyFinishConfirmBar,
        earlyFinishBtn,
        pauseToggleBtn,
        extendTimerBtn,
        progressHeading,
      );
      earlyFinishConfirmBar.hidden = true;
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
    earlyFinishConfirmBar.hidden = false;
    if (earlyFinishConfirmWarningText?.textContent) {
      announcePolite(earlyFinishConfirmWarningText.textContent);
    }
    transferFocusIfContained(earlyFinishBtn, earlyFinishCancelBtn, earlyFinishConfirmBtn);
    earlyFinishBtn.hidden = true;
  };

  if (showEarlyFinishControls && earlyFinishLabel) {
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

  if (earlyFinishConfirmBar) {
    earlyFinishConfirmBar.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && isConfirmingEarlyFinish) {
        ev.preventDefault();
        ev.stopPropagation();
        resetEarlyFinishConfirm();
      }
    });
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
      progressHeading,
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
      attrs: { hidden: true },
    },
    icon(Pause, "w-4 h-4 text-amber-300 shrink-0"),
    el("span", {
      text: isSoloMode
        ? "הסיבוב מושהה — לחץ/י על ״המשך סיבוב״ כדי להמשיך"
        : isHost
          ? "הסיבוב מושהה — לחצו על ״המשך סיבוב״ כדי להמשיך"
          : "הסיבוב מושהה על ידי המארח — ממתינים להמשך...",
    }),
  );

  // Finalizing Banner (shown in-place when `phase === "finalizing"` and no active scoring error)
  const finalizingBannerTextEl = el("span", {
    text: getCountryMeta(initialRoom.settings.country).finalizingBannerText,
  });
  const finalizingBanner = el(
    "div",
    {
      id: "finalizing-banner",
      className:
        "w-full rounded-2xl border border-amber-400/45 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-200 flex items-center justify-center gap-2.5",
      attrs: { hidden: true },
    },
    icon(LoaderCircle, "w-4 h-4 animate-spin text-amber-300"),
    finalizingBannerTextEl,
  );

  // Scoring Error Recovery Banner (shown in-place when `phase === "finalizing"` and `room.scoringError` is active)
  let isConfirmingSkipRound = false;
  let lastScoringErrorMessage = "";

  const scoringErrorDetail = el("p", {
    id: "scoring-error-detail",
    className: isHost
      ? "text-sm text-rose-100/85 mt-1 leading-relaxed"
      : "text-sm font-semibold text-rose-100/90 leading-relaxed",
    text: isHost
      ? "שגיאה בטעינת מאגר השמות. כל הניחושים שמורים ולא אבדו."
      : "שגיאה בחישוב התוצאות. המארח מנסה שוב, והניחושים שלכם שמורים.",
  });

  const retryScoringBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-retry-scoring",
        label: "נסה לחשב שוב",
        variant: "primary",
        shape: "rounded",
        size: "md",
        iconNode: RefreshCw,
        className: "px-5 py-2.5 cursor-pointer",
      })
    : null;

  const skipRoundBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-skip-round",
        label: "דלג על הסיבוב (0 נק׳)",
        variant: "neutral",
        shape: "rounded",
        size: "md",
        className: "py-2.5 cursor-pointer",
      })
    : null;

  const skipRoundConfirmBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-confirm-skip-round",
        label: "אישור דילוג (0 נק׳)",
        variant: "danger",
        shape: "rounded",
        size: "md",
        className: "flex-1 py-2.5 shadow-lg shadow-rose-950/35 cursor-pointer",
      })
    : null;

  const skipRoundCancelBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-cancel-skip-round",
        label: "ביטול",
        variant: "neutral",
        shape: "rounded",
        size: "md",
        className: "py-2.5 shrink-0 cursor-pointer",
      })
    : null;

  const skipRoundConfirmPromptText =
    "דילוג על הסיבוב יעביר את כולם למסך התוצאות עם 0 נק׳ לסיבוב זה. הניקוד הקודם יישמר.";

  const skipRoundConfirmBanner =
    isHost && skipRoundConfirmBtn && skipRoundCancelBtn
      ? createRecoveryBanner({
          id: "skip-round-confirm-bar",
          tag: "div",
          className: "w-full flex flex-col gap-2.5 mt-3 pt-3 border-t border-rose-500/25",
          hidden: true,
          politeness: "polite",
          children: [
            el("p", {
              className: "text-xs text-rose-100/90 leading-relaxed",
              text: skipRoundConfirmPromptText,
            }),
            el(
              "div",
              { className: "flex flex-wrap items-center gap-2.5" },
              skipRoundConfirmBtn,
              skipRoundCancelBtn,
            ),
          ],
        })
      : null;
  const skipRoundConfirmBar = skipRoundConfirmBanner?.element ?? null;

  const resetSkipRoundConfirm = (): void => {
    isConfirmingSkipRound = false;
    if (skipRoundBtn) {
      skipRoundBtn.hidden = false;
    }
    if (skipRoundConfirmBanner && skipRoundConfirmBar) {
      transferFocusIfContained(skipRoundConfirmBar, skipRoundBtn, retryScoringBtn, progressHeading);
      skipRoundConfirmBanner.setVisible(false);
    }
  };

  if (retryScoringBtn) {
    retryScoringBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
      callbacks.onRetryScoring?.();
    });
  }

  if (skipRoundBtn && skipRoundConfirmBanner && skipRoundConfirmBar) {
    skipRoundBtn.addEventListener("click", () => {
      isConfirmingSkipRound = true;
      skipRoundConfirmBanner.setVisible(true);
      skipRoundConfirmBanner.announce(skipRoundConfirmPromptText, "polite");
      transferFocusIfContained(skipRoundBtn, skipRoundCancelBtn, skipRoundConfirmBtn);
      skipRoundBtn.hidden = true;
    });
  }

  if (skipRoundConfirmBar) {
    skipRoundConfirmBar.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && isConfirmingSkipRound) {
        ev.preventDefault();
        ev.stopPropagation();
        resetSkipRoundConfirm();
      }
    });
  }

  if (skipRoundCancelBtn) {
    skipRoundCancelBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
    });
  }

  if (skipRoundConfirmBtn) {
    skipRoundConfirmBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
      callbacks.onSkipRound?.();
    });
  }

  const scoringErrorBannerView = createRecoveryBanner({
    id: "scoring-error-banner",
    tag: "section",
    className:
      "w-full rounded-2xl bg-rose-950/45 backdrop-blur-md border border-rose-500/40 px-5 py-4 sm:px-6 sm:py-5 shadow-lg shadow-rose-950/25",
    hidden: true,
    politeness: isHost ? "assertive" : "polite",
    children: [
      el(
        "div",
        { className: "flex items-start gap-3.5" },
        el(
          "div",
          {
            className:
              "shrink-0 w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-rose-400 mt-0.5",
          },
          icon(TriangleAlert, "w-5 h-5"),
        ),
        isHost
          ? el(
              "div",
              { className: "flex-1 min-w-0" },
              el("p", {
                className: "text-base font-bold text-white",
                text: "לא הצלחנו לחשב את תוצאות הסיבוב",
              }),
              scoringErrorDetail,
              el(
                "div",
                { className: "flex flex-wrap items-center gap-3 mt-4" },
                retryScoringBtn,
                skipRoundBtn,
              ),
              skipRoundConfirmBar,
            )
          : el("div", { className: "flex-1 min-w-0 py-1" }, scoringErrorDetail),
      ),
    ],
  });
  const scoringErrorBanner = scoringErrorBannerView.element;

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
    scoringErrorBanner,
    isSpectator || localCanPlay || localJoinedMidRound ? guessCardSlot : null,
    progressCard,
  );

  let alertedUrgent = false;
  let lastDisplayedSec = initialSecs;
  let lastAriaSecs = initialSecs;
  let lastAriaMaxSecs = initialMaxSecs;
  let lastTimerScale = 1;
  let lastTimerVisualState: TimerVisualState = "normal";
  let lastEarlyFinishDisabled = true;
  let lastSubmittedCounterText = "";
  let lastChipsSignature = "";
  const chipEntries = new Map<string, { node: HTMLElement; signature: string }>();

  const buildPlayerChip = (player: Player, done: boolean): HTMLElement => {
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
      canHostKick && !player.isHost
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
                dataset: { kickBtn: "true", kickPlayerId: player.id },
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
                "div",
                { className: "inline-flex items-center gap-1.5 -my-2 -me-1" },
                el(
                  "button",
                  {
                    className:
                      "min-h-[44px] px-3 rounded-xl btn-action-danger border border-rose-400/60 text-white text-xs font-black inline-flex items-center justify-center whitespace-nowrap transition",
                    attrs: {
                      type: "button",
                      "aria-label": `אשר הסרה של ${player.nickname}`,
                    },
                    dataset: { kickBtn: "true", confirmKickPlayerId: player.id },
                    on: {
                      click: () => {
                        resetKickConfirm();
                        callbacks.onKickPlayer(player.id);
                      },
                    },
                  },
                  "אשר הסרה",
                ),
                el(
                  "button",
                  {
                    className:
                      "min-h-[44px] px-3 rounded-xl bg-slate-800/90 hover:bg-slate-700 border border-white/15 text-slate-100 text-xs font-semibold inline-flex items-center justify-center whitespace-nowrap transition",
                    attrs: {
                      type: "button",
                      "aria-label": `ביטול הסרת ${player.nickname}`,
                    },
                    dataset: { cancelKickPlayerId: player.id },
                    on: {
                      click: () => {
                        resetKickConfirm();
                        renderPlayerChips(latestRoom, undefined, player.id);
                      },
                    },
                  },
                  "ביטול",
                ),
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
                  dataset: { kickBtn: "true", kickPlayerId: player.id },
                  on: {
                    click: () => {
                      confirmingKickPlayerId = player.id;
                      renderPlayerChips(latestRoom, player.id);
                    },
                  },
                },
                icon(X, "w-4 h-4"),
              )
        : null;

    return el(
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
    );
  };

  const syncEarlyFinishAvailability = (): void => {
    if (!earlyFinishBtn) return;
    const shouldDisable =
      isRoomFinalizing ||
      currentPhase !== "input" ||
      latestRemainingMs <= 0 ||
      !(
        isRoomPaused ||
        lastElapsedMs >= 5000 ||
        (initialRoom.settings.hostPlays && hasSubmittedLocally)
      );
    if (shouldDisable !== lastEarlyFinishDisabled) {
      lastEarlyFinishDisabled = shouldDisable;
      earlyFinishBtn.disabled = shouldDisable;
    }
  };

  const updateTimer = (remainingMs: number, totalMs: number): void => {
    latestRemainingMs = Math.max(0, remainingMs);
    const secs = Math.max(0, Math.ceil(latestRemainingMs / 1000));
    if (secs !== lastDisplayedSec) {
      lastDisplayedSec = secs;
      timerSecondsEl.textContent = String(secs);
    }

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

    const rawScale = totalMs > 0 ? Math.max(0, Math.min(1, latestRemainingMs / totalMs)) : 0;
    const roundedScale = Math.round(rawScale * 1000) / 1000;
    if (roundedScale !== lastTimerScale) {
      lastTimerScale = roundedScale;
      timerBarFill.style.transform = `scaleX(${roundedScale})`;
    }

    if (secs > 5) {
      alertedUrgent = false;
    }

    const isUrgent = !isRoomPaused && secs <= 5 && secs > 0;
    const nextVisualState: TimerVisualState = isRoomPaused
      ? "paused"
      : isUrgent
        ? "urgent"
        : "normal";
    if (nextVisualState !== lastTimerVisualState) {
      lastTimerVisualState = nextVisualState;
      if (nextVisualState === "paused") {
        timerPill.className = TIMER_PILL_PAUSED_CLASS;
        timerBarFill.className = TIMER_BAR_PAUSED_CLASS;
      } else if (nextVisualState === "urgent") {
        timerPill.className = TIMER_PILL_URGENT_CLASS;
        timerBarFill.className = TIMER_BAR_URGENT_CLASS;
      } else {
        timerPill.className = TIMER_PILL_NORMAL_CLASS;
        timerBarFill.className = TIMER_BAR_NORMAL_CLASS;
      }
    }
    if (isUrgent && !alertedUrgent) {
      alertedUrgent = true;
      timerSrAlert.textContent = "נותרו 5 שניות לסיום הסיבוב!";
    }

    lastElapsedMs = Math.max(0, totalMs - latestRemainingMs);
    syncInteractiveLockState();
    syncEarlyFinishAvailability();
  };

  const renderPlayerChips = (
    room: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
  ): void => {
    const activePlayers: Player[] = Object.values(room.players).filter((p) => !p.joinedMidRound);
    const displayPlayers = isSoloMode ? activePlayers.filter((p) => p.isBot) : activePlayers;
    const submittedSet = new Set(room.submittedPlayerIds);

    if (confirmingKickPlayerId !== null) {
      const target = displayPlayers.find((p) => p.id === confirmingKickPlayerId);
      const targetDisconnected = Boolean(target && !target.connected && !target.isBot);
      if (!target || target.isHost || targetDisconnected) {
        resetKickConfirm();
      }
    }

    const nextChipsSignature = getPlayerChipSignature(
      displayPlayers,
      submittedSet,
      canHostKick,
      confirmingKickPlayerId,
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
                confirmingKickPlayerId,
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
                confirmingKickPlayerId,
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
          itemSelector: 'button[data-kick-btn="true"]',
          fallbacks: [
            pauseToggleBtn,
            extendTimerBtn,
            earlyFinishBtn,
            earlyFinishCancelBtn,
            progressHeading,
          ],
        },
      );
    }

    if (focusConfirmForId) {
      chipsGrid
        .querySelector<HTMLButtonElement>(`[data-confirm-kick-player-id="${focusConfirmForId}"]`)
        ?.focus();
    } else if (focusKickForId) {
      chipsGrid
        .querySelector<HTMLButtonElement>(`[data-kick-player-id="${focusKickForId}"]`)
        ?.focus();
    }
  };

  const handleDocumentPointerDown = (ev: Event): void => {
    if (confirmingKickPlayerId === null) return;
    const confirmingChip = chipEntries.get(confirmingKickPlayerId)?.node;
    if (confirmingChip && ev.target instanceof Node && confirmingChip.contains(ev.target)) {
      return;
    }
    resetKickConfirm();
    renderPlayerChips(latestRoom);
  };

  if (isHost && typeof document !== "undefined") {
    document.addEventListener("pointerdown", handleDocumentPointerDown);
  }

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
    const currentSubmission =
      !isSpectator && localPlayerId
        ? getOwnRecordValue(room.submissions[room.round], localPlayerId)
        : undefined;
    if (currentSubmission?.rawName) {
      confirmedGuessText = currentSubmission.rawName;
      if (lockedGuessIndicatorText && isEditingSubmitted) {
        lockedGuessIndicatorText.textContent = `הניחוש השמור כרגע: ${confirmedGuessText}`;
      }
    }
    if (
      !isSpectator &&
      localPlayerId &&
      !hasSubmittedLocally &&
      !isEditingSubmitted &&
      (submittedSet.has(localPlayerId) || Boolean(currentSubmission))
    ) {
      hasSubmittedLocally = true;
      const resolvedGuess =
        currentSubmission?.rawName || pendingGuessText || confirmedGuessText || "נשלח";
      renderLockedSubmissionCard(resolvedGuess);
    }

    const submittedCount = activePlayers.filter((p) => submittedSet.has(p.id)).length;
    const displayPlayers = isSoloMode ? activePlayers.filter((p) => p.isBot) : activePlayers;
    const displaySubmittedCount = isSoloMode
      ? displayPlayers.filter((p) => submittedSet.has(p.id)).length
      : submittedCount;
    const nextCounterText = isSoloMode
      ? `הוגשו ${displaySubmittedCount} מתוך ${displayPlayers.length} בוטים`
      : `הוגשו ${displaySubmittedCount} מתוך ${displayPlayers.length}`;
    if (nextCounterText !== lastSubmittedCounterText) {
      lastSubmittedCounterText = nextCounterText;
      submittedCounter.textContent = nextCounterText;
    }

    latestSubmittedCountHintText = isSoloMode
      ? `${displaySubmittedCount} מתוך ${displayPlayers.length} בוטים כבר הגישו`
      : `${displaySubmittedCount} מתוך ${displayPlayers.length} שחקנים כבר הגישו`;
    if (submittedCountHint && latestSubmittedCountHintText !== lastRenderedHintText) {
      lastRenderedHintText = latestSubmittedCountHintText;
      submittedCountHint.textContent = latestSubmittedCountHintText;
    }

    renderPlayerChips(room);

    const isFinalizing = room.phase === "finalizing" || room.isFinalizingRound;
    const hasScoringError = room.phase === "finalizing" && Boolean(room.scoringError);
    const isPaused = Boolean(room.isPaused) && !isFinalizing;
    isRoomFinalizing = isFinalizing;
    isRoomPaused = isPaused;
    pendingHumanCount = activePlayers.filter(
      (p) => !p.isBot && p.connected && !submittedSet.has(p.id),
    ).length;
    pendingBotCount = activePlayers.filter((p) => p.isBot && !submittedSet.has(p.id)).length;

    finalizingBanner.hidden = !isFinalizing || hasScoringError;
    scoringErrorBannerView.setVisible(hasScoringError);
    pausedBanner.hidden = !isPaused;

    if (hasScoringError && room.scoringError) {
      const submittedCount = activePlayers.filter((p) => submittedSet.has(p.id)).length;
      const nextDetail = isHost
        ? submittedCount > 1
          ? `${room.scoringError.message}. כל ${submittedCount} הניחושים שמורים ולא אבדו.`
          : submittedCount === 1
            ? `${room.scoringError.message}. הניחוש שהוגש שמור ולא אבד.`
            : `${room.scoringError.message}. אפשר לנסות שוב או לדלג על הסיבוב.`
        : "שגיאה בחישוב התוצאות. המארח מנסה שוב, והניחושים שלכם שמורים.";
      if (nextDetail !== lastScoringErrorMessage) {
        lastScoringErrorMessage = nextDetail;
        scoringErrorDetail.textContent = nextDetail;
      }
      scoringErrorBannerView.announce(
        isHost ? `לא הצלחנו לחשב את תוצאות הסיבוב. ${nextDetail}` : nextDetail,
        isHost ? "assertive" : "polite",
      );
    } else {
      lastScoringErrorMessage = "";
      if (isConfirmingSkipRound) {
        resetSkipRoundConfirm();
      }
    }

    syncInteractiveLockState();

    if (pauseToggleBtn) {
      pauseToggleBtn.disabled = isFinalizing;
      if (isPaused !== lastPauseButtonState) {
        lastPauseButtonState = isPaused;
        pauseToggleBtn.setAttribute("aria-pressed", String(isPaused));
        if (isPaused) {
          pauseToggleBtn.className =
            "min-h-[44px] px-4 rounded-xl btn-action-emerald disabled:opacity-40 disabled:pointer-events-none border border-emerald-400/70 text-white text-sm font-bold inline-flex items-center justify-center gap-2 transition";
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
        ? isSoloMode
          ? "הגעת למקסימום ההארכות לסיבוב (+45 שנ׳)"
          : "הגעתם למקסימום ההארכות לסיבוב (+45 שנ׳)"
        : "הוספת 15 שניות לסיבוב";
    }

    if (earlyFinishConfirmBtn) {
      earlyFinishConfirmBtn.disabled = isFinalizing;
    }

    syncEarlyFinishAvailability();

    if (isConfirmingEarlyFinish && (pendingHumanCount === 0 || isFinalizing)) {
      resetEarlyFinishConfirm();
    }
    syncEarlyFinishCopy();

    const activeCountryMeta = getCountryMeta(room.settings.country);
    if (guessInput) {
      if (guessInput.getAttribute("dir") !== activeCountryMeta.inputDir) {
        guessInput.setAttribute("dir", activeCountryMeta.inputDir);
      }
      if (guessInput.getAttribute("lang") !== activeCountryMeta.inputLang) {
        guessInput.setAttribute("lang", activeCountryMeta.inputLang);
      }
      if (guessInput.getAttribute("placeholder") !== activeCountryMeta.inputPlaceholder) {
        guessInput.setAttribute("placeholder", activeCountryMeta.inputPlaceholder);
      }
    }
    if (finalizingBannerTextEl.textContent !== activeCountryMeta.finalizingBannerText) {
      finalizingBannerTextEl.textContent = activeCountryMeta.finalizingBannerText;
    }

    if (isFinalizing && !prevFinalizingForSr) {
      prevFinalizingForSr = true;
      prevPausedForSr = isPaused;
      prevSubmittedCount = submittedCount;
      announcePolite(activeCountryMeta.finalizingBannerText);
    } else {
      prevFinalizingForSr = isFinalizing;
      if (isPaused !== prevPausedForSr) {
        prevPausedForSr = isPaused;
        announcePolite(isPaused ? "הסיבוב הושהה" : "הסיבוב חודש");
      } else if (effectiveTotalMs > prevTotalDurationMs) {
        announcePolite("נוספו 15 שניות לסיבוב");
      } else if (submittedCount !== prevSubmittedCount && activePlayers.length > 0) {
        announcePolite(
          submittedCount === activePlayers.length
            ? `כל ${activePlayers.length} השחקנים הגישו`
            : `הוגשו ${submittedCount} מתוך ${activePlayers.length} שחקנים`,
        );
      }
      prevSubmittedCount = submittedCount;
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
      if (isHost && typeof document !== "undefined") {
        document.removeEventListener("pointerdown", handleDocumentPointerDown);
      }
      clearSendTimeout();
      clearLiveFeedbackAnnounceTimer();
      pendingSubmitToken += 1;
    },
  };
}
