import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStickyOffsetObserver } from "./stickyOffsetObserver";

const TEST_CSS_VAR = "--namesis-test-sticky-offset";

function mockElementHeight(el: HTMLElement, height: number): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 320,
    bottom: height,
    width: 320,
    height,
    toJSON: () => ({}),
  });
}

describe("createStickyOffsetObserver", () => {
  let target: HTMLElement;
  let originalResizeObserver: typeof ResizeObserver | undefined;

  beforeEach(() => {
    target = document.createElement("div");
    document.body.appendChild(target);
    document.documentElement.style.removeProperty(TEST_CSS_VAR);
    originalResizeObserver = globalThis.ResizeObserver;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    target.remove();
    document.documentElement.style.removeProperty(TEST_CSS_VAR);
    if (originalResizeObserver === undefined) {
      Reflect.deleteProperty(globalThis, "ResizeObserver");
    } else {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("writes fallback value when height is 0, then updates on ResizeObserver callbacks and deduplicates writes", () => {
    let resizeCallback: ResizeObserverCallback | undefined;
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }
    const triggerResize = (): void => {
      resizeCallback?.([], {} as ResizeObserver);
    };
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelRafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    const setPropertySpy = vi.spyOn(document.documentElement.style, "setProperty");

    let currentHeight = 0;
    vi.spyOn(target, "getBoundingClientRect").mockImplementation(() => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 320,
      bottom: currentHeight,
      width: 320,
      height: currentHeight,
      toJSON: () => ({}),
    }));

    const observer = createStickyOffsetObserver({
      target,
      cssVar: TEST_CSS_VAR,
      bufferPx: 16,
      fallbackValue: "96px",
    });

    expect(observer.isObserving()).toBe(false);
    observer.attach();
    expect(observer.isObserving()).toBe(true);
    expect(observeSpy).toHaveBeenCalledWith(target);
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("96px");
    expect(setPropertySpy).toHaveBeenCalledTimes(1);

    // Calling sync with identical height deduplicates the style write
    observer.sync();
    expect(setPropertySpy).toHaveBeenCalledTimes(1);

    // ResizeObserver callback updates height (ceil(72.2) + 16 = 89px)
    currentHeight = 72.2;
    triggerResize();
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("89px");
    expect(setPropertySpy).toHaveBeenCalledTimes(2);

    // rAF callback runs and deduplicates since height did not change
    rafCallbacks[0]?.(16);
    expect(setPropertySpy).toHaveBeenCalledTimes(2);

    // Scheduling a second rAF while one is pending cancels the earlier frame
    observer.scheduleSync();
    observer.scheduleSync();
    expect(cancelRafSpy).toHaveBeenCalledTimes(1);

    // Dispose cancels pending rAF, disconnects ResizeObserver, and removes CSS var
    observer.dispose();
    expect(cancelRafSpy).toHaveBeenCalledTimes(2);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(observer.isObserving()).toBe(false);
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("");

    // Subsequent sync/attach calls after dispose are no-ops
    currentHeight = 140;
    observer.sync();
    observer.attach();
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("");
    expect(observer.isObserving()).toBe(false);
  });

  it("respects isActive predicate and cleans up on detach before re-attaching", () => {
    Reflect.deleteProperty(globalThis, "ResizeObserver");
    mockElementHeight(target, 60);

    let active = false;
    const observer = createStickyOffsetObserver({
      target,
      cssVar: TEST_CSS_VAR,
      bufferPx: 12,
      fallbackValue: "80px",
      isActive: () => active,
    });

    // Inactive: attach/sync does not write property
    observer.attach();
    expect(observer.isObserving()).toBe(false);
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("");

    // Active: sync writes ceil(60) + 12 = 72px
    active = true;
    observer.sync();
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("72px");

    // Detach removes CSS variable and resets deduplication cache
    observer.detach();
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("");

    // Re-syncing writes the same value again because detach cleared lastValue
    observer.sync();
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("72px");

    observer.dispose();
    expect(document.documentElement.style.getPropertyValue(TEST_CSS_VAR)).toBe("");
  });
});
