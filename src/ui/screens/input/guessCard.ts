/**
 * Input screen primary guess form & locked-submission card controller.
 *
 * Preserves `#inp-guess` focus across timer ticks and `SYNC_ROOM` packets,
 * provides spoiler-free live validation feedback, handles 8-second async
 * delivery timeout, and supports post-submit editing in multiplayer mode.
 */

import { LoaderCircle, Lock, Pencil, Send, X } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { validateLiveInput } from "@/engine/constraints";
import { t } from "@/i18n";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import {
  getOwnRecordValue,
  type LiveInputValidation,
  type RoomState,
  resolveGameCountry,
  type UiLocale,
} from "@/types";
import { announceAssertive, announcePolite } from "../../announcer";
import { applyUiLocaleAttributes, syncCountryInputAttributes } from "../../bidi";
import {
  decorativeIcon,
  el,
  focusFirstAvailable,
  icon,
  isFocusWithin,
  setDisabledPreservingFocus,
  setFieldError,
} from "../../dom";

export const LIVE_FEEDBACK_BASE_CLASS = "text-xs sm:text-sm font-bold text-center";
const SUBMIT_BTN_BASE_CLASS =
  "w-full min-h-[54px] rounded-2xl disabled:opacity-45 disabled:pointer-events-none font-black text-lg px-5 inline-flex items-center justify-center gap-2 transition";
const SUBMIT_BTN_READY_CLASS = `${SUBMIT_BTN_BASE_CLASS} btn-primary-glow text-white`;
const SUBMIT_BTN_BLOCKED_CLASS = `${SUBMIT_BTN_BASE_CLASS} bg-slate-800/80 border border-slate-700/80 text-slate-300 hover:bg-slate-800`;
const GUESS_SEND_TIMEOUT_MS = 8_000;
const LIVE_FEEDBACK_ANNOUNCE_DEBOUNCE_MS = 250;

export function getLiveFeedbackToneClass(result: LiveInputValidation): string {
  if (result.level === "valid") {
    return result.matchesConstraint === "deferred" ? "text-sky-300" : "text-emerald-300";
  }
  if (result.level === "warning") return "text-amber-300";
  if (result.level === "error") return "text-rose-300";
  return "text-slate-300";
}

interface LiveFeedbackAnnouncer {
  schedule: (message: string) => void;
  reset: () => void;
  dispose: () => void;
}

