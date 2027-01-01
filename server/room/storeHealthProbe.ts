import { logRelayDiagnostic, type RelayStoreMode } from "../relayLogger.js";
import { isRelayStoreAdapter, type RelayStoreReadiness } from "../store.js";
import type { BlobStoreLike } from "./types.js";

export interface StoreHealthProbeOutcome {
  readonly healthy: boolean;
  readonly readiness?: RelayStoreReadiness;
}

interface ExternalRoomStoreHealthMetadata {
  type: RelayStoreMode;
  ready: boolean;
  activeRooms: number;
  maxRooms: number;
  atCapacity: boolean;
  utilizationPercent: number;
}

export function buildExternalStoreHealthMetadata(
  type: RelayStoreMode,
  ready: boolean,
  readiness?: Partial<ExternalRoomStoreHealthMetadata>,
): ExternalRoomStoreHealthMetadata {
  return {
    type,
    ready,
    activeRooms: readiness?.activeRooms ?? 0,
    maxRooms: readiness?.maxRooms ?? 0,
    atCapacity: readiness?.atCapacity ?? false,
    utilizationPercent: readiness?.utilizationPercent ?? 0,
  };
}

export function probeStoreHealthWithTimeout(
  store: BlobStoreLike,
  timeoutMs: number,
): Promise<StoreHealthProbeOutcome> {
  const isExternalAdapter = isRelayStoreAdapter(store) && store.isExternal;
  const checkHealth = store.checkHealth;
  if (!isExternalAdapter && typeof checkHealth !== "function") {
    return Promise.resolve({ healthy: true });
  }
  return new Promise<StoreHealthProbeOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: StoreHealthProbeOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      logRelayDiagnostic("room.store.health_probe", new Error("STORE_HEALTH_PROBE_TIMEOUT"), {
        reason: "store_health_probe_timeout",
      });
      finish({ healthy: false });
    }, timeoutMs);
    timer.unref?.();

    const probe = isExternalAdapter
      ? Promise.resolve()
          .then(() => store.checkReadiness())
          .then((readiness) => ({ healthy: readiness.ready === true, readiness }))
      : Promise.resolve()
          .then(() => checkHealth?.call(store))
          .then((result) => ({ healthy: result === true }));
    probe.then(finish, (err: unknown) => {
      logRelayDiagnostic("room.store.health_probe", err, {
        reason: "store_health_probe_failed",
      });
      finish({ healthy: false });
    });
  });
}
