/**
 * Web Share and clipboard fallback utilities (used by deferred screens and modals).
 */

/**
 * Returns true when an error thrown by `navigator.share()` represents user cancellation (`AbortError`).
 */
export function isShareAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

function getClipboardWriteText(text: string): ((value: string) => Promise<void>) | null {
  if (
    !text ||
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.writeText !== "function"
  ) {
    return null;
  }
  return navigator.clipboard.writeText.bind(navigator.clipboard);
}

/**
 * Copies text to clipboard using the Navigator Clipboard API.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  const writeText = getClipboardWriteText(text);
  if (!writeText) return false;
  try {
    await writeText(text);
    return true;
  } catch {
    // benign-catch: clipboard API denied or unavailable; caller handles false return
    return false;
  }
}

export type ShareOrCopyResult = "shared" | "aborted" | "copied" | "failed";

/**
 * Attempts native Web Share (`navigator.share(data)`), returning `"shared"` on success or
 * `"aborted"` when the user cancels the share sheet (`AbortError`). Otherwise falls back
 * to clipboard copy of `fallbackText` and returns `"copied"` or `"failed"`.
 */
export async function shareOrCopy(
  data: ShareData,
  fallbackText: string,
): Promise<ShareOrCopyResult> {
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      await navigator.share(data);
      return "shared";
    } catch (err) {
      if (isShareAbortError(err)) {
        return "aborted";
      }
      // Fall back to clipboard
    }
  }
  const writeText = getClipboardWriteText(fallbackText);
  if (!writeText) return "failed";
  try {
    await writeText(fallbackText);
    return "copied";
  } catch {
    // benign-catch: clipboard fallback denied or unavailable; caller handles failed status
    return "failed";
  }
}
