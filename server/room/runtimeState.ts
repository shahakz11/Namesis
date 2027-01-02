import type { CachedPresenceState } from "./types.js";

export const clientPollRateBuckets = new Map<string, number[]>();
export const hostSendRateBuckets = new Map<string, number[]>();
export const ipLookupFailureRateBuckets = new Map<string, number[]>();
export const rateLimitMapLastSweepAt = new Map<Map<string, number[]>, number>();
export const senderPresenceCache = new Map<string, CachedPresenceState>();
export const roomSenderPresenceCacheKeys = new Map<string, Set<string>>();
export const roomInboxPendingCounts = new Map<string, number>();
export const senderInboxPendingCounts = new Map<string, number>();
export const roomSenderInboxCountKeys = new Map<string, Set<string>>();
export const inProcessRoomLocks = new Map<string, Promise<void>>();
export const inProcessSenderSlotLocks = new Map<string, Promise<void>>();
export const inProcessIpRateLimitLocks = new Map<string, Promise<void>>();
export const inProcessRoomQuotaEpoch = new Map<string, number>();
export const inProcessSenderRateEpoch = new Map<string, number>();
export const roomSenderRateEpochKeys = new Map<string, Set<string>>();
export const inProcessSenderIndexEpoch = new Map<string, number>();
export const subsystemWarnLastAt = new Map<string, number>();

let inProcessEpochSeq = 0;
let clientSendPruneCounter = 0;
let rateLimitBucketEvictionCount = 0;

export function nextInProcessEpoch(): number {
  inProcessEpochSeq += 1;
  return inProcessEpochSeq;
}

export function getRateLimitBucketEvictionCount(): number {
  return rateLimitBucketEvictionCount;
}

export function incrementRateLimitBucketEvictionCount(delta: number): number {
  rateLimitBucketEvictionCount += delta;
  return rateLimitBucketEvictionCount;
}

export function incrementClientSendPruneCounter(): number {
  clientSendPruneCounter += 1;
  return clientSendPruneCounter;
}

export function resetInProcessRuntimeCaches(): void {
  hostSendRateBuckets.clear();
  senderPresenceCache.clear();
  roomSenderPresenceCacheKeys.clear();
  roomInboxPendingCounts.clear();
  senderInboxPendingCounts.clear();
  roomSenderInboxCountKeys.clear();
  inProcessRoomLocks.clear();
  inProcessSenderSlotLocks.clear();
  inProcessIpRateLimitLocks.clear();
  inProcessRoomQuotaEpoch.clear();
  inProcessSenderRateEpoch.clear();
  roomSenderRateEpochKeys.clear();
  inProcessSenderIndexEpoch.clear();
  inProcessEpochSeq = 0;
  clientSendPruneCounter = 0;
}

export function resetRuntimeStateForTests(): void {
  clientPollRateBuckets.clear();
  ipLookupFailureRateBuckets.clear();
  rateLimitMapLastSweepAt.clear();
  rateLimitBucketEvictionCount = 0;
  subsystemWarnLastAt.clear();
  resetInProcessRuntimeCaches();
}

export function clearPresenceCacheForTests(): void {
  senderPresenceCache.clear();
  roomSenderPresenceCacheKeys.clear();
}

export function getRoomCacheIndexSizesForTests(): {
  presenceCacheSize: number;
  presenceRoomIndexSize: number;
  presenceIndexedKeyCount: number;
  senderRateEpochSize: number;
  senderRateRoomIndexSize: number;
  senderRateIndexedKeyCount: number;
} {
  let presenceIndexedKeyCount = 0;
  for (const roomKeys of roomSenderPresenceCacheKeys.values()) {
    presenceIndexedKeyCount += roomKeys.size;
  }
  let senderRateIndexedKeyCount = 0;
  for (const roomKeys of roomSenderRateEpochKeys.values()) {
    senderRateIndexedKeyCount += roomKeys.size;
  }
  return {
    presenceCacheSize: senderPresenceCache.size,
    presenceRoomIndexSize: roomSenderPresenceCacheKeys.size,
    presenceIndexedKeyCount,
    senderRateEpochSize: inProcessSenderRateEpoch.size,
    senderRateRoomIndexSize: roomSenderRateEpochKeys.size,
    senderRateIndexedKeyCount,
  };
}
