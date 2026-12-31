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

function getClipboardWriteText(): ((value: string) => Promise<void>) | null {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.writeText !== "function"
  ) {
    return null;
  }
  return navigator.clipboard.writeText.bind(navigator.clipboard);
}

function copyWithExecCommand(text: string): boolean {
  if (
    typeof document === "undefined" ||
    !document.body ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }

  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
  const prevRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i++) {
      prevRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.tabIndex = -1;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.cssText =
    "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;pointer-events:none;";

  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    // benign-catch: legacy execCommand("copy") may throw in restricted browsers or webviews
    return false;
  } finally {
    textarea.remove();
    if (selection) {
      selection.removeAllRanges();
      for (const range of prevRanges) {
        selection.addRange(range);
      }
    }
    if (prevFocus?.isConnected) {
      prevFocus.focus({ preventScroll: true });
    }
  }
}

async function copyText<T>(text: string, ok: T, fail: T): Promise<T> {
  if (!text) return fail;
  const writeText = getClipboardWriteText();
  if (writeText) {
    try {
      await writeText(text);
      return ok;
    } catch {
      // benign-catch: clipboard API denied or unavailable; fall through to execCommand fallback
    }
  }
  return copyWithExecCommand(text) ? ok : fail;
}

/**
 * Copies text to clipboard using the Navigator Clipboard API, falling back to a hidden
 * textarea and `document.execCommand("copy")` when the Clipboard API is unavailable or rejects.
 */
export function copyToClipboard(text: string): Promise<boolean> {
  return copyText(text, true, false);
}

export type ShareOrCopyResult = "shared" | "aborted" | "copied" | "failed";

/**
 * Attempts native Web Share (`navigator.share(data)`), returning `"shared"` on success or
 * `"aborted"` when the user cancels the share sheet (`AbortError`). Otherwise falls back
 * to clipboard copy of `fallbackText` and returns `"copied"` or `"failed"`.
 */
export function shareOrCopy(data: ShareData, fallbackText: string): Promise<ShareOrCopyResult> {
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      return navigator.share(data).then(
        () => "shared",
        (err) => (isShareAbortError(err) ? "aborted" : copyText(fallbackText, "copied", "failed")),
      );
    } catch (err) {
      if (isShareAbortError(err)) {
        return Promise.resolve("aborted");
      }
      // Fall back to clipboard
    }
  }
  return copyText(fallbackText, "copied", "failed");
}
