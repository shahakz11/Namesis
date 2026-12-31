/**
 * Shared ResizeObserver + requestAnimationFrame controller that keeps a root
 * CSS custom property (e.g. `--namesis-sticky-bar-offset` or
 * `--namesis-sticky-header-offset`) synchronized with a sticky element's
 * rendered height, deduplicating style writes and cleaning up on detach/dispose.
 */

interface StickyOffsetObserverOptions {
  /** Sticky DOM element whose rendered height drives the CSS custom property. */
  target: HTMLElement;
  /** Root CSS custom property name (must start with `--`). */
  cssVar: string;
  /** Extra spacing buffer in pixels added to `Math.ceil(height)`. */
  bufferPx: number;
  /** Fallback CSS length used when the measured height is `<= 0`. */
  fallbackValue: string;
  /** Optional predicate; when it returns `false`, `sync()` and `scheduleSync()` no-op. */
  isActive?: () => boolean;
}

interface StickyOffsetObserver {
  /** Immediately measures `target` and updates `cssVar` if the value changed. */
  sync: () => void;
  /** Schedules a deduplicated `requestAnimationFrame` measurement. */
  scheduleSync: () => void;
  /** Syncs immediately, attaches `ResizeObserver` (if supported), and schedules an rAF sync. */
  attach: () => void;
  /** Cancels pending rAF, disconnects `ResizeObserver`, and removes `cssVar` from `:root`. */
  detach: () => void;
  /** Returns `true` when a `ResizeObserver` is actively observing `target`. */
  isObserving: () => boolean;
  /** Permanently disables the observer and cleans up all resources and root CSS state. */
  dispose: () => void;
}

export function createStickyOffsetObserver(
  options: StickyOffsetObserverOptions,
): StickyOffsetObserver {
  const { target, cssVar, bufferPx, fallbackValue, isActive } = options;

  let disposed = false;
  let resizeObserver: ResizeObserver | null = null;
  let rafId: number | null = null;
  let lastValue: string | null = null;

  const canSync = (): boolean => {
    if (disposed || typeof document === "undefined") {
      return false;
    }
    return isActive ? isActive() : true;
  };

  const sync = (): void => {
    if (!canSync()) {
      return;
    }
    const rectHeight = target.getBoundingClientRect().height;
    const measuredHeight = rectHeight > 0 ? rectHeight : target.offsetHeight;
    const nextValue =
      measuredHeight > 0 ? `${Math.ceil(measuredHeight) + bufferPx}px` : fallbackValue;
    if (nextValue === lastValue) {
      return;
    }
    lastValue = nextValue;
    document.documentElement.style.setProperty(cssVar, nextValue);
  };

  const scheduleSync = (): void => {
    if (!canSync()) {
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      return;
    }
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
    rafId = requestAnimationFrame(() => {
      rafId = null;
      sync();
    });
  };

  const attach = (): void => {
    if (disposed) {
      return;
    }
    sync();
    if (!resizeObserver && typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => {
        sync();
      });
      resizeObserver.observe(target);
    }
    scheduleSync();
  };

  const detach = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    resizeObserver?.disconnect();
    resizeObserver = null;
    lastValue = null;
    if (typeof document !== "undefined") {
      document.documentElement.style.removeProperty(cssVar);
    }
  };

  return {
    sync,
    scheduleSync,
    attach,
    detach,
    isObserving: () => resizeObserver !== null,
    dispose: () => {
      disposed = true;
      detach();
    },
  };
}
