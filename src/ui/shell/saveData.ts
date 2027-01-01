/**
 * Lightweight Save-Data hint helper kept out of the deferred offline-pack chunk
 * so initial boot and idle prefetch guards can check it synchronously.
 */
export function isSaveDataEnabled(): boolean {
  try {
    return (
      typeof navigator !== "undefined" &&
      (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData ===
        true
    );
  } catch {
    // benign-catch: ignore unsupported navigator.connection
    return false;
  }
}