export function createLiveFeedbackAnnouncer(): LiveFeedbackAnnouncer {
  let timer: number | null = null;
  let lastAnnounced = "";

  const clearTimer = (): void => {
    if (timer !== null && typeof window !== "undefined") {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  return {
    schedule: (message: string) => {
      const normalized = message.trim();
      if (!normalized) {
        clearTimer();
        lastAnnounced = "";
        return;
      }
      if (normalized === lastAnnounced) return;
      clearTimer();
      if (typeof window === "undefined") {
        lastAnnounced = normalized;
        announcePolite(normalized);
        return;
      }
      timer = window.setTimeout(() => {
        timer = null;
        if (normalized !== lastAnnounced) {
          lastAnnounced = normalized;
          announcePolite(normalized);
        }
      }, LIVE_FEEDBACK_ANNOUNCE_DEBOUNCE_MS);
    },
    reset: () => {
      clearTimer();
      lastAnnounced = "";
    },
    dispose: () => {
      clearTimer();
    },
  };
}

interface GuessCardControllerOptions {
  initialRoom: RoomState;
  guessCardSlot: HTMLElement;
  localPlayerId: string | null;
  isSpectator: boolean;
  isSoloMode: boolean;
  uiLocale?: UiLocale;
  onSubmitGuess: (guess: string) => boolean | Promise<boolean> | undefined;
  getLatestRoom: () => RoomState;
  canAcceptInput: () => boolean;
  canEditSubmitted: () => boolean;
  isRoomFinalizing: () => boolean;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null | undefined>;
}

interface GuessCardController {
  mountInitial: () => void;
  syncInteractiveLockState: () => void;
  syncSubmittedRoomState: (room: RoomState, submittedSet: ReadonlySet<string>) => void;
  syncSubmittedCountHint: (hintText: string) => void;
  syncCountryMeta: (
    country: RoomState["settings"]["country"],
    activeCountryMeta: ReturnType<typeof getCountryMeta>,
  ) => void;
  hasSubmittedLocally: () => boolean;
  getGuessInput: () => HTMLInputElement | null;
  focusInput: () => void;
  dispose: () => void;
}

export function createGuessCardController(
  options: GuessCardControllerOptions,
): GuessCardController {
  const {
    initialRoom,
    guessCardSlot,
    localPlayerId,
    isSpectator,
    isSoloMode,
    uiLocale,
    onSubmitGuess,
    getLatestRoom,
    canAcceptInput,
    canEditSubmitted,
    isRoomFinalizing,
    getFocusFallbacks,
  } = options;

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
  let latestSubmittedCountHintText = isSoloMode
    ? t("input.waitingBots")
    : t("input.waitingPlayers");
  let lastRenderedHintText = "";

  let guessInput: HTMLInputElement | null = null;
  let guessLabel: HTMLLabelElement | null = null;
  let liveFeedbackMsgEl: HTMLElement | null = null;
  let submitBtn: HTMLButtonElement | null = null;
  let cancelEditBtn: HTMLButtonElement | null = null;
  let lockedGuessIndicatorText: HTMLElement | null = null;
  let editGuessBtn: HTMLButtonElement | null = null;
  let submittedCountHint: HTMLElement | null = null;
  let sendingFocusFallback: HTMLElement | null = null;

  const liveFeedbackAnnouncer = createLiveFeedbackAnnouncer();

  const clearSendTimeout = (): void => {
    if (sendTimeoutHandle !== null) {
      clearTimeout(sendTimeoutHandle);
      sendTimeoutHandle = null;
    }
  };

  const syncInteractiveLockState = (): void => {
    const editLocked = !canEditSubmitted();
    if (editGuessBtn && editGuessBtn.disabled !== editLocked) {
      setDisabledPreservingFocus(editGuessBtn, editLocked, ...getFocusFallbacks());
    }
    const inputDisabled = !canAcceptInput() || submitState === "sending";
    if (guessInput && guessInput.disabled !== inputDisabled) {
      setDisabledPreservingFocus(guessInput, inputDisabled, ...getFocusFallbacks());
    }
    if (submitBtn && submitBtn.disabled !== inputDisabled) {
      setDisabledPreservingFocus(submitBtn, inputDisabled, ...getFocusFallbacks());
    }
    const cancelDisabled = submitState === "sending" || isRoomFinalizing();
    if (cancelEditBtn && cancelEditBtn.disabled !== cancelDisabled) {
      setDisabledPreservingFocus(cancelEditBtn, cancelDisabled, ...getFocusFallbacks());
    }
  };

  const renderGuessForm = (initialValue = ""): void => {
    liveFeedbackAnnouncer.reset();
    editGuessBtn = null;
    cancelEditBtn = null;
    lockedGuessIndicatorText = null;
    submittedCountHint = null;
    lastRenderedHintText = "";

    const activeCountry = resolveGameCountry(getLatestRoom().settings.country);
    const activeCountryMeta = getCountryMeta(activeCountry);

    const liveFeedbackMsg = applyUiLocaleAttributes(
      el("p", {
        id: "live-constraint-feedback",
        className: `${LIVE_FEEDBACK_BASE_CLASS} text-slate-300`,
        attrs: { hidden: true },
      }),
      uiLocale,
    );
    liveFeedbackMsgEl = liveFeedbackMsg;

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
      el("span", { text: isEditingSubmitted ? t("input.updateName") : t("input.submitName") }),
    );
    submitBtn = localSubmitBtn;

    const showEditControls = isEditingSubmitted && Boolean(confirmedGuessText);

    const cancelEdit = (): void => {
      if (submitState === "sending" || isRoomFinalizing() || !confirmedGuessText) return;
      renderLockedSubmissionCard(confirmedGuessText);
      announcePolite(t("input.editCancelledSr", { guess: confirmedGuessText }));
    };

    const localCancelEditBtn = showEditControls
      ? el(
          "button",
          {
            id: "btn-cancel-edit",
            className:
              "w-full min-h-[54px] rounded-2xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-45 disabled:pointer-events-none border border-slate-600/80 text-slate-200 font-bold text-base px-5 inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button", disabled: submitState === "sending" || isRoomFinalizing() },
            on: { click: cancelEdit },
          },
          icon(X, "w-4 h-4 text-slate-400"),
          el("span", { text: t("input.cancelEdit") }),
        )
      : null;
    cancelEditBtn = localCancelEditBtn;

    const lockedGuessIndicator = showEditControls
      ? (() => {
          const textEl = el("span", {
            text: t("input.lockedGuessIndicator", { guess: confirmedGuessText }),
          });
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
      const fallbacks = getFocusFallbacks();
      if (sending) {
        const movedFromSubmit = setDisabledPreservingFocus(localSubmitBtn, true, ...fallbacks);
        localSubmitBtn.setAttribute("aria-busy", "true");
        localSubmitBtn.replaceChildren(
          icon(LoaderCircle, "w-5 h-5 animate-spin"),
          el("span", { text: t("input.sending") }),
        );
        const movedFromInput = guessInput
          ? setDisabledPreservingFocus(guessInput, true, ...fallbacks)
          : null;
        const movedFromCancel = cancelEditBtn
          ? setDisabledPreservingFocus(cancelEditBtn, true, ...fallbacks)
          : null;
        sendingFocusFallback = movedFromSubmit ?? movedFromInput ?? movedFromCancel;
      } else {
        sendingFocusFallback = null;
        const locked = !canAcceptInput();
        setDisabledPreservingFocus(localSubmitBtn, locked, ...fallbacks);
        localSubmitBtn.removeAttribute("aria-busy");
        localSubmitBtn.replaceChildren(
          icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
          el("span", { text: isEditingSubmitted ? t("input.updateName") : t("input.submitName") }),
        );
        if (guessInput) {
          setDisabledPreservingFocus(guessInput, locked, ...fallbacks);
        }
        if (cancelEditBtn) {
          setDisabledPreservingFocus(cancelEditBtn, isRoomFinalizing(), ...fallbacks);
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
        "namesis-input w-full min-h-[60px] rounded-2xl bg-slate-950/85 border-2 px-4 text-center text-2xl sm:text-3xl font-black text-white placeholder:text-lg placeholder:font-medium transition",
      attrs: {
        type: "text",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
        enterkeyhint: "send",
        maxlength: "30",
        placeholder: activeCountryMeta.inputPlaceholder,
        "aria-describedby": "live-constraint-feedback",
      },
    });
    guessInput.value = initialValue;
    syncCountryInputAttributes(guessInput, activeCountry, uiLocale);

    const clearLiveFeedback = (): void => {
      liveFeedbackAnnouncer.reset();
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
      const currentCountry = resolveGameCountry(getLatestRoom().settings.country);
      const result = validateLiveInput(rawValue, initialRoom.constraint, currentCountry, uiLocale);
      syncSubmitButtonState(result.canSubmit);
      applyUiLocaleAttributes(liveFeedbackMsg, uiLocale);
      liveFeedbackMsg.textContent = result.message;
      liveFeedbackMsg.className = `${LIVE_FEEDBACK_BASE_CLASS} ${getLiveFeedbackToneClass(result)}`;
      liveFeedbackMsg.hidden = false;
      liveFeedbackAnnouncer.schedule(result.message);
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
        syncCountryInputAttributes(
          guessInput,
          resolveGameCountry(getLatestRoom().settings.country),
          uiLocale,
        );
        updateLiveFeedback(guessInput.value);
      }
    });

    const showSubmitError = (msg: string, isValidationMessage = false): void => {
      clearLiveFeedback();
      if (isValidationMessage) {
        applyUiLocaleAttributes(submitErrorMsg, uiLocale);
      } else {
        submitErrorMsg.removeAttribute("dir");
        submitErrorMsg.removeAttribute("lang");
      }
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

    guessLabel = applyUiLocaleAttributes(
      el("label", {
        className: "sr-only",
        text: activeCountryMeta.inputLabel,
        attrs: { for: "inp-guess" },
      }),
      uiLocale,
    );

    const form = el(
      "form",
      {
        className: "input-guess-form glass-card rounded-3xl p-5 sm:p-6 flex flex-col gap-3.5",
        attrs: { novalidate: true },
        on: {
          keydown: (ev) => {
            if (
              ev.key === "Escape" &&
              isEditingSubmitted &&
              submitState !== "sending" &&
              !isRoomFinalizing() &&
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
              resolveGameCountry(getLatestRoom().settings.country),
              uiLocale,
            );

            if (!result.canSubmit) {
              syncSubmitButtonState(false);
              showSubmitError(result.message, true);
              return;
            }

            clearLiveFeedback();
            clearSubmitError();
            pendingGuessText = raw;

            let submitOutcome: boolean | Promise<boolean> | undefined;
            try {
              submitOutcome = onSubmitGuess(raw);
            } catch (err) {
              reportDiagnostic("ui.input_submit", err, {
                failureStage: "submit_guess",
                phase: "room:input",
                errorKind: classifyErrorKind(err),
              });
              handleSendFailure(t("input.sendFailed"));
              return;
            }

            if (submitOutcome === undefined || submitOutcome === true) {
              renderLockedSubmissionCard(raw);
              return;
            }

            if (submitOutcome === false) {
              handleSendFailure(t("input.sendFailed"));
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
              handleSendFailure(t("input.sendTimeout"));
            }, GUESS_SEND_TIMEOUT_MS);

            void Promise.resolve(submitOutcome).then(
              (delivered) => {
                if (token !== pendingSubmitToken || submitState !== "sending") return;
                if (delivered) {
                  renderLockedSubmissionCard(raw, focusedBeforeSend);
                } else {
                  handleSendFailure(t("input.sendFailed"));
                }
              },
              () => {
                if (token !== pendingSubmitToken || submitState !== "sending") return;
                handleSendFailure(t("input.sendFailed"));
              },
            );
          },
        },
      },
      lockedGuessIndicator,
      guessLabel,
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
    const fallbackTarget = sendingFocusFallback;
    sendingFocusFallback = null;
    const shouldMoveFocus =
      isFocusWithin(guessCardSlot) ||
      (restoreIfBody &&
        typeof document !== "undefined" &&
        (document.activeElement === document.body ||
          (fallbackTarget !== null && document.activeElement === fallbackTarget)));
    clearSendTimeout();
    liveFeedbackAnnouncer.reset();
    pendingSubmitToken += 1;
    if (guessText) {
      confirmedGuessText = guessText;
    }
    pendingGuessText = "";
    hasSubmittedLocally = true;
    submitState = "locked";
    isEditingSubmitted = false;
    guessInput = null;
    guessLabel = null;
    liveFeedbackMsgEl = null;
    submitBtn = null;
    cancelEditBtn = null;
    lockedGuessIndicatorText = null;
    submittedCountHint = el("p", {
      className: "text-sm text-slate-300 font-medium",
      text: latestSubmittedCountHintText,
    });
    lastRenderedHintText = latestSubmittedCountHintText;

    const lockedHeading = el(
      "h2",
      {
        className: "text-xl font-black text-white",
        attrs: { tabindex: "-1" },
      },
      t("input.guessLockedHeading"),
      " ",
      decorativeIcon("🔒"),
    );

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
          el("span", { text: t("input.editGuess") }),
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

  return {
    mountInitial: () => {
      if (hasSubmittedLocally) {
        renderLockedSubmissionCard(confirmedGuessText);
      } else {
        renderGuessForm();
      }
    },
    syncInteractiveLockState,
    syncSubmittedRoomState: (room: RoomState, submittedSet: ReadonlySet<string>) => {
      // If local player's submission came back via SYNC_ROOM (e.g., after reconnect), lock cleanly —
      // never tear down `#inp-guess` if the player is actively editing a submitted guess!
      const currentSubmission =
        !isSpectator && localPlayerId
          ? getOwnRecordValue(room.submissions[room.round], localPlayerId)
          : undefined;
      if (currentSubmission?.rawName) {
        confirmedGuessText = currentSubmission.rawName;
        if (lockedGuessIndicatorText && isEditingSubmitted) {
          lockedGuessIndicatorText.textContent = t("input.lockedGuessIndicator", {
            guess: confirmedGuessText,
          });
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
          currentSubmission?.rawName ||
          pendingGuessText ||
          confirmedGuessText ||
          t("input.submittedFallback");
        renderLockedSubmissionCard(resolvedGuess);
      }
    },
    syncSubmittedCountHint: (hintText: string) => {
      latestSubmittedCountHintText = hintText;
      if (submittedCountHint && latestSubmittedCountHintText !== lastRenderedHintText) {
        lastRenderedHintText = latestSubmittedCountHintText;
        submittedCountHint.textContent = latestSubmittedCountHintText;
      }
    },
    syncCountryMeta: (country, activeCountryMeta) => {
      if (guessInput) {
        syncCountryInputAttributes(guessInput, country, uiLocale);
        if (guessInput.getAttribute("placeholder") !== activeCountryMeta.inputPlaceholder) {
          guessInput.setAttribute("placeholder", activeCountryMeta.inputPlaceholder);
        }
      }
      if (guessLabel) {
        if (guessLabel.textContent !== activeCountryMeta.inputLabel) {
          guessLabel.textContent = activeCountryMeta.inputLabel;
        }
        applyUiLocaleAttributes(guessLabel, uiLocale);
      }
      if (liveFeedbackMsgEl) {
        applyUiLocaleAttributes(liveFeedbackMsgEl, uiLocale);
      }
    },
    hasSubmittedLocally: () => hasSubmittedLocally,
    getGuessInput: () => guessInput,
    focusInput: () => {
      if (guessInput && !guessInput.disabled) {
        guessInput.focus();
      }
    },
    dispose: () => {
      clearSendTimeout();
      liveFeedbackAnnouncer.dispose();
      pendingSubmitToken += 1;
    },
  };
}
