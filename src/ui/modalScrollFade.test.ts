// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openHowToPlayModal } from "./modals";

vi.mock("canvas-confetti", () => ({
  default: vi.fn(),
}));

vi.mock("qrcode", () => ({
  default: { toCanvas: vi.fn(), toDataURL: vi.fn() },
  toCanvas: vi.fn(),
  toDataURL: vi.fn(),
}));

describe("createAccessibleDialog scroll-fade rAF batching and memoization", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    root.remove();
    document.body.innerHTML = "";
  });

  it("reads layout geometry once before any DOM writes per frame", () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const flushRaf = (): void => {
      while (rafQueue.length > 0) {
        rafQueue.shift()?.(16);
      }
    };

    const modal = openHowToPlayModal(root);
    flushRaf();

    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    const scrollBody = dialog.querySelector<HTMLElement>('[role="region"]')!;
    const scrollWrapper = scrollBody.parentElement as HTMLElement;

    const ops: string[] = [];
    let mockScrollHeight = 600;
    let mockClientHeight = 320;
    let mockScrollTop = 0;

    Object.defineProperties(scrollBody, {
      scrollHeight: {
        configurable: true,
        get: () => {
          ops.push("read:scrollHeight");
          return mockScrollHeight;
        },
      },
      clientHeight: {
        configurable: true,
        get: () => {
          ops.push("read:clientHeight");
          return mockClientHeight;
        },
      },
      scrollTop: {
        configurable: true,
        get: () => {
          ops.push("read:scrollTop");
          return mockScrollTop;
        },
        set: (value: number) => {
          mockScrollTop = value;
        },
      },
    });

    const origSetAttr = scrollBody.setAttribute.bind(scrollBody);
    vi.spyOn(scrollBody, "setAttribute").mockImplementation((name, value) => {
      ops.push(`write:scrollBody.setAttribute(${name})`);
      origSetAttr(name, value);
    });
    const origRemoveAttr = scrollBody.removeAttribute.bind(scrollBody);
    vi.spyOn(scrollBody, "removeAttribute").mockImplementation((name) => {
      ops.push(`write:scrollBody.removeAttribute(${name})`);
      origRemoveAttr(name);
    });
    const realDataset = scrollWrapper.dataset;
    const datasetProxy = new Proxy(realDataset, {
      set(target, prop, value, receiver) {
        ops.push(`write:scrollWrapper.dataset.${String(prop)}`);
        return Reflect.set(target, prop, value, receiver);
      },
    });
    Object.defineProperty(scrollWrapper, "dataset", {
      configurable: true,
      get: () => datasetProxy,
    });

    // Transition from non-overflowing to overflowing: all 3 reads happen once, strictly before writes
    window.dispatchEvent(new Event("resize"));
    flushRaf();

    const readIndices = ops
      .map((op, i) => (op.startsWith("read:") ? i : -1))
      .filter((i) => i !== -1);
    const writeIndices = ops
      .map((op, i) => (op.startsWith("write:") ? i : -1))
      .filter((i) => i !== -1);

    expect(ops.filter((op) => op === "read:scrollHeight")).toHaveLength(1);
    expect(ops.filter((op) => op === "read:clientHeight")).toHaveLength(1);
    expect(ops.filter((op) => op === "read:scrollTop")).toHaveLength(1);
    expect(writeIndices.length).toBeGreaterThan(0);
    expect(Math.max(...readIndices)).toBeLessThan(Math.min(...writeIndices));

    // Transition back to non-overflowing: again, all 3 reads happen once strictly before writes
    ops.length = 0;
    mockScrollHeight = 320;
    mockClientHeight = 320;
    window.dispatchEvent(new Event("resize"));
    flushRaf();

    const readIndices2 = ops
      .map((op, i) => (op.startsWith("read:") ? i : -1))
      .filter((i) => i !== -1);
    const writeIndices2 = ops
      .map((op, i) => (op.startsWith("write:") ? i : -1))
      .filter((i) => i !== -1);

    expect(ops.filter((op) => op === "read:scrollHeight")).toHaveLength(1);
    expect(ops.filter((op) => op === "read:clientHeight")).toHaveLength(1);
    expect(ops.filter((op) => op === "read:scrollTop")).toHaveLength(1);
    expect(writeIndices2.length).toBeGreaterThan(0);
    expect(Math.max(...readIndices2)).toBeLessThan(Math.min(...writeIndices2));

    modal.close();
  });

  it("coalesces rapid scroll and resize bursts (including events before the post-open frame) into a single rAF", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const modal = openHowToPlayModal(root);
    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    const scrollBody = dialog.querySelector<HTMLElement>('[role="region"]')!;
    const scrollWrapper = scrollBody.parentElement as HTMLElement;

    let readCount = 0;
    let mockScrollTop = 0;
    Object.defineProperties(scrollBody, {
      scrollHeight: {
        configurable: true,
        get: () => {
          readCount += 1;
          return 600;
        },
      },
      clientHeight: { configurable: true, get: () => 320 },
      scrollTop: {
        configurable: true,
        get: () => mockScrollTop,
        set: (value: number) => {
          mockScrollTop = value;
        },
      },
    });

    // Post-open frame is already queued (1 call so far)
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(rafQueue).toHaveLength(1);

    // Events arriving before the post-open frame fires coalesce into the existing frame
    scrollBody.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("resize"));
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(rafQueue).toHaveLength(1);

    // Flushing runs updateScrollFade once
    rafQueue.shift()?.(16);
    expect(readCount).toBe(1);
    expect(scrollWrapper.dataset.scrollFade).toBe("true");

    // Rapid burst of 10 scroll + 5 resize events queues only one rAF callback
    readCount = 0;
    for (let i = 1; i <= 10; i++) {
      mockScrollTop = i * 28; // ends at 280 -> remaining = 0 -> fade false
      scrollBody.dispatchEvent(new Event("scroll"));
    }
    for (let i = 0; i < 5; i++) {
      window.dispatchEvent(new Event("resize"));
    }
    expect(rafSpy).toHaveBeenCalledTimes(2);
    expect(rafQueue).toHaveLength(1);
    expect(readCount).toBe(0);

    // Flush the coalesced frame: runs once with the latest scrollTop
    rafQueue.shift()?.(32);
    expect(readCount).toBe(1);
    expect(scrollWrapper.dataset.scrollFade).toBe("false");

    modal.close();
  });

  it("memoizes hasOverflow and showFade to skip redundant tabindex and data-scroll-fade writes", () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const flushRaf = (): void => {
      while (rafQueue.length > 0) {
        rafQueue.shift()?.(16);
      }
    };

    const modal = openHowToPlayModal(root);
    flushRaf();

    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    const scrollBody = dialog.querySelector<HTMLElement>('[role="region"]')!;
    const scrollWrapper = scrollBody.parentElement as HTMLElement;

    let mockClientHeight = 320;
    let mockScrollTop = 0;
    Object.defineProperties(scrollBody, {
      scrollHeight: { configurable: true, get: () => 600 },
      clientHeight: { configurable: true, get: () => mockClientHeight },
      scrollTop: {
        configurable: true,
        get: () => mockScrollTop,
        set: (value: number) => {
          mockScrollTop = value;
        },
      },
    });

    const bodySetAttrSpy = vi.spyOn(scrollBody, "setAttribute");
    const bodyRemoveAttrSpy = vi.spyOn(scrollBody, "removeAttribute");
    const fadeWriteSpy = vi.fn();
    const realDataset = scrollWrapper.dataset;
    const datasetProxy = new Proxy(realDataset, {
      set(target, prop, value, receiver) {
        if (prop === "scrollFade") {
          fadeWriteSpy(value);
        }
        return Reflect.set(target, prop, value, receiver);
      },
    });
    Object.defineProperty(scrollWrapper, "dataset", {
      configurable: true,
      get: () => datasetProxy,
    });

    // Initial transition to overflowing + showFade=true writes both once
    window.dispatchEvent(new Event("resize"));
    flushRaf();
    expect(bodySetAttrSpy).toHaveBeenCalledTimes(1);
    expect(bodySetAttrSpy).toHaveBeenCalledWith("tabindex", "0");
    expect(bodyRemoveAttrSpy).not.toHaveBeenCalled();
    expect(fadeWriteSpy).toHaveBeenCalledTimes(1);
    expect(fadeWriteSpy).toHaveBeenCalledWith("true");
    expect(scrollWrapper.dataset.scrollFade).toBe("true");

    bodySetAttrSpy.mockClear();
    bodyRemoveAttrSpy.mockClear();
    fadeWriteSpy.mockClear();

    // Scrolling in the middle (hasOverflow=true, showFade=true unchanged) skips all DOM writes
    for (const top of [20, 60, 120, 200, 270]) {
      mockScrollTop = top;
      scrollBody.dispatchEvent(new Event("scroll"));
      flushRaf();
    }
    expect(bodySetAttrSpy).not.toHaveBeenCalled();
    expect(bodyRemoveAttrSpy).not.toHaveBeenCalled();
    expect(fadeWriteSpy).not.toHaveBeenCalled();

    // Reaching bottom (showFade: true -> false, hasOverflow still true) only updates data-scroll-fade
    mockScrollTop = 278;
    scrollBody.dispatchEvent(new Event("scroll"));
    flushRaf();
    expect(bodySetAttrSpy).not.toHaveBeenCalled();
    expect(bodyRemoveAttrSpy).not.toHaveBeenCalled();
    expect(fadeWriteSpy).toHaveBeenCalledTimes(1);
    expect(fadeWriteSpy).toHaveBeenCalledWith("false");
    expect(scrollWrapper.dataset.scrollFade).toBe("false");

    fadeWriteSpy.mockClear();

    // Further scroll events at bottom skip all writes
    mockScrollTop = 280;
    scrollBody.dispatchEvent(new Event("scroll"));
    flushRaf();
    expect(bodySetAttrSpy).not.toHaveBeenCalled();
    expect(bodyRemoveAttrSpy).not.toHaveBeenCalled();
    expect(fadeWriteSpy).not.toHaveBeenCalled();

    // Overflow disappears while scrollBody is focused: removes tabindex once and moves focus
    scrollBody.focus();
    expect(document.activeElement).toBe(scrollBody);
    mockClientHeight = 600;
    mockScrollTop = 0;
    window.dispatchEvent(new Event("resize"));
    flushRaf();
    expect(bodyRemoveAttrSpy).toHaveBeenCalledTimes(1);
    expect(bodyRemoveAttrSpy).toHaveBeenCalledWith("tabindex");
    expect(fadeWriteSpy).not.toHaveBeenCalled(); // showFade was already false
    expect(document.activeElement).not.toBe(scrollBody);
    expect(dialog.contains(document.activeElement)).toBe(true);

    modal.close();
  });

  it("cancels a pending animation frame on close and prevents post-close mutations", () => {
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextId = 100;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = ++nextId;
      rafQueue.push({ id, cb });
      return id;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const modal = openHowToPlayModal(root);
    // Flush initial post-open frame
    rafQueue.shift()?.cb(16);

    const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
    const scrollBody = dialog.querySelector<HTMLElement>('[role="region"]')!;
    const scrollWrapper = scrollBody.parentElement as HTMLElement;

    Object.defineProperties(scrollBody, {
      scrollHeight: { configurable: true, get: () => 600 },
      clientHeight: { configurable: true, get: () => 320 },
      scrollTop: { configurable: true, get: () => 0 },
    });

    // Queue a pending rAF via scroll event
    scrollBody.dispatchEvent(new Event("scroll"));
    expect(rafQueue).toHaveLength(1);
    const pending = rafQueue[0]!;

    // Close modal before the frame executes
    modal.close();
    expect(cancelSpy).toHaveBeenCalledWith(pending.id);
    expect(scrollWrapper.dataset.scrollFade).toBe("false");
    expect(scrollBody.hasAttribute("tabindex")).toBe(false);

    // Even if the stale callback were invoked manually after close, it must not mutate the DOM
    pending.cb(32);
    expect(scrollWrapper.dataset.scrollFade).toBe("false");
    expect(scrollBody.hasAttribute("tabindex")).toBe(false);
  });

  it("falls back to synchronous scroll-fade updates when requestAnimationFrame is unavailable", () => {
    const originalRaf = window.requestAnimationFrame;
    Object.defineProperty(window, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    try {
      const modal = openHowToPlayModal(root);
      const dialog = root.querySelector<HTMLDialogElement>("dialog#modal-how-to-play")!;
      const scrollBody = dialog.querySelector<HTMLElement>('[role="region"]')!;
      const scrollWrapper = scrollBody.parentElement as HTMLElement;

      let mockScrollTop = 0;
      Object.defineProperties(scrollBody, {
        scrollHeight: { configurable: true, get: () => 600 },
        clientHeight: { configurable: true, get: () => 320 },
        scrollTop: {
          configurable: true,
          get: () => mockScrollTop,
          set: (value: number) => {
            mockScrollTop = value;
          },
        },
      });

      window.dispatchEvent(new Event("resize"));
      expect(scrollWrapper.dataset.scrollFade).toBe("true");
      expect(scrollBody.getAttribute("tabindex")).toBe("0");

      mockScrollTop = 280;
      scrollBody.dispatchEvent(new Event("scroll"));
      expect(scrollWrapper.dataset.scrollFade).toBe("false");

      modal.close();
    } finally {
      Object.defineProperty(window, "requestAnimationFrame", {
        configurable: true,
        writable: true,
        value: originalRaf,
      });
    }
  });
});
