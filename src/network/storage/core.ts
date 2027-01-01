/**
 * Low-level safe `localStorage` / `sessionStorage` primitives with private-mode
 * and quota guards, plus shared numeric validation helpers.
 */

export function getBrowserStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    if (typeof window !== "undefined" && window[kind]) {
      return window[kind];
    }
    if (typeof globalThis !== "undefined" && kind in globalThis) {
      return globalThis[kind];
    }
  } catch {
    // benign-catch: storage getter throws SecurityError in restricted/private browsing
    return null;
  }
  return null;
}

export function readStorageItem(storage: Storage | null, key: string): string | null {
  if (!storage) {
    return null;
  }
  try {
    return storage.getItem(key);
  } catch {
    // benign-catch: getItem throws SecurityError in restricted/private browsing
    return null;
  }
}

export function writeStorageItem(storage: Storage | null, key: string, value: string): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    // benign-catch: ignore QuotaExceededError / SecurityError in private browsing
    return false;
  }
}

export function removeStorageItem(storage: Storage | null, key: string): boolean {
  if (!storage) {
    return false;
  }
  try {
    storage.removeItem(key);
    return true;
  } catch {
    // benign-catch: ignore storage removal errors in restricted environments
    return false;
  }
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  );
}
