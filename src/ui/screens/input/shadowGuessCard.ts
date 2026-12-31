/**
 * Input screen spectator / mid-round shadow play-along guess card controller.
 * Strictly client-local (persisted via `shadowGuessStore`, never sends network traffic).
 */

import { CheckCircle2, Eye, Lock, Pencil, Sparkles, X } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { validateLiveInput } from "@/engine/constraints";
import { t } from "@/i18n";
import { type RoomState, resolveGameCountry, type UiLocale } from "@/types";
import { announceAssertive, announcePolite } from "../../announcer";
import {
  applyCountryNameAttributes,
  applyUiLocaleAttributes,
  isolateCountryNameText,
} from "../../bidi";
import {
  el,
  focusFirstAvailable,
  icon,
  isFocusWithin,
  setDisabledPreservingFocus,
  setFieldError,
} from "../../dom";
import {
  loadShadowGuess,
  pruneShadowGuessForRoomRound,
  saveShadowGuess,
} from "../../shadowGuessStore";
import {
  createLiveFeedbackAnnouncer,
  getLiveFeedbackToneClass,
  LIVE_FEEDBACK_BASE_CLASS,
} from "./guessCard";

const SHADOW_BTN_BASE_CLASS =
  "w-full min-h-[54px] rounded-full disabled:opacity-45 disabled:pointer-events-none font-black text-lg px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.98]";
const SHADOW_BTN_READY_CLASS = `${SHADOW_BTN_BASE_CLASS} bg-gradient-to-r from-cyan-500 to-indigo-500 hover:from-cyan-400 hover:to-indigo-400 text-white shadow-[0_8px_24px_-6px_rgba(34,211,238,0.45)]`;
const SHADOW_BTN_BLOCKED_CLASS = `${SHADOW_BTN_BASE_CLASS} bg-slate-800/80 border border-slate-700/80 text-slate-300 hover:bg-slate-800`;
const SHADOW_CARD_BASE_CLASS =
  "glass-card rounded-3xl p-5 sm:p-6 space-y-3.5 border border-cyan-400/45 bg-gradient-to-b from-cyan-500/10 to-indigo-500/5 shadow-[0_0_32px_-8px_rgba(34,211,238,0.2)]";

interface ShadowGuessCardOptions {
  initialRoom: RoomState;
  guessCardSlot: HTMLElement;
  isSpectator: boolean;
  isShadowPlayAlong: boolean;
  uiLocale?: UiLocale;
  getLatestRoom: () => RoomState;
  canAcceptInput: () => boolean;
  isRoomFinalizing: () => boolean;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null | undefined>;
}

interface ShadowGuessCardController {
  mountInitial: () => void;
  syncInteractiveLockState: () => void;
  syncCountryMeta: (
    country: RoomState["settings"]["country"],
    activeCountryMeta: ReturnType<typeof getCountryMeta>,
  ) => void;
  getShadowInput: () => HTMLInputElement | null;
  dispose: () => void;
}

