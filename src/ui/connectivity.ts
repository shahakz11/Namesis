/**
 * Reactive browser connectivity controller for Namesis.
 *
 * Reads `navigator.onLine` and listens to `window` `"online"` / `"offline"`
 * events without polling pings or external health-check requests.
 */

export type ConnectivityListener = (online: boolean) => void;

export interface ConnectivityController {
  isOnline: () => boolean;
  isOffline: () => boolean;
  subscribe: (listener: ConnectivityListener) => () => void;
  dispose: () => void;
}

/**
 * Returns `true` when the browser explicitly reports an offline state
 * (`navigator.onLine === false`). Defaults to `false` (online) in
 * environments without a `navigator` object.
 */
export function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Creates a disposable connectivity controller that tracks browser online/offline
 * transitions via `window` `"online"` and `"offline"` events.
 */
export function createConnectivityController(): ConnectivityController {
  let online = !isBrowserOffline();
  let disposed = false;
  const listeners = new Set<ConnectivityListener>();

  const updateState = (nextOnline: boolean): void => {
    if (disposed || online === nextOnline) {
      return;
    }
    online = nextOnline;
    for (const listener of Array.from(listeners)) {
      listener(online);
    }
  };

  const handleOnline = (): void => {
    updateState(true);
  };

  const handleOffline = (): void => {
    updateState(false);
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
  }

  return {
    isOnline: () => online,
    isOffline: () => !online,
    subscribe: (listener: ConnectivityListener): (() => void) => {
      if (disposed) {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: (): void => {
      if (disposed) {
        return;
      }
      disposed = true;
      listeners.clear();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
        window.removeEventListener("offline", handleOffline);
      }
    },
  };
}
