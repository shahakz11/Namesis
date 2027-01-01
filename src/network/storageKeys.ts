/**
 * Constants-only leaf module for browser storage keys, session TTL, and
 * rejoin rejection copy so Home/i18n/storage imports never pull relay fetch,
 * STUN config, PeerJS loading, or BroadcastChannel validators into the entry bundle.
 */

import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";

export const PLAYER_SESSION_STORAGE_KEY = "namesis_player_session_v1";
export const HOST_SESSION_STORAGE_KEY = "namesis_host_session_v1";
export const HOST_SETTINGS_STORAGE_KEY = "namesis_host_settings_v1";
export const SOLO_NICKNAME_STORAGE_KEY = "namesis_solo_nickname_v1";
export const PLAYER_AVATAR_STORAGE_KEY = "namesis_player_avatar_v1";
export const PLAYER_PROFILE_STORAGE_KEY = "namesis_player_profile_v1";
export const SOLO_CAREER_STATS_STORAGE_KEY = "namesis_solo_career_stats_v1";
export const DAILY_CHALLENGE_STORAGE_KEY = "namesis_daily_challenge_v1";
export const SOLO_CHECKPOINT_STORAGE_KEY = "namesis_solo_checkpoint_v1";
const DAILY_CHECKPOINT_STORAGE_KEY = "namesis_daily_checkpoint_v1";
export const CUSTOM_RULE_PRESETS_STORAGE_KEY = "namesis_custom_rule_presets_v1";
export const UI_LANG_STORAGE_KEY = "namesis_ui_lang_v1";
export const HOME_COUNTRY_STORAGE_KEY = "namesis_home_country_v1";
export const SINGLE_KEY_SHORTCUTS_STORAGE_KEY = "namesis_single_key_shortcuts_v1";
export const STREAMER_MODE_STORAGE_KEY = "namesis_streamer_mode_v1";
export const TELEMETRY_OPT_OUT_STORAGE_KEY = "namesis_telemetry_opt_out_v1";
export const PWA_INSTALL_DISMISSED_AT_STORAGE_KEY = "namesis_pwa_install_dismissed_at_v1";
export const PWA_INSTALL_DISMISS_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
export const HOW_TO_PLAY_SEEN_STORAGE_KEY = "namesis_how_to_play_seen_v1";

const countryKey = (base: string, country: CountryCode = DEFAULT_COUNTRY_CODE): string =>
  `${base}:${country}`;

export const getSoloCareerStatsStorageKey = (country?: CountryCode): string =>
  countryKey(SOLO_CAREER_STATS_STORAGE_KEY, country);

export const getDailyChallengeStorageKey = (country?: CountryCode): string =>
  countryKey(DAILY_CHALLENGE_STORAGE_KEY, country);

export const getSoloCheckpointStorageKey = (country?: CountryCode): string =>
  countryKey(SOLO_CHECKPOINT_STORAGE_KEY, country);

export const getDailyCheckpointStorageKey = (country?: CountryCode): string =>
  countryKey(DAILY_CHECKPOINT_STORAGE_KEY, country);

export const getCustomRulePresetsStorageKey = (country?: CountryCode): string =>
  countryKey(CUSTOM_RULE_PRESETS_STORAGE_KEY, country);

/** Default TTL for localStorage player session recovery records (2 hours). */
export const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

/** Default TTL for in-progress Solo and archive Daily Challenge checkpoints (24 hours). */
export const SOLO_DAILY_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;

export const INVALID_REJOIN_REASON =
  "Could not restore your previous room session. Please join again.";