export function createShadowGuessCardController(
  options: ShadowGuessCardOptions,
): ShadowGuessCardController {
  const {
    initialRoom,
    guessCardSlot,
    isSpectator,
    isShadowPlayAlong,
    uiLocale,
    getLatestRoom,
    canAcceptInput,
    isRoomFinalizing,
    getFocusFallbacks,
  } = options;

  pruneShadowGuessForRoomRound(initialRoom.code, initialRoom.round);
  let shadowLockedGuessText = isShadowPlayAlong
    ? (loadShadowGuess(initialRoom.code, initialRoom.round) ?? "")
    : "";
  let isEditingShadowGuess = false;

  let shadowInput: HTMLInputElement | null = null;
  let shadowLabel: HTMLLabelElement | null = null;
  let shadowLiveFeedbackEl: HTMLElement | null = null;
  let shadowSubmitBtn: HTMLButtonElement | null = null;
  let shadowEditBtn: HTMLButtonElement | null = null;
  let shadowCancelEditBtn: HTMLButtonElement | null = null;

  const liveFeedbackAnnouncer = createLiveFeedbackAnnouncer();

  const syncInteractiveLockState = (): void => {
    const shadowDisabled = !canAcceptInput();
    if (shadowInput && shadowInput.disabled !== shadowDisabled) {
      setDisabledPreservingFocus(shadowInput, shadowDisabled, ...getFocusFallbacks());
    }
    if (shadowSubmitBtn && shadowSubmitBtn.disabled !== shadowDisabled) {
      setDisabledPreservingFocus(shadowSubmitBtn, shadowDisabled, ...getFocusFallbacks());
    }
    if (shadowEditBtn && shadowEditBtn.disabled !== shadowDisabled) {
      setDisabledPreservingFocus(shadowEditBtn, shadowDisabled, ...getFocusFallbacks());
    }
    const shadowCancelDisabled = isRoomFinalizing();
    if (shadowCancelEditBtn && shadowCancelEditBtn.disabled !== shadowCancelDisabled) {
      setDisabledPreservingFocus(shadowCancelEditBtn, shadowCancelDisabled, ...getFocusFallbacks());
    }
  };

  const buildShadowBadge = (): HTMLElement =>
    el(
      "div",
      { className: "flex justify-center" },
      el(
        "div",
        {
          className:
            "inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
        },
        icon(isSpectator ? Eye : Sparkles, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
        el("span", {
          text: isSpectator ? t("input.shadowSpectatorBadge") : t("input.shadowMidRoundBadge"),
        }),
      ),
    );

  const shadowCardId = isSpectator ? "spectator-watch-card" : "mid-round-shadow-card";

  const renderShadowLockedCard = (guessText: string): void => {
    const shouldMoveFocus = isFocusWithin(guessCardSlot);
    liveFeedbackAnnouncer.reset();
    shadowLockedGuessText = guessText;
    isEditingShadowGuess = false;
    shadowInput = null;
    shadowLabel = null;
    shadowLiveFeedbackEl = null;
    shadowSubmitBtn = null;
    shadowCancelEditBtn = null;

    const lockedHeading = el("h2", {
      className: "text-xl font-black text-white",
      text: t("input.shadowLockedHeading"),
      attrs: { tabindex: "-1" },
    });

    shadowEditBtn = el(
      "button",
      {
        id: "btn-edit-shadow-guess",
        className:
          "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-cyan-400/40 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button", disabled: !canAcceptInput() },
        on: {
          click: () => {
            if (!canAcceptInput()) return;
            isEditingShadowGuess = true;
            renderShadowGuessForm(shadowLockedGuessText);
            if (shadowInput && !shadowInput.disabled) {
              shadowInput.focus();
              const len = shadowInput.value.length;
              shadowInput.setSelectionRange(len, len);
            }
          },
        },
      },
      icon(Pencil, "w-4 h-4 text-cyan-300"),
      el("span", { text: t("input.shadowEditBtn") }),
    );

    guessCardSlot.replaceChildren(
      el(
        "section",
        {
          id: shadowCardId,
          className: `${SHADOW_CARD_BASE_CLASS} text-center`,
          dataset: { shadowPlayAlong: "true", shadowLocked: "true" },
        },
        buildShadowBadge(),
        el(
          "div",
          {
            className:
              "w-12 h-12 mx-auto rounded-2xl bg-cyan-500/15 border border-cyan-400/35 text-cyan-300 flex items-center justify-center",
          },
          icon(Lock, "w-6 h-6"),
        ),
        lockedHeading,
        el(
          "div",
          {
            id: "shadow-locked-guess-value",
            className:
              "inline-block px-5 py-2 rounded-2xl bg-slate-950/80 border border-cyan-400/30 text-2xl font-black text-cyan-200",
          },
          isolateCountryNameText(guessText, getLatestRoom().settings.country),
        ),
        el("p", {
          className: "text-xs sm:text-sm text-slate-300",
          text: isSpectator ? t("input.shadowLockedCaption") : t("input.shadowMidRoundCaption"),
        }),
        el("div", { className: "pt-1 flex justify-center" }, shadowEditBtn),
      ),
    );

    syncInteractiveLockState();
    if (shouldMoveFocus) {
      focusFirstAvailable(shadowEditBtn, lockedHeading);
    }
  };

  const renderShadowGuessForm = (initialValue = ""): void => {
    liveFeedbackAnnouncer.reset();
    shadowEditBtn = null;
    shadowCancelEditBtn = null;

    const activeCountry = resolveGameCountry(getLatestRoom().settings.country);
    const activeCountryMeta = getCountryMeta(activeCountry);

    const liveFeedbackText = el("span");
    const liveFeedbackIconSlot = el("span", {
      className: "inline-flex items-center shrink-0",
      attrs: { hidden: true },
    });
    const liveFeedbackMsg = applyUiLocaleAttributes(
      el(
        "p",
        {
          id: "shadow-live-feedback",
          className: `${LIVE_FEEDBACK_BASE_CLASS} inline-flex items-center justify-center gap-1.5 text-slate-300`,
          attrs: { hidden: true },
        },
        liveFeedbackIconSlot,
        liveFeedbackText,
      ),
      uiLocale,
    );
    shadowLiveFeedbackEl = liveFeedbackMsg;

    const submitErrorMsg = el("p", {
      id: "shadow-submit-error-msg",
      className: `${LIVE_FEEDBACK_BASE_CLASS} text-rose-300`,
      attrs: { hidden: true },
    });

    const feedbackSlot = el(
      "div",
      {
        id: "shadow-feedback-slot",
        className: "min-h-[2rem] flex items-center justify-center",
      },
      liveFeedbackMsg,
      submitErrorMsg,
    );

    const localShadowSubmitBtn = el(
      "button",
      {
        id: "btn-lock-shadow-guess",
        className: SHADOW_BTN_BLOCKED_CLASS,
        attrs: { type: "submit", "aria-disabled": "true" },
      },
      el("span", {
        text: isEditingShadowGuess ? t("input.shadowUpdateBtn") : t("input.shadowLockBtn"),
      }),
    );
    shadowSubmitBtn = localShadowSubmitBtn;

    const showCancelEdit = isEditingShadowGuess && Boolean(shadowLockedGuessText);
    const cancelShadowEdit = (): void => {
      if (isRoomFinalizing() || !shadowLockedGuessText) return;
      renderShadowLockedCard(shadowLockedGuessText);
      announcePolite(t("input.editCancelledSr", { guess: shadowLockedGuessText }));
    };

    const localCancelShadowBtn = showCancelEdit
      ? el(
          "button",
          {
            id: "btn-cancel-shadow-edit",
            className:
              "w-full min-h-[54px] rounded-full bg-slate-800/90 hover:bg-slate-700 disabled:opacity-45 disabled:pointer-events-none border border-slate-600/80 text-slate-200 font-bold text-base px-5 inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button", disabled: isRoomFinalizing() },
            on: { click: cancelShadowEdit },
          },
          icon(X, "w-4 h-4 text-slate-400"),
          el("span", { text: t("input.cancelEdit") }),
        )
      : null;
    shadowCancelEditBtn = localCancelShadowBtn;

    const actionRow = localCancelShadowBtn
      ? el(
          "div",
          { className: "grid grid-cols-1 sm:grid-cols-2 gap-3" },
          localShadowSubmitBtn,
          localCancelShadowBtn,
        )
      : localShadowSubmitBtn;

    const syncShadowBtnState = (canSubmit: boolean): void => {
      if (canSubmit) {
        localShadowSubmitBtn.removeAttribute("aria-disabled");
        localShadowSubmitBtn.className = SHADOW_BTN_READY_CLASS;
      } else {
        localShadowSubmitBtn.setAttribute("aria-disabled", "true");
        localShadowSubmitBtn.className = SHADOW_BTN_BLOCKED_CLASS;
      }
    };

    const localShadowInput = applyCountryNameAttributes(
      el("input", {
        id: "inp-shadow-guess",
        className:
          "namesis-input w-full min-h-[60px] rounded-2xl bg-slate-950/85 border-2 border-slate-700/80 focus:border-cyan-400 px-4 text-center text-2xl sm:text-3xl font-black text-white placeholder:text-lg placeholder:font-medium transition",
        attrs: {
          type: "text",
          autocomplete: "off",
          autocorrect: "off",
          autocapitalize: "off",
          spellcheck: "false",
          enterkeyhint: "done",
          maxlength: "30",
          placeholder: activeCountryMeta.inputPlaceholder,
          "aria-describedby": "shadow-live-feedback",
        },
      }),
      activeCountry,
    );
    shadowInput = localShadowInput;
    localShadowInput.value = initialValue;

    const clearShadowFeedback = (): void => {
      liveFeedbackAnnouncer.reset();
      if (!liveFeedbackMsg.hidden || liveFeedbackText.textContent) {
        liveFeedbackMsg.hidden = true;
        liveFeedbackText.textContent = "";
        liveFeedbackIconSlot.hidden = true;
        liveFeedbackIconSlot.replaceChildren();
      }
    };

    const updateShadowLiveFeedback = (rawValue: string): void => {
      if (!rawValue.trim()) {
        clearShadowFeedback();
        syncShadowBtnState(false);
        return;
      }
      const currentCountry = resolveGameCountry(getLatestRoom().settings.country);
      // Spoiler-free syntax and deterministic-constraint validation ONLY;
      // NEVER query NameDatabase during the input phase.
      const result = validateLiveInput(rawValue, initialRoom.constraint, currentCountry, uiLocale);
      syncShadowBtnState(result.canSubmit);
      applyUiLocaleAttributes(liveFeedbackMsg, uiLocale);
      liveFeedbackMsg.className = `${LIVE_FEEDBACK_BASE_CLASS} inline-flex items-center justify-center gap-1.5 ${getLiveFeedbackToneClass(result)}`;
      if (result.level === "valid" && result.matchesConstraint !== "deferred") {
        liveFeedbackText.textContent = result.message.replace(/\s*✓\s*$/u, "");
        liveFeedbackIconSlot.replaceChildren(icon(CheckCircle2, "w-4 h-4 text-emerald-400"));
        liveFeedbackIconSlot.hidden = false;
      } else {
        liveFeedbackText.textContent = result.message;
        liveFeedbackIconSlot.replaceChildren();
        liveFeedbackIconSlot.hidden = true;
      }
      liveFeedbackMsg.hidden = false;
      liveFeedbackAnnouncer.schedule(result.message);
    };

    const clearShadowError = (): void => {
      if (!submitErrorMsg.hidden || submitErrorMsg.textContent) {
        submitErrorMsg.hidden = true;
        submitErrorMsg.textContent = "";
      }
      setFieldError(shadowInput, "shadow-submit-error-msg", false);
    };

    localShadowInput.addEventListener("input", () => {
      if (!submitErrorMsg.hidden || localShadowInput.getAttribute("aria-invalid") === "true") {
        clearShadowError();
      }
      updateShadowLiveFeedback(localShadowInput.value);
    });

    shadowLabel = applyUiLocaleAttributes(
      el("label", {
        className: "sr-only",
        text: activeCountryMeta.inputLabel,
        attrs: { for: "inp-shadow-guess" },
      }),
      uiLocale,
    );

    const form = el(
      "form",
      {
        id: shadowCardId,
        className: SHADOW_CARD_BASE_CLASS,
        attrs: { novalidate: true },
        dataset: { shadowPlayAlong: "true", shadowLocked: "false" },
        on: {
          keydown: (ev) => {
            if (
              ev.key === "Escape" &&
              isEditingShadowGuess &&
              !isRoomFinalizing() &&
              shadowLockedGuessText
            ) {
              ev.preventDefault();
              ev.stopPropagation();
              cancelShadowEdit();
            }
          },
          submit: (ev) => {
            ev.preventDefault();
            if (!shadowInput || shadowInput.disabled || !canAcceptInput()) {
              return;
            }
            const raw = shadowInput.value.trim();
            const currentCountry = resolveGameCountry(getLatestRoom().settings.country);
            const result = validateLiveInput(raw, initialRoom.constraint, currentCountry, uiLocale);
            if (!result.canSubmit) {
              syncShadowBtnState(false);
              clearShadowFeedback();
              applyUiLocaleAttributes(submitErrorMsg, uiLocale);
              submitErrorMsg.textContent = result.message;
              submitErrorMsg.hidden = false;
              setFieldError(shadowInput, "shadow-submit-error-msg", true);
              announceAssertive(result.message);
              shadowInput.focus();
              return;
            }

            // Strictly client-local: NEVER call callbacks.onSubmitGuess or send network traffic!
            clearShadowFeedback();
            clearShadowError();
            const latestRoom = getLatestRoom();
            saveShadowGuess(latestRoom.code, latestRoom.round, raw);
            renderShadowLockedCard(raw);
            announcePolite(t("input.shadowLockedSr", { guess: raw }));
          },
        },
      },
      buildShadowBadge(),
      shadowLabel,
      shadowInput,
      feedbackSlot,
      actionRow,
      el("p", {
        className: "text-xs text-slate-300/85 text-center leading-relaxed",
        text: isSpectator ? t("input.shadowCaption") : t("input.shadowMidRoundCaption"),
      }),
    );

    if (initialValue.trim()) {
      updateShadowLiveFeedback(initialValue);
    }

    guessCardSlot.replaceChildren(form);
    syncInteractiveLockState();
  };

  return {
    mountInitial: () => {
      if (shadowLockedGuessText) {
        renderShadowLockedCard(shadowLockedGuessText);
      } else {
        renderShadowGuessForm();
      }
    },
    syncInteractiveLockState,
    syncCountryMeta: (country, activeCountryMeta) => {
      if (shadowInput) {
        applyCountryNameAttributes(shadowInput, country);
        if (shadowInput.getAttribute("placeholder") !== activeCountryMeta.inputPlaceholder) {
          shadowInput.setAttribute("placeholder", activeCountryMeta.inputPlaceholder);
        }
      }
      if (shadowLabel) {
        if (shadowLabel.textContent !== activeCountryMeta.inputLabel) {
          shadowLabel.textContent = activeCountryMeta.inputLabel;
        }
        applyUiLocaleAttributes(shadowLabel, uiLocale);
      }
      if (shadowLiveFeedbackEl) {
        applyUiLocaleAttributes(shadowLiveFeedbackEl, uiLocale);
      }
    },
    getShadowInput: () => shadowInput,
    dispose: () => {
      liveFeedbackAnnouncer.dispose();
    },
  };
}
