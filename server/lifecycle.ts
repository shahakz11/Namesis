import type { Server } from "node:http";
import type { SseStreamRegistry } from "./apiAdapters.js";
import { type ActiveLogLevel, mapLogLevelToSeverity } from "./logger.js";
import {
  checkRelayHashSaltConfiguration,
  logRelayDiagnostic,
  sanitizeErrorMessage,
} from "./relayLogger.js";
import { getActiveStoreModeForContext } from "./room/memoryStore.js";
import { closeRelayStore } from "./room.js";
import { closeRoomEventBus } from "./roomEventBus.js";
import type { RoomStreamManager } from "./roomStream.js";
import { serverLogger } from "./serverLogger.js";
import { isExternalRelayStoreRequired } from "./store.js";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

const serverStreamManagers = new WeakMap<Server, RoomStreamManager>();
const serverStreamRegistries = new WeakMap<Server, SseStreamRegistry>();

export function attachServerStreamResources(
  server: Server,
  roomStreamManager: RoomStreamManager,
  sseStreamRegistry: SseStreamRegistry,
): void {
  serverStreamManagers.set(server, roomStreamManager);
  serverStreamRegistries.set(server, sseStreamRegistry);
}

interface ProcessSignalTarget {
  on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  on(event: "uncaughtException", listener: (err: Error) => void): unknown;
  on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  off(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  off(event: "uncaughtException", listener: (err: Error) => void): unknown;
  off(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

interface ServerLifecycleOptions {
  readonly processTarget?: ProcessSignalTarget;
  readonly shutdownTimeoutMs?: number;
  readonly exit?: (code: number) => void;
  readonly onDrainingChange?: (draining: boolean) => void;
  readonly sseStreamRegistry?: SseStreamRegistry;
}

interface ServerLifecycleController {
  isDraining(): boolean;
  shutdown(reason: string, exitCode?: number): Promise<void>;
  dispose(): void;
}

export function logServerStartup(port: number, host = "0.0.0.0"): void {
  const level: ActiveLogLevel = "info";
  serverLogger.emit({
    timestamp: new Date().toISOString(),
    level,
    severity: mapLogLevelToSeverity(level),
    message: `server.startup listening on http://${host}:${port}`,
    event: "server.startup",
    ok: true,
    host,
    port,
  });
  const storeMode = getActiveStoreModeForContext();
  if (storeMode === "memory") {
    const externalRequired = isExternalRelayStoreRequired();
    logRelayDiagnostic(
      "server.startup.store",
      externalRequired
        ? "RELAY_REQUIRE_EXTERNAL_STORE is enabled, but neither RELAY_STORE_URL nor REDIS_URL is configured; /api/ready will fail closed with HTTP 503"
        : "Relay server booted with in-memory room store (single-instance mode; rooms are not shared across instances)",
      {
        level: externalRequired ? "error" : "warn",
        subsystem: "relay_store",
        reason: externalRequired ? "external_store_required_missing" : "in_memory_store_active",
      },
    );
  }
  checkRelayHashSaltConfiguration();
}

export function registerServerLifecycle(
  server: Server,
  options?: ServerLifecycleOptions,
): ServerLifecycleController {
  const processTarget: ProcessSignalTarget = options?.processTarget ?? process;
  const shutdownTimeoutMs = Math.max(1, options?.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
  const exitFn = options?.exit ?? ((code: number) => process.exit(code));
  const onDrainingChange = options?.onDrainingChange;
  const activeStreamRegistry = options?.sseStreamRegistry ?? serverStreamRegistries.get(server);

  let draining = false;
  let shutdownPromise: Promise<void> | null = null;

  function setDraining(next: boolean): void {
    if (draining === next) return;
    draining = next;
    onDrainingChange?.(next);
  }

  function shutdown(reason: string, exitCode = 0): Promise<void> {
    if (shutdownPromise !== null) {
      return shutdownPromise;
    }

    setDraining(true);
    const signal = reason === "SIGTERM" || reason === "SIGINT" ? reason : undefined;
    const startLevel: ActiveLogLevel = exitCode === 0 ? "info" : "error";
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: startLevel,
      severity: mapLogLevelToSeverity(startLevel),
      message: `server.shutdown initiated (${reason})`,
      event: "server.shutdown",
      ok: exitCode === 0,
      signal,
      reason,
      draining: true,
      exitCode,
    });

    shutdownPromise = new Promise<void>((resolveShutdown) => {
      let finished = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let closedStreams = 0;

      const finalize = (finalExitCode: number, timedOut: boolean, closeErr?: Error): void => {
        if (finished) return;
        finished = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }

        if (closeErr) {
          const { errorName, errorMessage } = sanitizeErrorMessage(closeErr);
          serverLogger.emit({
            timestamp: new Date().toISOString(),
            level: "error",
            severity: mapLogLevelToSeverity("error"),
            message: `server.shutdown close failed (${reason}): ${errorName}${errorMessage ? `: ${errorMessage}` : ""}`,
            event: "server.shutdown",
            ok: false,
            signal,
            reason,
            draining: true,
            exitCode: finalExitCode,
            timedOut,
            closedStreams,
            errorName,
            errorMessage,
          });
        } else if (timedOut) {
          serverLogger.emit({
            timestamp: new Date().toISOString(),
            level: "warn",
            severity: mapLogLevelToSeverity("warn"),
            message: `server.shutdown timed out after ${shutdownTimeoutMs}ms (${reason}); forcing exit`,
            event: "server.shutdown",
            ok: false,
            signal,
            reason,
            draining: true,
            exitCode: finalExitCode,
            timedOut: true,
            closedStreams,
          });
        } else {
          serverLogger.emit({
            timestamp: new Date().toISOString(),
            level: "info",
            severity: mapLogLevelToSeverity("info"),
            message: `server.shutdown completed cleanly (${reason})`,
            event: "server.shutdown",
            ok: finalExitCode === 0,
            signal,
            reason,
            draining: true,
            exitCode: finalExitCode,
            timedOut: false,
            closedStreams,
          });
        }

        exitFn(finalExitCode);
        resolveShutdown();
      };

      const closeStoreAndFinalize = (finalExitCode: number, closeErr?: Error): void => {
        void Promise.allSettled([closeRelayStore(), closeRoomEventBus()]).then((results) => {
          const rejected = results.find(
            (result): result is PromiseRejectedResult => result.status === "rejected",
          );
          if (rejected) {
            const normalizedErr =
              closeErr ??
              (rejected.reason instanceof Error
                ? rejected.reason
                : new Error(String(rejected.reason)));
            finalize(1, false, normalizedErr);
            return;
          }
          finalize(finalExitCode, false, closeErr);
        });
      };

      if (!server.listening) {
        closedStreams = activeStreamRegistry?.closeAllForShutdown(reason) ?? 0;
        serverStreamManagers.get(server)?.closeAll();
        closeStoreAndFinalize(exitCode);
        return;
      }

      timeoutHandle = setTimeout(() => {
        server.closeAllConnections?.();
        finalize(exitCode === 0 ? 1 : exitCode, true);
      }, shutdownTimeoutMs);
      timeoutHandle.unref?.();

      server.close((closeErr) => {
        closeStoreAndFinalize(closeErr ? 1 : exitCode, closeErr ?? undefined);
      });
      closedStreams = activeStreamRegistry?.closeAllForShutdown(reason) ?? 0;
      serverStreamManagers.get(server)?.closeAll();
      server.closeIdleConnections?.();
    });

    return shutdownPromise;
  }

  const onSigterm = (): void => {
    void shutdown("SIGTERM", 0);
  };

  const onSigint = (): void => {
    void shutdown("SIGINT", 0);
  };

  const onServerError = (err: Error): void => {
    const { errorName, errorMessage } = sanitizeErrorMessage(err);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: "error",
      severity: mapLogLevelToSeverity("error"),
      message: `server.error listener fault (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
      event: "server.error",
      ok: false,
      reason: "server.error",
      errorName,
      errorMessage,
    });
    void shutdown("server.error", 1);
  };

  const onUncaughtException = (err: Error): void => {
    const { errorName, errorMessage } = sanitizeErrorMessage(err);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: "error",
      severity: mapLogLevelToSeverity("error"),
      message: `server.uncaught_exception (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
      event: "server.uncaught_exception",
      ok: false,
      reason: "uncaughtException",
      errorName,
      errorMessage,
    });
    void shutdown("uncaughtException", 1);
  };

  const onUnhandledRejection = (reason: unknown): void => {
    const { errorName, errorMessage } = sanitizeErrorMessage(reason);
    serverLogger.emit({
      timestamp: new Date().toISOString(),
      level: "error",
      severity: mapLogLevelToSeverity("error"),
      message: `server.unhandled_rejection (${errorName}${errorMessage ? `: ${errorMessage}` : ""})`,
      event: "server.unhandled_rejection",
      ok: false,
      reason: "unhandledRejection",
      errorName,
      errorMessage,
    });
    void shutdown("unhandledRejection", 1);
  };

  processTarget.on("SIGTERM", onSigterm);
  processTarget.on("SIGINT", onSigint);
  processTarget.on("uncaughtException", onUncaughtException);
  processTarget.on("unhandledRejection", onUnhandledRejection);
  server.on("error", onServerError);

  return {
    isDraining: () => draining,
    shutdown,
    dispose: () => {
      processTarget.off("SIGTERM", onSigterm);
      processTarget.off("SIGINT", onSigint);
      processTarget.off("uncaughtException", onUncaughtException);
      processTarget.off("unhandledRejection", onUnhandledRejection);
      server.off("error", onServerError);
    },
  };
}
