import { describe, expect, it, vi } from "vitest";
import { createLazyModuleLoader, runDeferredModule } from "./lazyLoader";

describe("runDeferredModule unified sync and async error boundaries", () => {
  it("routes thrown onLoaded errors to onError on cold async loads", async () => {
    const mod = { name: "cold-screen" };
    const loader = createLazyModuleLoader("test-cold", async () => mod);
    const boom = new Error("cold render failure");
    const onError = vi.fn();

    runDeferredModule(
      loader,
      (_loaded, isAsync) => {
        expect(isAsync).toBe(true);
        throw boom;
      },
      onError,
    );

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it("routes thrown onLoaded errors to onError synchronously on warm cached loads", () => {
    const mod = { name: "warm-screen" };
    const loader = createLazyModuleLoader("test-warm", async () => mod);
    loader.register(mod);
    const boom = new Error("warm render failure");
    const onError = vi.fn();

    expect(() => {
      runDeferredModule(
        loader,
        (_loaded, isAsync) => {
          expect(isAsync).toBe(false);
          throw boom;
        },
        onError,
      );
    }).not.toThrow();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it("preserves the synchronous fast path for non-throwing cached loads", () => {
    const mod = { name: "fast-screen" };
    const loader = createLazyModuleLoader("test-fast", async () => mod);
    loader.register(mod);
    const events: string[] = [];
    const onError = vi.fn();

    runDeferredModule(
      loader,
      (loaded, isAsync) => {
        events.push(`loaded:${loaded.name}:${String(isAsync)}`);
      },
      onError,
    );
    events.push("after-call");

    expect(events).toEqual(["loaded:fast-screen:false", "after-call"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("forwards rejected promises returned by synchronous onLoaded callbacks to onError", async () => {
    const mod = { name: "async-callback-screen" };
    const loader = createLazyModuleLoader("test-warm-promise", async () => mod);
    loader.register(mod);
    const rejection = new Error("warm async callback rejection");
    const onError = vi.fn();

    runDeferredModule(
      loader,
      async (_loaded, isAsync) => {
        expect(isAsync).toBe(false);
        throw rejection;
      },
      onError,
    );

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(onError).toHaveBeenCalledWith(rejection);
  });

  it("forwards rejecting custom thenables returned by synchronous onLoaded callbacks to onError", async () => {
    const mod = { name: "thenable-screen" };
    const loader = createLazyModuleLoader("test-warm-thenable", async () => mod);
    loader.register(mod);
    const rejection = new Error("custom thenable rejection");
    const onError = vi.fn();

    const thenKey = "then";
    const customThenable = Object.fromEntries([
      [
        thenKey,
        (_onFulfilled?: unknown, onRejected?: (reason: unknown) => void) => {
          onRejected?.(rejection);
        },
      ],
    ]);

    runDeferredModule(loader, () => customThenable, onError);

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(onError).toHaveBeenCalledWith(rejection);
  });

  it("does not swallow errors thrown by onError and does not invoke onError twice", () => {
    const mod = { name: "onerror-throws-screen" };
    const loader = createLazyModuleLoader("test-onerror-throws", async () => mod);
    loader.register(mod);
    const renderErr = new Error("render boom");
    const handlerErr = new Error("onError boom");
    const onError = vi.fn(() => {
      throw handlerErr;
    });

    expect(() => {
      runDeferredModule(
        loader,
        () => {
          throw renderErr;
        },
        onError,
      );
    }).toThrow(handlerErr);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(renderErr);
  });
});
