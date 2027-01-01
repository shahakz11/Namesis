import type { TeamColor, UiLocale } from "@/types";

export const DEFAULT_TEAM_NAMES: Readonly<Record<UiLocale, Readonly<Record<TeamColor, string>>>> =
  Object.freeze({
    en: Object.freeze({
      crimson: "Team Crimson",
      cobalt: "Team Cobalt",
      emerald: "Team Emerald",
      amber: "Team Amber",
    }),
    he: Object.freeze({
      crimson: "קבוצת ארגמן",
      cobalt: "קבוצת כחול",
      emerald: "קבוצת אזמרגד",
      amber: "קבוצת ענבר",
    }),
  });
