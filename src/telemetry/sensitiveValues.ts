/**
 * Zero-dependency leaf helper for collecting known client-stored secrets
 * (nicknames, room codes, reconnect/host tokens) so both the lightweight
 * boot telemetry bridge and the full error/diagnostic reporters scrub
 * identical sensitive values before transmission.
 */

const STORAGE_KEYS_TO_SCRUB = {
  playerProfile: "namesis_player_profile_v1",
  soloNickname: "namesis_solo_nickname_v1",
  playerSession: "namesis_player_session_v1",
  hostSession: "namesis_host_session_v1",
} as const;

const MIN_SENSITIVE_VALUE_LENGTH = 2;
const MIN_SENSITIVE_NICKNAME_LENGTH = 3;

function addSensitiveValue(
  target: Set<string>,
  raw: unknown,
  minLength: number = MIN_SENSITIVE_VALUE_LENGTH,
): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (trimmed.length >= minLength) {
    target.add(trimmed);
  }
}

function readStorageSafely(
  storageKind: "localStorage" | "sessionStorage",
  key: string,
): string | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window[storageKind];
    if (!storage) return null;
    return storage.getItem(key);
  } catch {
    // benign-catch: storage unavailable in restricted/private browsing
    return null;
  }
}

export function collectKnownSensitiveStrings(extraSensitiveValues?: readonly string[]): string[] {
  const values = new Set<string>();

  if (extraSensitiveValues) {
    for (const item of extraSensitiveValues) {
      addSensitiveValue(values, item);
    }
  }

  addSensitiveValue(
    values,
    readStorageSafely("localStorage", STORAGE_KEYS_TO_SCRUB.soloNickname),
    MIN_SENSITIVE_NICKNAME_LENGTH,
  );

  const profileRaw = readStorageSafely("localStorage", STORAGE_KEYS_TO_SCRUB.playerProfile);
  if (profileRaw) {
    try {
      const parsed = JSON.parse(profileRaw) as Record<string, unknown>;
      addSensitiveValue(values, parsed?.["nickname"], MIN_SENSITIVE_NICKNAME_LENGTH);
    } catch {
      // benign-catch: ignore corrupted storage entries while collecting secrets
    }
  }

  for (const kind of ["localStorage", "sessionStorage"] as const) {
    const playerRaw = readStorageSafely(kind, STORAGE_KEYS_TO_SCRUB.playerSession);
    if (playerRaw) {
      try {
        const parsed = JSON.parse(playerRaw) as Record<string, unknown>;
        addSensitiveValue(values, parsed?.["nickname"], MIN_SENSITIVE_NICKNAME_LENGTH);
        addSensitiveValue(values, parsed?.["reconnectToken"]);
        addSensitiveValue(values, parsed?.["roomCode"]);
      } catch {
        // benign-catch: ignore corrupted storage entries while collecting secrets
      }
    }
  }

  const hostRaw = readStorageSafely("localStorage", STORAGE_KEYS_TO_SCRUB.hostSession);
  if (hostRaw) {
    try {
      const parsed = JSON.parse(hostRaw) as Record<string, unknown>;
      addSensitiveValue(values, parsed?.["hostNickname"], MIN_SENSITIVE_NICKNAME_LENGTH);
      addSensitiveValue(values, parsed?.["relayHostToken"]);
      addSensitiveValue(values, parsed?.["roomCode"]);
      const tokenMap = parsed?.["playerReconnectTokens"];
      if (tokenMap && typeof tokenMap === "object" && !Array.isArray(tokenMap)) {
        for (const token of Object.values(tokenMap as Record<string, unknown>)) {
          addSensitiveValue(values, token);
        }
      }
    } catch {
      // benign-catch: ignore corrupted storage entries while collecting secrets
    }
  }

  // Replace longer values first so substrings don't leave partial fragments behind.
  return Array.from(values).sort((a, b) => b.length - a.length);
}
