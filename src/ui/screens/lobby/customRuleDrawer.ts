import { Check, ChevronDown, Copy, MoreHorizontal, Share2, X } from "lucide";
import { getCountryDescriptor } from "@/data/countryRegistry";
import {
  getAllActiveConstraintIds,
  getClassicActiveConstraintIds,
  getConstraintsForCountry,
  getSpicyActiveConstraintIds,
  normalizeCustomConstraintPool,
} from "@/engine/constraints";
import { getLocale, getLocaleDir, t, type UiLocale } from "@/i18n";
import {
  buildRulePresetUrl,
  deleteRulePreset,
  loadRulePresets,
  MAX_RULE_PRESET_NAME_LENGTH,
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  type RulePresetCollisionPolicy,
  type SavedRulePreset,
  saveRulePreset,
} from "@/network/rulePresets";
import { detectSafeBaseUrl } from "@/network/url";
import {
  type ConstraintDefinition,
  type ConstraintId,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  type GameSettings,
  type RoomState,
  resolveGameCountry,
} from "@/types";
import { announceAssertive, announcePolite } from "../../announcer";
import { applyUiLocaleAttributes } from "../../bidi";
import {
  decorativeIcon,
  el,
  icon,
  replaceChildrenPreservingFocus,
  setFieldError,
  shareOrCopy,
  transferFocusIfContained,
} from "../../dom";
import {
  createShareActionRow,
  type ShareActionRowHandle,
  type ShareIntentPayload,
} from "../../shareIntents";
import type { ToastOptions } from "../../shell/toastController";
import {
  formatCustomModeBadgeText,
  type LobbyConstraintMode,
  resolveLobbyMode,
} from "./modePresets";

interface CustomRuleDrawerOptions {
  initialRoom: RoomState;
  soloMode: boolean;
  initialBaseUrl: string;
  uiLocale?: UiLocale;
  initialPresetName?: string;
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onNotify: (message: string, options?: ToastOptions) => void;
}

interface CustomRuleDrawerHandle {
  element: HTMLElement;
  applyPool: (nextPool: readonly ConstraintId[]) => void;
  clearGuardrail: () => void;
  sync: (room: RoomState, mode: LobbyConstraintMode) => void;
  dispose: () => void;
}

function customRuleItemClass(tier: "classic" | "spicy", checked: boolean): string {
  if (!checked) {
    return "min-h-[44px] flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-slate-900/60 border border-slate-700/65 hover:border-slate-600 cursor-pointer select-none transition";
  }
  return tier === "classic"
    ? "min-h-[44px] flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-indigo-950/55 border border-indigo-500/45 cursor-pointer select-none transition"
    : "min-h-[44px] flex items-center justify-between gap-2.5 px-3 py-2 rounded-xl bg-rose-950/45 border border-rose-500/45 cursor-pointer select-none transition";
}

