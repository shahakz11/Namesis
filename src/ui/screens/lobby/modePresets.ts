import { getLocale, t, tLocale, type UiLocale } from "@/i18n";
import {
  type BotDifficulty,
  type ConstraintMode,
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
} from "@/types";
import { formatCount } from "../../dom";

export type LobbyConstraintMode = "classic" | "spicy" | "none" | "custom";

interface LobbyModePreset {
  label: string;
  guestBadge: string;
  tierLabel: string;
  glyph?: string;
  tierClass: string;
  guestBadgeClass: string;
  preview: string;
}

export const LOBBY_MODE_ORDER: readonly LobbyConstraintMode[] = [
  "classic",
  "spicy",
  "none",
  "custom",
];

export function getDifficultyLabel(difficulty: BotDifficulty): string {
  if (difficulty === "easy") return t("lobby.diffEasy");
  if (difficulty === "hard") return t("lobby.diffHard");
  return t("lobby.diffMedium");
}

export function getLobbyModePresets(
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  lang: UiLocale = getLocale(),
): Readonly<Record<LobbyConstraintMode, LobbyModePreset>> {
  const isUS = country === "US";
  const tr = (key: Parameters<typeof tLocale>[1]) => tLocale(lang, key);
  return {
    classic: {
      label: tr("lobby.mode.classic.label"),
      guestBadge: tr("lobby.mode.classic.guestBadge"),
      tierLabel: tr(isUS ? "lobby.mode.classic.usTier" : "lobby.mode.classic.ilTier"),
      tierClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
      guestBadgeClass: "bg-indigo-500/20 border-indigo-400/40 text-indigo-200",
      preview: tr(isUS ? "lobby.mode.classic.usPreview" : "lobby.mode.classic.ilPreview"),
    },
    spicy: {
      label: tr("lobby.mode.spicy.label"),
      guestBadge: tr("lobby.mode.spicy.guestBadge"),
      tierLabel: tr(isUS ? "lobby.mode.spicy.usTier" : "lobby.mode.spicy.ilTier"),
      glyph: "🌶️",
      tierClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
      guestBadgeClass: "bg-rose-500/20 border-rose-400/45 text-rose-200",
      preview: tr(isUS ? "lobby.mode.spicy.usPreview" : "lobby.mode.spicy.ilPreview"),
    },
    none: {
      label: tr("lobby.mode.none.label"),
      guestBadge: tr("lobby.mode.none.guestBadge"),
      tierLabel: tr("lobby.mode.none.tier"),
      tierClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
      guestBadgeClass: "bg-emerald-500/20 border-emerald-400/40 text-emerald-200",
      preview: tr(isUS ? "lobby.mode.none.usPreview" : "lobby.mode.none.ilPreview"),
    },
    custom: {
      label: tr("lobby.mode.custom.label"),
      guestBadge: tr("lobby.mode.custom.guestBadge"),
      tierLabel: tr(isUS ? "lobby.mode.custom.usTier" : "lobby.mode.custom.ilTier"),
      tierClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
      guestBadgeClass: "bg-amber-400/15 border-amber-400/35 text-amber-300",
      preview: tr(isUS ? "lobby.mode.custom.usPreview" : "lobby.mode.custom.ilPreview"),
    },
  };
}

export function resolveLobbyMode(mode: ConstraintMode): LobbyConstraintMode {
  if (mode === "spicy" || mode === "none" || mode === "custom") return mode;
  return "classic";
}

export function formatCustomModeBadgeText(count: number): string {
  if (count <= 0) return t("lobby.mode.custom.label");
  const countLabel = formatCount(count, t("lobby.customRuleOne"), t("lobby.customRuleOther"));
  return t("lobby.customBadgeWithCount", { countLabel });
}
