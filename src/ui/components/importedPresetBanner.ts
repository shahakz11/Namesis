/**
 * Imported Custom Rule Preset Banner component for the Home screen.
 *
 * Lazily loaded only when the user arrives via a validated `?preset=...` deep link,
 * keeping the standard Home landing bundle lean and using the deferred i18n catalog.
 */

import { Bookmark, Check, Crown, SlidersHorizontal, X } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById } from "@/engine/constraints";
import { getLocale, getLocaleDir, t } from "@/i18n";
import {
  MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
  type RulePresetDeepLink,
  saveRulePreset,
} from "@/network/rulePresets";
import { el, icon, renderCountryLabel, setDisabledPreservingFocus } from "../dom";

export { extractRulePresetFromUrl } from "@/network/rulePresets";

const PREVIEW_RULES_COLLAPSED_LIMIT = 4;

export interface ImportedPresetBannerOptions {
  preset: RulePresetDeepLink;
  alreadySaved?: boolean;
  onHost: (preset: RulePresetDeepLink) => void;
  onSaveResult?: (saved: boolean, toastMessage: string | null) => void;
  onDismiss: (bannerEl: HTMLElement) => void;
}

export function createImportedPresetBanner(options: ImportedPresetBannerOptions): HTMLElement {
  const { preset, onHost, onSaveResult, onDismiss } = options;
  let isSaved = Boolean(options.alreadySaved);

  const presetTitle = preset.name?.trim() || t("home.importedPreset.defaultName");
  const countryMeta = getCountryMeta(preset.country);
  const countryShort = preset.country === "US" ? t("country.us.short") : t("country.il.short");
  const ruleCountText =
    preset.ruleIds.length === 1
      ? t("home.importedPreset.ruleCountOne")
      : t("home.importedPreset.ruleCountOther", { count: preset.ruleIds.length });

  const hostBtn = el(
    "button",
    {
      id: "btn-host-imported-preset",
      className:
        "flex-1 min-h-[44px] rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-extrabold text-sm px-4 py-2.5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]",
      attrs: { type: "button" },
      on: {
        click: () => {
          onHost(preset);
        },
      },
    },
    icon(Crown, "w-4 h-4 shrink-0"),
    el("span", { text: t("home.importedPreset.hostBtn") }),
  );

  const saveBtnIconWrap = el("span", { className: "inline-flex shrink-0" });
  const saveBtnLabel = el("span", {});

  const syncSaveButton = (): void => {
    saveBtnIconWrap.replaceChildren(icon(isSaved ? Check : Bookmark, "w-4 h-4 shrink-0"));
    saveBtnLabel.textContent = isSaved
      ? t("home.importedPreset.savedBtn")
      : t("home.importedPreset.saveBtn");
    setDisabledPreservingFocus(saveBtn, isSaved, hostBtn, dismissBtn);
    saveBtn.dataset.presetSaved = String(isSaved);
    saveBtn.className = isSaved
      ? "min-h-[44px] rounded-2xl bg-emerald-500/15 border border-emerald-400/45 text-emerald-200 font-bold text-sm px-4 py-2.5 inline-flex items-center justify-center gap-2 transition"
      : "min-h-[44px] rounded-2xl bg-indigo-950/75 hover:bg-indigo-900/75 border border-indigo-400/40 text-indigo-100 font-bold text-sm px-4 py-2.5 inline-flex items-center justify-center gap-2 transition active:scale-[0.99]";
  };

  const saveBtn = el(
    "button",
    {
      id: "btn-save-imported-preset",
      attrs: { type: "button" },
      on: {
        click: () => {
          if (isSaved) return;
          const result = saveRulePreset({
            name: presetTitle,
            country: preset.country,
            ruleIds: preset.ruleIds,
            onCollision: "auto_suffix",
          });
          if (!result.saved) {
            const errorToast =
              result.reason === "limit_reached"
                ? t("home.importedPreset.limitToast", {
                    max: MAX_SAVED_RULE_PRESETS_PER_COUNTRY,
                  })
                : result.reason === "storage_failed"
                  ? t("home.importedPreset.storageErrorToast")
                  : null;
            onSaveResult?.(false, errorToast);
            return;
          }
          isSaved = true;
          syncSaveButton();
          onSaveResult?.(true, t("home.importedPreset.savedToast", { name: result.saved.name }));
        },
      },
    },
    saveBtnIconWrap,
    saveBtnLabel,
  );

  let bannerEl!: HTMLElement;
  const dismissBtn = el(
    "button",
    {
      id: "btn-dismiss-imported-preset",
      className:
        "min-w-[44px] min-h-[44px] rounded-full bg-white/10 hover:bg-white/20 text-slate-300 hover:text-white flex items-center justify-center transition-colors shrink-0",
      attrs: { type: "button", "aria-label": t("home.importedPreset.dismissAria") },
      on: {
        click: () => {
          onDismiss(bannerEl);
        },
      },
    },
    icon(X, "w-4 h-4"),
  );
  syncSaveButton();

  const activeLocale = getLocale();
  const resolvedRuleLabels = preset.ruleIds.map(
    (ruleId) => getConstraintById(ruleId, preset.country, activeLocale).label,
  );
  const overflowCount = Math.max(0, resolvedRuleLabels.length - PREVIEW_RULES_COLLAPSED_LIMIT);
  let rulesExpanded = false;

  const rulesListEl = el("ul", {
    id: "home-imported-preset-rules",
    className: "flex flex-wrap items-center gap-1.5 min-w-0",
    attrs: {
      "aria-label": t("home.importedPreset.rulesListAria"),
    },
  });

  const renderRulePreviewItems = (): void => {
    const visibleLabels = rulesExpanded
      ? resolvedRuleLabels
      : resolvedRuleLabels.slice(0, PREVIEW_RULES_COLLAPSED_LIMIT);
    const items = visibleLabels.map((label, idx) =>
      el(
        "li",
        {
          className:
            "px-2.5 py-1 rounded-full bg-slate-900/75 border border-slate-700/80 text-slate-200 text-xs font-medium leading-snug max-w-full break-words",
          dataset: { importedPresetRuleId: preset.ruleIds[idx] ?? "" },
        },
        el("bdi", { text: label }),
      ),
    );
    rulesListEl.replaceChildren(...items);
  };

  let rulesToggleBtn: HTMLButtonElement | null = null;
  if (overflowCount > 0) {
    rulesToggleBtn = el("button", {
      id: "btn-toggle-imported-preset-rules",
      className:
        "self-start min-h-[36px] px-3 py-1 rounded-full bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 text-xs font-bold transition",
      text: t("home.importedPreset.showMoreRules", { count: overflowCount }),
      attrs: {
        type: "button",
        "aria-expanded": "false",
        "aria-controls": "home-imported-preset-rules",
      },
      on: {
        click: () => {
          rulesExpanded = !rulesExpanded;
          renderRulePreviewItems();
          if (rulesToggleBtn) {
            rulesToggleBtn.setAttribute("aria-expanded", String(rulesExpanded));
            rulesToggleBtn.textContent = rulesExpanded
              ? t("home.importedPreset.showFewerRules")
              : t("home.importedPreset.showMoreRules", { count: overflowCount });
          }
        },
      },
    });
  }
  renderRulePreviewItems();

  const rulesPreviewWrap = el(
    "div",
    {
      id: "home-imported-preset-rules-wrap",
      className: "flex flex-col gap-2 min-w-0",
    },
    rulesListEl,
    rulesToggleBtn,
  );

  bannerEl = el(
    "section",
    {
      id: "home-imported-preset-banner",
      className:
        "glass-card-highlight rounded-3xl p-4 sm:p-5 flex flex-col gap-3.5 border-amber-400/55 shadow-[0_0_25px_rgba(245,158,11,0.14)] text-start",
      attrs: {
        dir: getLocaleDir(),
        "aria-labelledby": "home-imported-preset-heading",
      },
      dataset: {
        importedPresetCountry: preset.country,
        importedPresetRuleCount: String(preset.ruleIds.length),
      },
    },
    el(
      "div",
      { className: "flex items-start justify-between gap-3" },
      el(
        "div",
        { className: "flex items-start gap-3 min-w-0" },
        el(
          "span",
          {
            className:
              "w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0 mt-0.5",
            attrs: { "aria-hidden": "true" },
          },
          icon(SlidersHorizontal, "w-5 h-5"),
        ),
        el(
          "div",
          { className: "min-w-0 space-y-1" },
          el(
            "div",
            { className: "flex flex-wrap items-center gap-2" },
            el("span", {
              className:
                "px-2.5 py-0.5 rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-200 text-[11px] font-bold",
              text: t("home.importedPreset.heading"),
            }),
            el(
              "span",
              {
                className:
                  "px-2.5 py-0.5 rounded-full bg-slate-800/90 border border-slate-600/80 text-slate-200 text-[11px] font-bold inline-flex items-center gap-1",
              },
              renderCountryLabel({ flag: countryMeta.flag, shortLabel: countryShort }),
            ),
            el("span", {
              id: "home-imported-preset-rule-count",
              className:
                "px-2.5 py-0.5 rounded-full bg-indigo-950/75 border border-indigo-400/40 text-indigo-200 text-[11px] font-bold tabular-nums",
              text: ruleCountText,
            }),
          ),
          el(
            "h2",
            {
              id: "home-imported-preset-heading",
              className: "text-base sm:text-lg font-extrabold text-white leading-snug break-words",
            },
            el("bdi", { text: presetTitle }),
          ),
          el("p", {
            className: "text-xs text-slate-300 leading-relaxed",
            text: t("home.importedPreset.subtitle", {
              country: countryShort,
              ruleCount: ruleCountText,
            }),
          }),
        ),
      ),
      dismissBtn,
    ),
    rulesPreviewWrap,
    el(
      "div",
      { className: "flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5" },
      hostBtn,
      saveBtn,
    ),
  );

  return bannerEl;
}