function isSameRuleSet(a: readonly ConstraintId[], b: readonly ConstraintId[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set<ConstraintId>(b);
  return a.every((id) => setB.has(id));
}

export function createCustomRuleDrawer(options: CustomRuleDrawerOptions): CustomRuleDrawerHandle {
  const { initialRoom, soloMode, initialBaseUrl, uiLocale, onUpdateSettings, onNotify } = options;

  let currentRoom = initialRoom;
  let disposed = false;
  let rulesExpanded = false;
  let shareOverflowOpen = false;
  let copyPresetResetTimer: number | null = null;
  const COPY_PRESET_FEEDBACK_MS = 1800;
  let renderedCustomDrawerCountry: CountryCode | null = null;
  let customGuardrailTriggered = false;
  let lastCustomDrawerCountry: CountryCode = resolveGameCountry(initialRoom.settings.country);
  let lastCustomDrawerPool: readonly ConstraintId[] = normalizeCustomConstraintPool(
    initialRoom.settings.customConstraintPool,
    lastCustomDrawerCountry,
  );
  let customCountrySwitchNotice: {
    country: CountryCode;
    selected: number;
    total: number;
  } | null = null;

  const customRuleItems = new Map<
    ConstraintId,
    {
      labelEl: HTMLLabelElement;
      checkbox: HTMLInputElement;
      titleEl: HTMLElement;
      descEl: HTMLElement;
      tier: "classic" | "spicy";
    }
  >();

  const getRoomCountry = (room: RoomState = currentRoom): CountryCode =>
    room.settings.country ?? DEFAULT_COUNTRY_CODE;

  const applyPool = (nextPool: readonly ConstraintId[]): void => {
    const normalized = normalizeCustomConstraintPool(nextPool, getRoomCountry());
    customGuardrailTriggered = false;
    customCountrySwitchNotice = null;
    onUpdateSettings({
      constraintMode: "custom",
      customConstraintPool: normalized,
      customConstraintId: normalized[0] ?? "none",
    });
  };

  const clearGuardrail = (): void => {
    customGuardrailTriggered = false;
  };

  const customPoolCountBadge = el("span", {
    id: "custom-pool-count-badge",
    className:
      "px-2.5 py-0.5 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-300 text-xs font-semibold",
  });

  const customPresetAllBtn = el("button", {
    id: "btn-custom-preset-all",
    className:
      "min-h-[44px] px-2.5 py-1 rounded-lg bg-slate-800/80 border border-slate-700/70 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition",
    text: "",
    attrs: { type: "button" },
    on: {
      click: () => {
        const ids = getAllActiveConstraintIds(getRoomCountry());
        applyPool(ids);
        announcePolite(t("lobby.custom.srAll", { count: ids.length }));
      },
    },
  });

  const customPresetClassicBtn = el("button", {
    id: "btn-custom-preset-classic",
    className:
      "min-h-[44px] px-2.5 py-1 rounded-lg bg-indigo-950/70 border border-indigo-500/35 hover:bg-indigo-900/70 text-indigo-200 text-xs font-semibold transition",
    text: "",
    attrs: { type: "button" },
    on: {
      click: () => {
        const ids = getClassicActiveConstraintIds(getRoomCountry());
        applyPool(ids);
        announcePolite(t("lobby.custom.srClassic", { count: ids.length }));
      },
    },
  });

  const customPresetSpicyBtn = el("button", {
    id: "btn-custom-preset-spicy",
    className:
      "min-h-[44px] px-2.5 py-1 rounded-lg bg-rose-950/60 border border-rose-500/35 hover:bg-rose-900/60 text-rose-200 text-xs font-semibold transition",
    text: "",
    attrs: { type: "button" },
    on: {
      click: () => {
        const ids = getSpicyActiveConstraintIds(getRoomCountry());
        applyPool(ids);
        announcePolite(t("lobby.custom.srSpicy", { count: ids.length }));
      },
    },
  });

  const customPoolGuardrail = el("p", {
    id: "custom-pool-guardrail",
    className:
      "rounded-xl border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200",
    text: t("lobby.custom.guardrail"),
    attrs: { hidden: true },
  });

  const customPoolCountryNoticeText = el("span", {
    id: "custom-pool-country-notice-text",
    className: "text-xs font-medium text-amber-200 leading-snug min-w-0 flex-1",
  });

  const customCountryNoticeSelectAllBtn = el("button", {
    id: "btn-custom-country-notice-select-all",
    className:
      "min-h-[36px] px-2.5 py-1 rounded-lg bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 text-xs font-bold transition shrink-0",
    text: t("lobby.custom.countrySwitchSelectAll"),
    attrs: { type: "button" },
    on: {
      click: () => {
        const ids = getAllActiveConstraintIds(getRoomCountry());
        applyPool(ids);
        announcePolite(t("lobby.custom.srAll", { count: ids.length }));
      },
    },
  });

  const customCountryNoticeDismissBtn = el(
    "button",
    {
      id: "btn-custom-country-notice-dismiss",
      className:
        "min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-amber-300/80 hover:text-amber-100 hover:bg-amber-400/15 transition shrink-0",
      attrs: {
        type: "button",
        "aria-label": t("lobby.custom.countrySwitchDismiss"),
      },
      on: {
        click: () => {
          customCountrySwitchNotice = null;
          transferFocusIfContained(
            customPoolCountryNotice,
            customPresetAllBtn,
            customPresetNameInput,
          );
          customPoolCountryNotice.hidden = true;
          customPoolCountryNotice.classList.add("hidden");
        },
      },
    },
    icon(X, "w-4 h-4"),
  );

  const customPoolCountryNotice = el(
    "div",
    {
      id: "custom-pool-country-notice",
      className:
        "hidden flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-start",
      attrs: {
        dir: getLocaleDir(),
        hidden: true,
      },
    },
    customPoolCountryNoticeText,
    el(
      "div",
      { className: "flex items-center gap-1.5 shrink-0" },
      customCountryNoticeSelectAllBtn,
      customCountryNoticeDismissBtn,
    ),
  );

  const buildRuleSection = (
    title: string,
    tier: "classic" | "spicy",
    rules: readonly ConstraintDefinition[],
  ): HTMLElement => {
    const dotClass = tier === "classic" ? "bg-indigo-400" : "bg-rose-400";
    const headingClass = tier === "classic" ? "text-indigo-300" : "text-rose-300";
    const checkboxAccent = tier === "classic" ? "accent-indigo-400" : "accent-rose-400";

    const grid = el("div", {
      className: "grid grid-cols-1 sm:grid-cols-2 gap-2",
      dataset: { customRuleGroup: tier },
    });

    for (const rule of rules) {
      const titleEl = el("span", {
        className: "block text-xs font-bold text-slate-300 leading-snug",
        text: rule.label,
      });
      const descEl = el("span", {
        className: "block text-[11px] text-slate-400 leading-snug mt-0.5",
        text: rule.description,
      });
      const checkbox = el("input", {
        id: `custom-rule-${rule.id}`,
        className: `w-4 h-4 shrink-0 rounded border-slate-600 bg-slate-900 ${checkboxAccent} focus:ring-amber-400 focus:ring-offset-0`,
        attrs: { type: "checkbox" },
        dataset: { customRuleId: rule.id, customRuleTier: tier },
        on: {
          change: () => {
            const roomCountry = getRoomCountry();
            const currentPool = normalizeCustomConstraintPool(
              currentRoom.settings.customConstraintPool,
              roomCountry,
            );
            const nextSet = new Set<ConstraintId>(currentPool);
            if (checkbox.checked) {
              nextSet.add(rule.id);
            } else {
              if (nextSet.size <= 1 && nextSet.has(rule.id)) {
                checkbox.checked = true;
                customGuardrailTriggered = true;
                customPoolGuardrail.hidden = false;
                announcePolite(t("lobby.custom.guardrail"));
                return;
              }
              nextSet.delete(rule.id);
            }
            const orderedPool = getAllActiveConstraintIds(roomCountry).filter((id) =>
              nextSet.has(id),
            );
            applyPool(orderedPool);
          },
        },
      });

      const labelEl = applyUiLocaleAttributes(
        el(
          "label",
          {
            className: customRuleItemClass(tier, false),
            attrs: { for: `custom-rule-${rule.id}` },
          },
          el("span", { className: "min-w-0 flex-1" }, titleEl, descEl),
          checkbox,
        ),
        uiLocale,
      );

      customRuleItems.set(rule.id, {
        labelEl,
        checkbox,
        titleEl,
        descEl,
        tier,
      });
      grid.appendChild(labelEl);
    }

    return el(
      "fieldset",
      { className: "border-0 p-0 m-0 min-w-0" },
      el(
        "legend",
        { className: "w-full p-0 mb-2 text-start", attrs: { dir: getLocaleDir() } },
        el(
          "span",
          { className: "inline-flex items-center gap-1.5" },
          el("span", {
            className: `w-2 h-2 rounded-full ${dotClass}`,
            attrs: { "aria-hidden": "true" },
          }),
          el(
            "span",
            { className: `text-xs font-bold ${headingClass}` },
            title,
            ...(tier === "spicy" ? [" ", decorativeIcon("🌶️")] : []),
          ),
        ),
      ),
      grid,
    );
  };

  let customPoolGuestPreviewBadge: HTMLElement | null = null;
  let customPoolGuestPreview: HTMLElement | null = null;
  if (!soloMode) {
    customPoolGuestPreviewBadge = el("span", {
      id: "custom-pool-guest-preview-badge",
      className: "text-amber-300 font-semibold",
    });
    customPoolGuestPreview = el(
      "div",
      {
        id: "custom-pool-guest-preview",
        className:
          "pt-2.5 border-t border-slate-700/60 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400",
      },
      el("span", {}, t("lobby.custom.guestPreviewPrefix"), customPoolGuestPreviewBadge),
      el("span", {
        className: "text-slate-400",
        text: t("lobby.custom.shareFooterHint"),
      }),
    );
  }

  const customPresetFeedbackEl = el("div", {
    id: "custom-preset-feedback",
    className: "text-xs font-semibold text-rose-300",
    attrs: { hidden: true },
  });

  const showPresetFeedback = (message: string, isError = false, isNameFieldError = false): void => {
    transferFocusIfContained(customPresetFeedbackEl, customPresetNameInput, saveCustomPresetBtn);
    delete customPresetFeedbackEl.dataset.presetConflict;
    customPresetFeedbackEl.textContent = message;
    customPresetFeedbackEl.className = isError
      ? "text-xs font-semibold text-rose-300"
      : "text-xs font-semibold text-amber-200";
    customPresetFeedbackEl.hidden = !message;
    setFieldError(
      customPresetNameInput,
      "custom-preset-feedback",
      Boolean(message && isError && isNameFieldError),
    );
    const normalized = message.trim();
    if (normalized) {
      if (isError) {
        announceAssertive(normalized);
      } else {
        announcePolite(normalized);
      }
    }
  };

  const showPresetCollisionPrompt = (
    conflictingName: string,
    onReplace: () => void,
    onSaveCopy: () => void,
  ): void => {
    const promptText = t("lobby.custom.nameCollisionPrompt", { name: conflictingName });
    const replaceBtn = el("button", {
      id: "btn-custom-preset-replace",
      className:
        "min-h-[36px] px-3 py-1.5 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-extrabold transition active:scale-95",
      text: t("lobby.custom.replaceExistingBtn"),
      attrs: { type: "button" },
      on: { click: onReplace },
    });
    const copyBtn = el("button", {
      id: "btn-custom-preset-save-copy",
      className:
        "min-h-[36px] px-3 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-100 text-xs font-bold transition active:scale-95",
      text: t("lobby.custom.saveCopyBtn"),
      attrs: { type: "button" },
      on: { click: onSaveCopy },
    });
    setFieldError(customPresetNameInput, "custom-preset-feedback", false);
    customPresetFeedbackEl.dataset.presetConflict = "true";
    customPresetFeedbackEl.className =
      "rounded-xl bg-amber-500/10 border border-amber-400/40 p-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-amber-100";
    customPresetFeedbackEl.replaceChildren(
      el("span", { className: "font-semibold leading-snug break-words", text: promptText }),
      el("div", { className: "flex flex-wrap items-center gap-2 shrink-0" }, replaceBtn, copyBtn),
    );
    customPresetFeedbackEl.hidden = false;
    announcePolite(promptText);
  };

  const buildRulePresetSharePayload = (
    ruleIds: readonly ConstraintId[],
    presetName?: string,
  ): ShareIntentPayload | null => {
    const country = getRoomCountry();
    const shareBase = initialBaseUrl || detectSafeBaseUrl() || "";
    const trimmedName = presetName?.trim() || undefined;
    const url = buildRulePresetUrl(shareBase, {
      country,
      ruleIds: [...ruleIds],
      name: trimmedName,
      locale: getLocale(),
    });
    if (!url) return null;

    const count = ruleIds.length;
    const title = trimmedName
      ? t("lobby.custom.shareTitleNamed", { name: trimmedName })
      : t("lobby.custom.shareTitleUnnamed");
    const text = trimmedName
      ? count === 1
        ? t("lobby.custom.shareTextNamedOne", { name: trimmedName })
        : t("lobby.custom.shareTextNamed", { name: trimmedName, count })
      : count === 1
        ? t("lobby.custom.shareTextUnnamedOne")
        : t("lobby.custom.shareTextUnnamed", { count });

    return {
      title,
      text,
      url,
      fallbackText: `${text}\n${url}`,
    };
  };

  const handlePresetCopiedFeedback = (feedbackOptions?: { skipToast?: boolean }): void => {
    if (disposed) return;
    showPresetFeedback("");
    announcePolite(t("lobby.custom.linkCopiedToast"));
    if (!feedbackOptions?.skipToast) {
      onNotify(t("lobby.custom.linkCopiedToast"));
    }
  };

  const handlePresetShareError = (): void => {
    if (disposed) return;
    showPresetFeedback(t("lobby.custom.linkCopyError"), true);
    onNotify(t("lobby.custom.linkCopyError"));
  };

  const shareRulePreset = async (
    ruleIds: readonly ConstraintId[],
    presetName?: string,
  ): Promise<void> => {
    const payload = buildRulePresetSharePayload(ruleIds, presetName);
    if (!payload) {
      handlePresetShareError();
      return;
    }
    const shareData: ShareData = {
      ...(payload.title ? { title: payload.title } : {}),
      text: payload.text,
      ...(payload.url ? { url: payload.url } : {}),
    };
    const outcome = await shareOrCopy(shareData, payload.fallbackText ?? payload.text);
    if (disposed) return;
    if (outcome === "shared" || outcome === "aborted") {
      return;
    }
    if (outcome === "copied") {
      handlePresetCopiedFeedback();
    } else {
      handlePresetShareError();
    }
  };

  const customPresetCountLabel = el("span", {
    id: "custom-presets-count-label",
    className: "text-[11px] font-semibold text-slate-400 tabular-nums",
  });

  const customPresetNameInput = el("input", {
    id: "inp-custom-preset-name",
    className:
      "flex-1 min-w-[96px] min-h-[44px] rounded-xl bg-slate-950/85 border border-slate-700/80 px-3 py-2 text-xs sm:text-sm text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-amber-400/70 transition",
    attrs: {
      type: "text",
      maxlength: String(MAX_RULE_PRESET_NAME_LENGTH),
      placeholder: t("lobby.custom.presetNamePlaceholder"),
      "aria-label": t("lobby.custom.presetNameAria"),
      value: options.initialPresetName ?? "",
    },
    on: {
      input: () => {
        showPresetFeedback("");
      },
      keydown: (ev: KeyboardEvent) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          saveCustomPresetBtn.click();
        }
      },
    },
  });

  const customPresetChipsList = el("div", {
    id: "custom-preset-chips-list",
    className: "flex flex-wrap items-center gap-2",
  });

  const renderSavedPresetChips = (
    country: CountryCode,
    activePool: readonly ConstraintId[],
  ): void => {
    const presets: SavedRulePreset[] = loadRulePresets(country);
    customPresetCountLabel.hidden = presets.length === 0;
    customPresetCountLabel.textContent =
      presets.length > 0
        ? t("lobby.custom.presetsCount", {
            count: presets.length,
            max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
          })
        : "";
    if (presets.length === 0) {
      replaceChildrenPreservingFocus(
        customPresetChipsList,
        el("p", {
          id: "custom-presets-empty-hint",
          className: "text-xs text-slate-400",
          text: t("lobby.custom.emptyState"),
        }),
        {
          itemSelector: "button[data-preset-delete-id]",
          fallbacks: [customPresetNameInput, saveCustomPresetBtn, customPresetAllBtn],
        },
      );
      return;
    }

    const chips = presets.map((preset) => {
      const isActive = isSameRuleSet(preset.ruleIds, activePool);
      const applyBtn = el(
        "button",
        {
          className: isActive
            ? "min-h-[44px] ps-3.5 pe-2 text-xs font-bold text-amber-200 hover:text-white transition inline-flex items-center gap-1"
            : "min-h-[44px] ps-3.5 pe-2 text-xs font-bold text-slate-200 hover:text-white transition inline-flex items-center gap-1",
          attrs: { type: "button", "aria-pressed": String(isActive) },
          dataset: { presetApplyId: preset.id },
          on: {
            click: () => {
              customPresetNameInput.value = preset.name;
              showPresetFeedback("");
              applyPool(preset.ruleIds);
              const appliedRuleCount = preset.ruleIds.length;
              announcePolite(
                appliedRuleCount === 1
                  ? t("lobby.custom.srAppliedOne", { name: preset.name })
                  : t("lobby.custom.srApplied", {
                      name: preset.name,
                      count: appliedRuleCount,
                    }),
              );
            },
          },
        },
        el("bdi", { text: preset.name }),
        el("span", {
          className: isActive ? "text-amber-300/90 tabular-nums" : "text-slate-400 tabular-nums",
          text: `(${preset.ruleIds.length})`,
        }),
      );

      const shareBtn = el(
        "button",
        {
          className:
            "min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-slate-300 hover:text-white transition",
          attrs: {
            type: "button",
            "aria-label": t("lobby.custom.chipShareAria", { name: preset.name }),
          },
          dataset: { presetShareId: preset.id },
          on: {
            click: () => {
              void shareRulePreset(preset.ruleIds, preset.name);
            },
          },
        },
        icon(Share2, "w-3.5 h-3.5"),
      );

      const deleteBtn = el(
        "button",
        {
          className:
            "min-h-[44px] min-w-[44px] pe-1 inline-flex items-center justify-center text-slate-400 hover:text-rose-300 transition",
          attrs: {
            type: "button",
            "aria-label": t("lobby.custom.chipDeleteAria", { name: preset.name }),
          },
          dataset: { presetDeleteId: preset.id },
          on: {
            click: () => {
              const deleteResult = deleteRulePreset(preset.id, country);
              if (!deleteResult.ok || !deleteResult.deleted) {
                if (deleteResult.reason === "storage_failed") {
                  const errMsg = t("lobby.custom.storageError");
                  showPresetFeedback(errMsg, true);
                  onNotify(errMsg);
                }
                return;
              }
              const deletedPreset = deleteResult.deleted;
              showPresetFeedback("");
              const latestPool = normalizeCustomConstraintPool(
                currentRoom.settings.customConstraintPool,
                country,
              );
              renderSavedPresetChips(country, latestPool);
              announcePolite(t("lobby.custom.srDeleted", { name: deletedPreset.name }));
              onNotify(t("lobby.custom.deletedToast", { name: deletedPreset.name }), {
                durationMs: 6000,
                tag: `preset-undo:${deletedPreset.id}`,
                action: {
                  label: t("lobby.custom.undoDeleteBtn"),
                  ariaLabel: t("lobby.custom.undoDeleteAria", { name: deletedPreset.name }),
                  onClick: () => {
                    const restored = saveRulePreset({
                      id: deletedPreset.id,
                      name: deletedPreset.name,
                      country,
                      ruleIds: deletedPreset.ruleIds,
                      onCollision: "auto_suffix",
                    });
                    if (!restored.saved) {
                      const errMsg =
                        restored.reason === "limit_reached"
                          ? t("lobby.custom.limitReachedError", {
                              max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
                            })
                          : t("lobby.custom.storageError");
                      if (!disposed) {
                        showPresetFeedback(errMsg, true);
                      }
                      onNotify(errMsg);
                      return;
                    }
                    if (!disposed) {
                      const poolAfterUndo = normalizeCustomConstraintPool(
                        currentRoom.settings.customConstraintPool,
                        country,
                      );
                      renderSavedPresetChips(country, poolAfterUndo);
                    }
                    const restoredMsg = t("lobby.custom.restoredToast", {
                      name: restored.saved.name,
                    });
                    announcePolite(restoredMsg);
                    onNotify(restoredMsg);
                  },
                },
              });
            },
          },
        },
        icon(X, "w-3.5 h-3.5"),
      );

      return el(
        "div",
        {
          className: isActive
            ? "inline-flex items-center rounded-full bg-amber-500/20 border border-amber-400/50 transition"
            : "inline-flex items-center rounded-full bg-slate-800/85 border border-slate-700/80 hover:border-slate-500 transition",
          dataset: { presetChipId: preset.id, presetActive: String(isActive) },
        },
        applyBtn,
        shareBtn,
        deleteBtn,
      );
    });

    replaceChildrenPreservingFocus(customPresetChipsList, chips, {
      itemSelector: "button[data-preset-delete-id]",
      fallbacks: [customPresetNameInput, saveCustomPresetBtn, customPresetAllBtn],
    });
  };

  const commitSaveCustomPreset = (collisionPolicy: RulePresetCollisionPolicy): void => {
    const country = getRoomCountry();
    const currentPool = normalizeCustomConstraintPool(
      currentRoom.settings.customConstraintPool,
      country,
    );
    const rawName = customPresetNameInput.value;
    const result = saveRulePreset({
      name: rawName,
      country,
      ruleIds: currentPool,
      onCollision: collisionPolicy,
    });
    if (!result.saved) {
      if (result.reason === "name_collision" && result.conflictingPreset) {
        showPresetCollisionPrompt(
          result.conflictingPreset.name,
          () => commitSaveCustomPreset("overwrite"),
          () => commitSaveCustomPreset("auto_suffix"),
        );
        return;
      }
      const isInvalidName = result.reason === "invalid_name";
      const msg =
        result.reason === "limit_reached"
          ? t("lobby.custom.limitReachedError", { max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY })
          : result.reason === "storage_failed"
            ? t("lobby.custom.storageError")
            : result.reason === "empty_rules"
              ? t("lobby.custom.guardrail")
              : t("lobby.custom.invalidNameError");
      showPresetFeedback(msg, true, isInvalidName);
      if (isInvalidName) {
        customPresetNameInput.focus();
      }
      return;
    }
    customPresetNameInput.value = result.saved.name;
    showPresetFeedback("");
    renderSavedPresetChips(country, currentPool);
    const savedRuleCount = result.saved.ruleIds.length;
    const toastMsg =
      savedRuleCount === 1
        ? t("lobby.custom.savedToastOne", { name: result.saved.name })
        : t("lobby.custom.savedToast", {
            name: result.saved.name,
            count: savedRuleCount,
          });
    announcePolite(toastMsg);
    onNotify(toastMsg);
  };

  const saveCustomPresetBtn = el("button", {
    id: "btn-save-custom-preset",
    className:
      "min-h-[44px] px-3 py-2 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-extrabold transition active:scale-95 whitespace-nowrap shrink-0",
    text: t("lobby.custom.savePreset"),
    attrs: { type: "button" },
    on: {
      click: () => {
        commitSaveCustomPreset("error");
      },
    },
  });

  const copyPresetInitialLabel = t("lobby.custom.copyPresetLink");
  const copyPresetLinkLabelEl = el("span", { text: copyPresetInitialLabel });

  const flashCopyPresetCopied = (): void => {
    if (disposed) return;
    if (copyPresetResetTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(copyPresetResetTimer);
    }
    const copiedLabel = t("share.copied");
    copyPresetLinkLabelEl.textContent = copiedLabel;
    copyPresetLinkBtn.replaceChildren(
      icon(Check, "w-3.5 h-3.5 text-emerald-300 shrink-0"),
      copyPresetLinkLabelEl,
    );
    copyPresetLinkBtn.dataset.copied = "true";
    copyPresetLinkBtn.setAttribute("aria-label", copiedLabel);

    if (typeof window !== "undefined") {
      copyPresetResetTimer = window.setTimeout(() => {
        copyPresetResetTimer = null;
        if (disposed) return;
        copyPresetLinkLabelEl.textContent = copyPresetInitialLabel;
        copyPresetLinkBtn.replaceChildren(
          icon(Copy, "w-3.5 h-3.5 text-slate-400 shrink-0"),
          copyPresetLinkLabelEl,
        );
        delete copyPresetLinkBtn.dataset.copied;
        copyPresetLinkBtn.setAttribute("aria-label", copyPresetInitialLabel);
      }, COPY_PRESET_FEEDBACK_MS);
    }
  };

  const copyPresetLinkBtn = el(
    "button",
    {
      id: "btn-copy-custom-preset-link",
      className:
        "min-h-[44px] min-w-[44px] px-2.5 py-2 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-slate-200 hover:text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap transition active:scale-95 shrink-0",
      attrs: {
        type: "button",
        "aria-label": copyPresetInitialLabel,
      },
      dataset: { shareAction: "copy" },
      on: {
        click: async () => {
          const country = getRoomCountry();
          const currentPool = normalizeCustomConstraintPool(
            currentRoom.settings.customConstraintPool,
            country,
          );
          const payload = buildRulePresetSharePayload(currentPool, customPresetNameInput.value);
          if (!payload) {
            handlePresetShareError();
            return;
          }
          const shareData: ShareData = {
            ...(payload.title ? { title: payload.title } : {}),
            text: payload.text,
            ...(payload.url ? { url: payload.url } : {}),
          };
          const outcome = await shareOrCopy(shareData, payload.fallbackText ?? payload.text);
          if (disposed) return;
          if (outcome === "shared" || outcome === "aborted") {
            return;
          }
          if (outcome === "copied") {
            flashCopyPresetCopied();
            handlePresetCopiedFeedback({ skipToast: true });
          } else {
            handlePresetShareError();
          }
        },
      },
    },
    icon(Copy, "w-3.5 h-3.5 text-slate-400 shrink-0"),
    copyPresetLinkLabelEl,
  );

  let customPresetShareRow: ShareActionRowHandle | null = createShareActionRow({
    getPayload: () => {
      const country = getRoomCountry();
      const currentPool = normalizeCustomConstraintPool(
        currentRoom.settings.customConstraintPool,
        country,
      );
      return buildRulePresetSharePayload(currentPool, customPresetNameInput.value);
    },
    onCopied: () => handlePresetCopiedFeedback({ skipToast: true }),
    onPopupBlockedCopied: (message) => {
      if (disposed) return;
      showPresetFeedback("");
      announcePolite(message);
      onNotify(message);
    },
    onFailed: handlePresetShareError,
    onUnavailable: handlePresetShareError,
    compact: true,
    includePrimaryAction: false,
    variant: "subtle",
    ariaLabel: t("lobby.custom.shareRowAria"),
    ids: {
      container: "custom-preset-share-row",
      whatsapp: "btn-share-preset-whatsapp",
      telegram: "btn-share-preset-telegram",
      x: "btn-share-preset-x",
    },
  });

  const shareOverflowPanel = el(
    "div",
    {
      id: "custom-preset-share-overflow",
      className: "hidden rounded-xl bg-slate-950/90 border border-slate-700/75 p-2 shadow-lg",
      attrs: { hidden: true },
    },
    customPresetShareRow.element,
  );

  const shareMoreBtn = el(
    "button",
    {
      id: "btn-custom-preset-share-more",
      className:
        "min-h-[44px] min-w-[44px] px-2.5 py-2 rounded-xl bg-slate-900/80 hover:bg-slate-800 border border-slate-700/80 text-slate-300 hover:text-white inline-flex items-center justify-center transition active:scale-95 shrink-0",
      attrs: {
        type: "button",
        "aria-label": t("lobby.custom.shareMoreAria"),
        "aria-expanded": "false",
        "aria-controls": "custom-preset-share-overflow",
        "aria-haspopup": "true",
      },
      on: {
        click: () => {
          setShareOverflowOpen(!shareOverflowOpen);
        },
      },
    },
    icon(MoreHorizontal, "w-4 h-4 shrink-0"),
  );

  const setShareOverflowOpen = (nextOpen: boolean, opts?: { restoreFocus?: boolean }): void => {
    shareOverflowOpen = nextOpen;
    shareMoreBtn.setAttribute("aria-expanded", String(nextOpen));
    shareOverflowPanel.hidden = !nextOpen;
    shareOverflowPanel.classList.toggle("hidden", !nextOpen);
    if (!nextOpen) {
      if (opts?.restoreFocus) {
        shareMoreBtn.focus();
      } else {
        transferFocusIfContained(shareOverflowPanel, shareMoreBtn);
      }
    }
  };

  const handleDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (shareOverflowOpen && ev.key === "Escape") {
      ev.preventDefault();
      setShareOverflowOpen(false, { restoreFocus: true });
    }
  };

  const handleDocumentClick = (ev: MouseEvent): void => {
    if (!shareOverflowOpen) return;
    const target = ev.target;
    if (
      target instanceof Node &&
      !shareOverflowPanel.contains(target) &&
      !shareMoreBtn.contains(target)
    ) {
      setShareOverflowOpen(false);
    }
  };

  document.addEventListener("keydown", handleDocumentKeyDown);
  document.addEventListener("click", handleDocumentClick);

  const customPresetsPanel = el(
    "div",
    {
      id: "custom-presets-panel",
      className: "space-y-2.5",
    },
    el(
      "div",
      { className: "flex flex-wrap items-center gap-1.5" },
      el(
        "div",
        { className: "flex items-center gap-1.5 shrink-0" },
        el("span", {
          id: "custom-presets-heading",
          className: "text-xs font-bold text-slate-300",
          text: t("lobby.custom.presetsHeading"),
        }),
        customPresetCountLabel,
      ),
      customPresetNameInput,
      el(
        "div",
        { className: "flex flex-wrap items-center gap-1.5 min-w-0 max-w-full" },
        saveCustomPresetBtn,
        copyPresetLinkBtn,
        shareMoreBtn,
      ),
    ),
    shareOverflowPanel,
    customPresetFeedbackEl,
    customPresetChipsList,
  );

  const customRuleListContainer = el("div", {
    id: "custom-rule-list-container",
    className: "hidden space-y-4",
    attrs: { dir: getLocaleDir(uiLocale), hidden: true },
    dataset: { customRuleList: "true" },
  });

  const editRulesLabelEl = el("span", {
    id: "custom-rules-toggle-label",
    text: "",
  });
  const editRulesChevronEl = icon(
    ChevronDown,
    "w-4 h-4 text-slate-400 shrink-0 transition-transform",
  );

  const setRulesExpanded = (nextExpanded: boolean, opts?: { announce?: boolean }): void => {
    rulesExpanded = nextExpanded;
    toggleRulesBtn.setAttribute("aria-expanded", String(nextExpanded));
    customRuleListContainer.hidden = !nextExpanded;
    customRuleListContainer.classList.toggle("hidden", !nextExpanded);
    editRulesChevronEl.classList.toggle("rotate-180", nextExpanded);
    if (!nextExpanded) {
      transferFocusIfContained(customRuleListContainer, toggleRulesBtn);
    }
    if (opts?.announce) {
      announcePolite(
        nextExpanded
          ? t("lobby.custom.editRulesExpandedSr")
          : t("lobby.custom.editRulesCollapsedSr"),
      );
    }
  };

  const toggleRulesBtn = el(
    "button",
    {
      id: "btn-toggle-custom-rules",
      className:
        "min-h-[44px] w-full rounded-xl bg-slate-900/80 hover:bg-slate-800/90 border border-slate-700/70 px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-semibold text-slate-200 transition",
      attrs: {
        type: "button",
        "aria-expanded": "false",
        "aria-controls": "custom-rule-list-container",
      },
      on: {
        click: () => {
          setRulesExpanded(!rulesExpanded, { announce: true });
        },
      },
    },
    editRulesLabelEl,
    editRulesChevronEl,
  );

  const rebuildCustomRuleDrawer = (country: CountryCode): void => {
    customRuleItems.clear();
    const countryConstraints = getConstraintsForCountry(country, uiLocale);
    const countryAllActiveIds = getAllActiveConstraintIds(country);
    const countryClassicActiveIds = getClassicActiveConstraintIds(country);
    const countrySpicyActiveIds = getSpicyActiveConstraintIds(country);
    const countryClassicConstraints = countryConstraints.filter(
      (c) => c.tier === "classic" && c.id !== "none",
    );
    const countrySpicyConstraints = countryConstraints.filter((c) => c.tier === "spicy");

    customPresetAllBtn.textContent = t("lobby.custom.presetAll", {
      count: countryAllActiveIds.length,
    });
    customPresetClassicBtn.textContent = t("lobby.custom.presetClassic", {
      count: countryClassicActiveIds.length,
    });
    customPresetSpicyBtn.replaceChildren(
      t("lobby.custom.presetSpicy", {
        count: countrySpicyActiveIds.length,
      }),
      " ",
      decorativeIcon("🌶️"),
    );

    customRuleListContainer.setAttribute("dir", getLocaleDir(uiLocale));
    customRuleListContainer.replaceChildren(
      buildRuleSection(t("lobby.mode.classic.label"), "classic", countryClassicConstraints),
      buildRuleSection(t("lobby.mode.spicy.label"), "spicy", countrySpicyConstraints),
    );

    renderedCustomDrawerCountry = country;
  };

  const initialMode = resolveLobbyMode(initialRoom.settings.constraintMode);
  const customRuleDrawer = el(
    "div",
    {
      id: "custom-rule-pool-drawer",
      className:
        "rounded-2xl bg-slate-950/75 border border-amber-400/25 p-3.5 sm:p-4 space-y-3.5 text-start",
      attrs: {
        dir: getLocaleDir(),
        role: "group",
        "aria-labelledby": "custom-rule-pool-title",
        hidden: initialMode !== "custom",
      },
    },
    el(
      "div",
      {
        className:
          "flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-700/60",
      },
      el(
        "div",
        { className: "flex items-center gap-2 flex-wrap" },
        el("span", {
          id: "custom-rule-pool-title",
          className: "text-sm font-bold text-white",
          text: t("lobby.custom.drawerTitle"),
        }),
        customPoolCountBadge,
      ),
      el(
        "div",
        { className: "flex flex-wrap items-center gap-1.5" },
        customPresetAllBtn,
        customPresetClassicBtn,
        customPresetSpicyBtn,
      ),
    ),
    customPresetsPanel,
    customPoolGuardrail,
    customPoolCountryNotice,
    toggleRulesBtn,
    customRuleListContainer,
    customPoolGuestPreview ??
      el(
        "div",
        {
          className: "pt-2.5 border-t border-slate-700/60 text-xs text-slate-400",
        },
        el("span", {
          className: "text-slate-400",
          text: t("lobby.custom.shareFooterHint"),
        }),
      ),
  );

  const sync = (room: RoomState, mode: LobbyConstraintMode): void => {
    currentRoom = room;
    const country = getRoomCountry(room);
    const totalActiveConstraints = getAllActiveConstraintIds(country).length;
    const normalized = normalizeCustomConstraintPool(room.settings.customConstraintPool, country);

    if (country !== lastCustomDrawerCountry) {
      if (mode === "custom") {
        const prevTotal = getAllActiveConstraintIds(lastCustomDrawerCountry).length;
        const hadPartialSubset =
          lastCustomDrawerPool.length > 0 && lastCustomDrawerPool.length < prevTotal;
        const lostCountryRules =
          hadPartialSubset &&
          normalized.length > 0 &&
          normalized.length < lastCustomDrawerPool.length;
        if (lostCountryRules) {
          customCountrySwitchNotice = {
            country,
            selected: normalized.length,
            total: totalActiveConstraints,
          };
          const countryShort = getCountryDescriptor(country).ui.copy[getLocale()].short;
          announcePolite(
            t("lobby.custom.countrySwitchNotice", {
              country: countryShort,
              selected: normalized.length,
              total: totalActiveConstraints,
            }),
          );
        } else {
          customCountrySwitchNotice = null;
        }
      } else {
        customCountrySwitchNotice = null;
      }
      lastCustomDrawerCountry = country;
    }
    lastCustomDrawerPool = normalized;

    if (renderedCustomDrawerCountry !== country) {
      rebuildCustomRuleDrawer(country);
    }

    const isCustom = mode === "custom";
    customRuleDrawer.hidden = !isCustom;
    if (!isCustom) {
      customGuardrailTriggered = false;
      customCountrySwitchNotice = null;
      customPoolCountryNotice.hidden = true;
      customPoolCountryNotice.classList.add("hidden");
      setRulesExpanded(false);
      setShareOverflowOpen(false);
      return;
    }

    const selectedSet = new Set<ConstraintId>(normalized);

    customPoolCountBadge.textContent = t("lobby.custom.selectedCount", {
      selected: normalized.length,
      total: totalActiveConstraints,
    });
    editRulesLabelEl.textContent = t("lobby.custom.editRulesToggle", {
      count: normalized.length,
    });
    if (customPoolGuestPreviewBadge) {
      customPoolGuestPreviewBadge.textContent = `"${formatCustomModeBadgeText(normalized.length)}"`;
    }
    const showGuardrail = customGuardrailTriggered || normalized.length === 0;
    customPoolGuardrail.hidden = !showGuardrail;

    if (customCountrySwitchNotice) {
      const countryShort = getCountryDescriptor(customCountrySwitchNotice.country).ui.copy[
        getLocale()
      ].short;
      customPoolCountryNoticeText.textContent = t("lobby.custom.countrySwitchNotice", {
        country: countryShort,
        selected: customCountrySwitchNotice.selected,
        total: customCountrySwitchNotice.total,
      });
      customPoolCountryNotice.hidden = false;
      customPoolCountryNotice.classList.remove("hidden");
    } else {
      transferFocusIfContained(customPoolCountryNotice, customPresetAllBtn, customPresetNameInput);
      customPoolCountryNotice.hidden = true;
      customPoolCountryNotice.classList.add("hidden");
    }

    renderSavedPresetChips(country, normalized);

    for (const [id, item] of customRuleItems) {
      const checked = selectedSet.has(id);
      item.checkbox.checked = checked;
      item.labelEl.className = customRuleItemClass(item.tier, checked);
      item.titleEl.className = checked
        ? item.tier === "classic"
          ? "block text-xs font-bold text-indigo-100 leading-snug"
          : "block text-xs font-bold text-rose-100 leading-snug"
        : "block text-xs font-bold text-slate-300 leading-snug";
      item.descEl.className = checked
        ? item.tier === "classic"
          ? "block text-[11px] text-indigo-200/75 leading-snug mt-0.5"
          : "block text-[11px] text-rose-200/75 leading-snug mt-0.5"
        : "block text-[11px] text-slate-400 leading-snug mt-0.5";
    }
  };

  sync(initialRoom, initialMode);

  return {
    element: customRuleDrawer,
    applyPool,
    clearGuardrail,
    sync,
    dispose: () => {
      disposed = true;
      document.removeEventListener("keydown", handleDocumentKeyDown);
      document.removeEventListener("click", handleDocumentClick);
      if (copyPresetResetTimer !== null && typeof window !== "undefined") {
        window.clearTimeout(copyPresetResetTimer);
        copyPresetResetTimer = null;
      }
      customPresetShareRow?.dispose();
      customPresetShareRow = null;
    },
  };
}
