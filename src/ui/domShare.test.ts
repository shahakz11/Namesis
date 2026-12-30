import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard, shareOrCopy } from "./domShare";

describe("domShare clipboard and Web Share helpers", () => {
  let originalClipboard: PropertyDescriptor | undefined;
  let originalShare: PropertyDescriptor | undefined;
  let originalExecCommand: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    originalShare = Object.getOwnPropertyDescriptor(navigator, "share");
    originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");
    document.body.innerHTML = "";
    window.getSelection()?.removeAllRanges();
  });

  afterEach(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
    if (originalShare) {
      Object.defineProperty(navigator, "share", originalShare);
    } else {
      Reflect.deleteProperty(navigator, "share");
    }
    if (originalExecCommand) {
      Object.defineProperty(document, "execCommand", originalExecCommand);
    } else {
      Reflect.deleteProperty(document, "execCommand");
    }
    document.body.innerHTML = "";
    window.getSelection()?.removeAllRanges();
    vi.restoreAllMocks();
  });

  describe("copyToClipboard", () => {
    it("uses navigator.clipboard.writeText and skips execCommand fallback on success", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const execCommand = vi.fn(() => true);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const ok = await copyToClipboard("NAMESIS42");

      expect(ok).toBe(true);
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith("NAMESIS42");
      expect(execCommand).not.toHaveBeenCalled();
      expect(document.querySelector("textarea")).toBeNull();
    });

    it("returns false early on empty text without calling writeText, execCommand, or creating a textarea", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      const execCommand = vi.fn(() => true);
      const createElementSpy = vi.spyOn(document, "createElement");
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const ok = await copyToClipboard("");

      expect(ok).toBe(false);
      expect(writeText).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalled();
      expect(createElementSpy).not.toHaveBeenCalled();
    });

    it("falls back to document.execCommand('copy') when navigator.clipboard is unavailable", async () => {
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });

      let capturedTextarea: HTMLTextAreaElement | null = null;
      let capturedValue = "";
      let capturedSelectionStart = -1;
      let capturedSelectionEnd = -1;
      const execCommand = vi.fn((command: string) => {
        expect(command).toBe("copy");
        capturedTextarea = document.querySelector("textarea");
        if (capturedTextarea) {
          capturedValue = capturedTextarea.value;
          capturedSelectionStart = capturedTextarea.selectionStart;
          capturedSelectionEnd = capturedTextarea.selectionEnd;
        }
        return true;
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const ok = await copyToClipboard("ROOM-K7P2M");

      expect(ok).toBe(true);
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(capturedTextarea).not.toBeNull();
      expect(capturedTextarea!.readOnly).toBe(true);
      expect(capturedTextarea!.tabIndex).toBe(-1);
      expect(capturedTextarea!.getAttribute("aria-hidden")).toBe("true");
      expect(capturedValue).toBe("ROOM-K7P2M");
      expect(capturedSelectionStart).toBe(0);
      expect(capturedSelectionEnd).toBe("ROOM-K7P2M".length);
      expect(document.querySelector("textarea")).toBeNull();
    });

    it("falls back to document.execCommand('copy') when navigator.clipboard.writeText rejects", async () => {
      const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
      const execCommand = vi.fn(() => true);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const ok = await copyToClipboard("https://namesis.app/?room=ABCD");

      expect(ok).toBe(true);
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(document.querySelector("textarea")).toBeNull();
    });

    it("restores focus with preventScroll and restores prior DOM selection after fallback copy", async () => {
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: vi.fn(() => true),
        configurable: true,
      });

      const btn = document.createElement("button");
      btn.textContent = "Copy";
      const paragraph = document.createElement("p");
      paragraph.textContent = "Keep this selection";
      document.body.append(btn, paragraph);

      btn.focus();
      const focusSpy = vi.spyOn(btn, "focus");

      const range = document.createRange();
      range.setStart(paragraph.firstChild!, 5);
      range.setEnd(paragraph.firstChild!, 9);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      const ok = await copyToClipboard("COPIED-TEXT");

      expect(ok).toBe(true);
      expect(document.querySelector("textarea")).toBeNull();
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
      expect(document.activeElement).toBe(btn);
      expect(selection.rangeCount).toBe(1);
      expect(selection.getRangeAt(0).toString()).toBe("this");
    });

    it("clears temporary selection when no selection existed beforehand", async () => {
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: vi.fn(() => true),
        configurable: true,
      });

      const selection = window.getSelection()!;
      const removeAllRangesSpy = vi.spyOn(selection, "removeAllRanges");

      const ok = await copyToClipboard("TEMP-SEL");

      expect(ok).toBe(true);
      expect(removeAllRangesSpy).toHaveBeenCalled();
      expect(selection.rangeCount).toBe(0);
    });

    it("cleans up textarea and restores focus even when execCommand throws", async () => {
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: vi.fn(() => {
          throw new Error("execCommand blocked");
        }),
        configurable: true,
      });

      const btn = document.createElement("button");
      document.body.appendChild(btn);
      btn.focus();
      const focusSpy = vi.spyOn(btn, "focus");

      const ok = await copyToClipboard("BOOM");

      expect(ok).toBe(false);
      expect(document.querySelector("textarea")).toBeNull();
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
      expect(document.activeElement).toBe(btn);
    });

    it("does not focus a previously active element if it is disconnected during copy", async () => {
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });

      const btn = document.createElement("button");
      document.body.appendChild(btn);
      btn.focus();
      const focusSpy = vi.spyOn(btn, "focus");

      Object.defineProperty(document, "execCommand", {
        value: vi.fn(() => {
          btn.remove();
          return true;
        }),
        configurable: true,
      });

      const ok = await copyToClipboard("DETACHED");

      expect(ok).toBe(true);
      expect(focusSpy).not.toHaveBeenCalled();
      expect(document.querySelector("textarea")).toBeNull();
    });

    it("returns false when both navigator.clipboard and document.execCommand fail or are missing", async () => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: vi.fn(() => false),
        configurable: true,
      });

      expect(await copyToClipboard("NO-LUCK")).toBe(false);
      expect(document.querySelector("textarea")).toBeNull();

      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: undefined,
        configurable: true,
      });

      expect(await copyToClipboard("NO-API")).toBe(false);
    });
  });

  describe("shareOrCopy", () => {
    it("returns 'shared' when navigator.share succeeds without touching clipboard or execCommand", async () => {
      const share = vi.fn().mockResolvedValue(undefined);
      const writeText = vi.fn().mockResolvedValue(undefined);
      const execCommand = vi.fn(() => true);
      Object.defineProperty(navigator, "share", { value: share, configurable: true });
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const result = await shareOrCopy({ title: "Namesis", text: "Play!" }, "fallback");

      expect(result).toBe("shared");
      expect(share).toHaveBeenCalledTimes(1);
      expect(writeText).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalled();
    });

    it("returns 'aborted' on AbortError without touching clipboard or execCommand", async () => {
      const share = vi.fn().mockRejectedValue(new DOMException("Cancelled", "AbortError"));
      const writeText = vi.fn().mockResolvedValue(undefined);
      const execCommand = vi.fn(() => true);
      Object.defineProperty(navigator, "share", { value: share, configurable: true });
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const result = await shareOrCopy({ title: "Namesis", text: "Play!" }, "fallback");

      expect(result).toBe("aborted");
      expect(writeText).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalled();
    });

    it("falls back to execCommand when navigator.share and navigator.clipboard both reject", async () => {
      const share = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
      const writeText = vi.fn().mockRejectedValue(new Error("User activation expired"));
      const execCommand = vi.fn(() => true);
      Object.defineProperty(navigator, "share", { value: share, configurable: true });
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const result = await shareOrCopy({ title: "Namesis", text: "Play!" }, "fallback-copy");

      expect(result).toBe("copied");
      expect(share).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith("fallback-copy");
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(document.querySelector("textarea")).toBeNull();
    });

    it("returns 'failed' when share is unavailable and both clipboard paths fail", async () => {
      const writeText = vi.fn().mockRejectedValue(new Error("Clipboard blocked"));
      const execCommand = vi.fn(() => false);
      Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const result = await shareOrCopy({ title: "Namesis", text: "Play!" }, "fallback-copy");

      expect(result).toBe("failed");
      expect(writeText).toHaveBeenCalledWith("fallback-copy");
      expect(execCommand).toHaveBeenCalledWith("copy");
    });

    it("returns 'failed' without copying when fallbackText is empty", async () => {
      const execCommand = vi.fn(() => true);
      Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      Object.defineProperty(document, "execCommand", {
        value: execCommand,
        configurable: true,
      });

      const result = await shareOrCopy({ title: "Namesis" }, "");

      expect(result).toBe("failed");
      expect(execCommand).not.toHaveBeenCalled();
    });
  });
});
