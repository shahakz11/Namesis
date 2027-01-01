/**
 * Unified player profile (preferred nickname + curated avatar) persistence with
 * backward-compatible synchronization to legacy keys.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import { isValidAvatarColor, isValidAvatarEmoji, type PlayerAvatar } from "@/types";
import {
  PLAYER_AVATAR_STORAGE_KEY,
  PLAYER_PROFILE_STORAGE_KEY,
  SOLO_NICKNAME_STORAGE_KEY,
} from "../storageKeys";
import { getBrowserStorage, readStorageItem, removeStorageItem, writeStorageItem } from "./core";

export interface PlayerProfile {
  nickname: string | null;
  avatar: PlayerAvatar | null;
}

interface PlayerProfilePatch {
  nickname?: string | null;
  avatar?: PlayerAvatar | null;
}

export function sanitizeProfileNickname(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 18);
  return trimmed.length > 0 ? trimmed : null;
}

export function parseAvatarObject(raw: unknown): PlayerAvatar | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (!isValidAvatarEmoji(obj["emoji"]) || !isValidAvatarColor(obj["color"])) {
    return null;
  }
  return { emoji: obj["emoji"], color: obj["color"] };
}

function parseRawAvatarJson(raw: string): PlayerAvatar | null {
  try {
    return parseAvatarObject(JSON.parse(raw));
  } catch (err) {
    reportDiagnostic("network.storage", err, {
      level: "debug",
      failureStage: "parse_avatar",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }
}

function readLegacySoloNickname(storage: Storage | null): string | null {
  const raw = readStorageItem(storage, SOLO_NICKNAME_STORAGE_KEY);
  return sanitizeProfileNickname(raw);
}

function readLegacyPlayerAvatar(storage: Storage | null): PlayerAvatar | null {
  const raw = readStorageItem(storage, PLAYER_AVATAR_STORAGE_KEY);
  if (!raw) return null;
  return parseRawAvatarJson(raw);
}

/**
 * Loads the unified player profile (nickname + curated avatar) from `localStorage`,
 * falling back to legacy `SOLO_NICKNAME_STORAGE_KEY` and `PLAYER_AVATAR_STORAGE_KEY`
 * when the unified record (or an individual field) is absent.
 */
export function loadPlayerProfile(): PlayerProfile {
  const local = getBrowserStorage("localStorage");
  const raw = readStorageItem(local, PLAYER_PROFILE_STORAGE_KEY);
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (obj["version"] === 1) {
          const hasNickname = "nickname" in obj;
          const hasAvatar = "avatar" in obj;
          const nickname = hasNickname
            ? sanitizeProfileNickname(obj["nickname"])
            : readLegacySoloNickname(local);
          const avatar = hasAvatar
            ? obj["avatar"] === null
              ? null
              : parseAvatarObject(obj["avatar"])
            : readLegacyPlayerAvatar(local);
          return { nickname, avatar };
        }
      }
    } catch (err) {
      reportDiagnostic("network.storage", err, {
        level: "debug",
        failureStage: "parse_player_profile",
        errorKind: classifyErrorKind(err),
      });
    }
  }
  return {
    nickname: readLegacySoloNickname(local),
    avatar: readLegacyPlayerAvatar(local),
  };
}

/**
 * Merges and persists the player's unified profile (preferred nickname and/or avatar)
 * in `localStorage`, keeping legacy `SOLO_NICKNAME_STORAGE_KEY` and
 * `PLAYER_AVATAR_STORAGE_KEY` synchronized for backward compatibility, and reports
 * whether all storage writes succeeded.
 */
export function savePlayerProfileWithStatus(patch: PlayerProfilePatch): {
  profile: PlayerProfile;
  persisted: boolean;
} {
  const local = getBrowserStorage("localStorage");
  const current = loadPlayerProfile();

  let nextNickname = current.nickname;
  if (patch.nickname !== undefined) {
    nextNickname = sanitizeProfileNickname(patch.nickname);
  }

  let nextAvatar = current.avatar;
  if (patch.avatar !== undefined) {
    if (patch.avatar === null) {
      nextAvatar = null;
    } else if (isValidAvatarEmoji(patch.avatar.emoji) && isValidAvatarColor(patch.avatar.color)) {
      nextAvatar = { emoji: patch.avatar.emoji, color: patch.avatar.color };
    }
  }

  const nextProfile: PlayerProfile = {
    nickname: nextNickname,
    avatar: nextAvatar,
  };

  let persisted = Boolean(local);

  if (nextNickname === null && nextAvatar === null) {
    persisted = removeStorageItem(local, PLAYER_PROFILE_STORAGE_KEY) && persisted;
  } else {
    persisted =
      writeStorageItem(
        local,
        PLAYER_PROFILE_STORAGE_KEY,
        JSON.stringify({
          version: 1,
          nickname: nextNickname,
          avatar: nextAvatar,
        }),
      ) && persisted;
  }

  if (patch.nickname !== undefined) {
    if (nextNickname) {
      persisted = writeStorageItem(local, SOLO_NICKNAME_STORAGE_KEY, nextNickname) && persisted;
    } else {
      persisted = removeStorageItem(local, SOLO_NICKNAME_STORAGE_KEY) && persisted;
    }
  }

  if (patch.avatar !== undefined) {
    if (nextAvatar) {
      persisted =
        writeStorageItem(
          local,
          PLAYER_AVATAR_STORAGE_KEY,
          JSON.stringify({ emoji: nextAvatar.emoji, color: nextAvatar.color }),
        ) && persisted;
    } else {
      persisted = removeStorageItem(local, PLAYER_AVATAR_STORAGE_KEY) && persisted;
    }
  }

  return { profile: nextProfile, persisted };
}

/**
 * Merges and persists the player's unified profile (preferred nickname and/or avatar)
 * in `localStorage`, keeping legacy `SOLO_NICKNAME_STORAGE_KEY` and
 * `PLAYER_AVATAR_STORAGE_KEY` synchronized for backward compatibility.
 */
export function savePlayerProfile(patch: PlayerProfilePatch): PlayerProfile {
  return savePlayerProfileWithStatus(patch).profile;
}

/**
 * Persists the player's last chosen curated avatar emoji and ring color in the
 * unified player profile store and `PLAYER_AVATAR_STORAGE_KEY`.
 * Rejects values outside the curated allowlists.
 */
export function savePlayerAvatar(avatar: PlayerAvatar): void {
  if (!isValidAvatarEmoji(avatar.emoji) || !isValidAvatarColor(avatar.color)) {
    return;
  }
  savePlayerProfile({ avatar: { emoji: avatar.emoji, color: avatar.color } });
}

/**
 * Loads the persisted player avatar preference from `localStorage`, or `null` if absent/invalid.
 */
export function loadPlayerAvatar(): PlayerAvatar | null {
  const local = getBrowserStorage("localStorage");
  const rawLegacy = readStorageItem(local, PLAYER_AVATAR_STORAGE_KEY);
  if (rawLegacy !== null) {
    return parseRawAvatarJson(rawLegacy);
  }
  return loadPlayerProfile().avatar;
}
