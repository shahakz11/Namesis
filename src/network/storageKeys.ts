/**
 * Constants-only leaf module for browser storage keys, session TTL, and
 * rejoin rejection copy so Home/i18n/storage imports never pull relay fetch,
 * STUN config, PeerJS loading, or BroadcastChannel validators into the entry bundle.
 */

import { type CountryCode, DEFAULT_COUNTRY_CODE } from "@/types";

const P = "namesis_";
const v1 = (name: string): string => `${P}${name}_v1`;

export const STORAGE_KEY_PREFIX = P;
export const PLAYER_SESSION_STORAGE_KEY = v1("player_session");
export const HOST_SESSION_STORAGE_KEY = v1("host_session");
export const HOST_SETTINGS_STORAGE_KEY = v1("host_settings");
export const SOLO_NICKNAME_STORAGE_KEY = v1("solo_nickname");
export const PLAYER_AVATAR_STORAGE_KEY = v1("player_avatar");
export const PLAYER_PROFILE_STORAGE_KEY = v1("player_profile");
export const SOLO_CAREER_STATS_STORAGE_KEY = v1("solo_career_stats");
export const DAILY_CHALLENGE_STORAGE_KEY = v1("daily_challenge");
export const SOLO_CHECKPOINT_STORAGE_KEY = v1("solo_checkpoint");
export const DAILY_CHECKPOINT_STORAGE_KEY = v1("daily_checkpoint");
export const CUSTOM_RULE_PRESETS_STORAGE_KEY = v1("custom_rule_presets");
export const UI_LANG_STORAGE_KEY = v1("ui_lang");
export const HOME_COUNTRY_STORAGE_KEY = v1("home_country");
export const SINGLE_KEY_SHORTCUTS_STORAGE_KEY = v1("single_key_shortcuts");
export const STREAMER_MODE_STORAGE_KEY = v1("streamer_mode");
export const TELEMETRY_OPT_OUT_STORAGE_KEY = v1("telemetry_opt_out");
export const PWA_INSTALL_DISMISSED_AT_STORAGE_KEY = v1("pwa_install_dismissed_at");
export const PWA_INSTALL_DISMISS_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
export const HOW_TO_PLAY_SEEN_STORAGE_KEY = v1("how_to_play_seen");
export const AUDIO_MUTE_STORAGE_KEY = `${P}muted`;
export const AUDIO_SFX_VOLUME_STORAGE_KEY = `${P}sfx_volume`;
export const AUDIO_MUSIC_VOLUME_STORAGE_KEY = `${P}music_volume`;
export const SHADOW_GUESS_STORAGE_KEY = v1("shadow_guess");
export const PRELOAD_RELOAD_STORAGE_KEY = `${P}vite_preload_reload_at`;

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
