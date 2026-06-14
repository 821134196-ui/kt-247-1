import { adapterRegistry } from '../adapters/AdapterRegistry';
import {
  ItinerarySegment,
  SegmentLock,
  SegmentStatus,
  TransportType,
  CombinedOrder,
} from '../types';
import {
  generateId,
  getCurrentTime,
  isExpired,
  logger,
  createInMemoryMutex,
  SimpleMutex,
  sleep,
} from '../utils';

export interface LockSegmentsRequest {
  orderId: string;
  segments: ItinerarySegment[];
  ttlSeconds?: number;
}

export interface LockSegmentResult {
  segmentId: string;
  routeId: string;
  success: boolean;
  lock?: SegmentLock;
  errorCode?: string;
  errorMessage?: string;
}

export interface LockAllSegmentsResult {
  orderId: string;
  allSuccess: boolean;
  partialSuccess: boolean;
  results: LockSegmentResult[];
  rollbackPerformed: boolean;
  lockedAt: string;
  expiresAt?: string;
}

export interface ConfirmLocksRequest {
  orderId: string;
  segmentIds: string[];
}

export class InventoryLockService {
  private readonly DEFAULT_TTL_SECONDS = 15 * 60;
  private locks: Map<string, SegmentLock> = new Map();
  private locksByOrder: Map<string, string[]> = new Map();
  private mutex: SimpleMutex;
  private cleanupTimer: NodeJS.Timeout;

  constructor() {
    this.mutex = createInMemoryMutex();
    this.cleanupTimer = setInterval(() => this.cleanupExpiredLocks(), 10000);
    logger.info('库存锁定服务已启动，过期锁清理间隔: 10秒');
  }

  async lockAllSegments(request: LockSegmentsRequest): Promise<LockAllSegmentsResult> {
    const ttl = request.ttlSeconds || this.DEFAULT_TTL_SECONDS;
    const results: LockSegmentResult[] = [];
    const orderLockKey = `ORDER_LOCK::${request.orderId}`;

    const gotLock = await this.mutex.lock(orderLockKey, ttl * 1000);
    if (!gotLock) {
      throw new Error(`订单 ${request.orderId} 正在处理库存锁定，请稍后重试`);
    }

    try {
      logger.info(`开始为订单 ${request.orderId} 锁定 ${request.segments.length} 段库存，TTL: ${ttl}秒`);

      for (const segment of request.segments) {
        const result = await this.lockSingleSegment(
          request.orderId,
          segment,
          ttl
        );
        results.push(result);

        if (!result.success) {
          logger.warn(
            `段 ${segment.segmentId} 锁定失败，开始回滚已锁定的 ${results.filter((r) => r.success).length} 段`
          );
          const successfulResults = results.filter((r) => r.success);
          for (const succResult of successfulResults) {
            if (succResult.lock) {
              await this.releaseSingleLock(succResult.lock, 'ROLLBACK_ON_LOCK_FAILURE');
            }
          }
          break;
        }
      }

      const successCount = results.filter((r) => r.success).length;
      const allSuccess = successCount === request.segments.length && request.segments.length > 0;
      const partialSuccess = successCount > 0 && successCount < request.segments.length;
      const rollbackPerformed = !allSuccess && successCount > 0;

      if (allSuccess) {
        this.locksByOrder.set(request.orderId, results.map((r) => r.lock!.lockId));
        logger.info(`订单 ${request.orderId} 全部 ${successCount} 段锁定成功`);
      } else {
        logger.warn(
          `订单 ${request.orderId} 锁定完成，成功: ${successCount}/${request.segments.length}，回滚: ${rollbackPerformed}`
        );
      }

      const firstSuccess = results.find((r) => r.lock);
      return {
        orderId: request.orderId,
        allSuccess,
        partialSuccess,
        results,
        rollbackPerformed,
        lockedAt: getCurrentTime(),
        expiresAt: firstSuccess?.lock?.expiresAt,
      };
    } finally {
      await this.mutex.unlock(orderLockKey);
    }
  }

  private async lockSingleSegment(
    orderId: string,
    segment: ItinerarySegment,
    ttlSeconds: number
  ): Promise<LockSegmentResult> {
    const adapter = adapterRegistry.getAdapterByRoute(segment.route.routeId);
    if (!adapter) {
      return {
        segmentId: segment.segmentId,
        routeId: segment.route.routeId,
        success: false,
        errorCode: 'ADAPTER_NOT_FOUND',
        errorMessage: `未找到承运方适配器(routeId=${segment.route.routeId}, op=${segment.route.operatorCode})`,
      };
    }

    const inventory = await adapter.queryInventory({ routeId: segment.route.routeId });
    const classInv = inventory.find((i) => i.classCode === segment.classCode);

    if (!classInv) {
      return {
        segmentId: segment.segmentId,
        routeId: segment.route.routeId,
        success: false,
        errorCode: 'CLASS_NOT_FOUND',
        errorMessage: `舱位/座席等级不存在: ${segment.classCode}`,
      };
    }

    const passengerCount = segment.passengers.length || 1;

    if (classInv.availableQuota < passengerCount) {
      return {
        segmentId: segment.segmentId,
        routeId: segment.route.routeId,
        success: false,
        errorCode: 'INSUFFICIENT_QUOTA',
        errorMessage: `库存不足，需要: ${passengerCount}，可用: ${classInv.availableQuota}`,
      };
    }

    const inventoryLockKey = `INV_LOCK::${segment.route.routeId}::${segment.classCode}`;
    const gotInvLock = await this.mutex.lock(inventoryLockKey, 5000);
    if (!gotInvLock) {
      return {
        segmentId: segment.segmentId,
        routeId: segment.route.routeId,
        success: false,
        errorCode: 'CONCURRENT_LOCK_CONFLICT',
        errorMessage: '并发锁定冲突，请稍后重试',
      };
    }

    try {
      const lockResult = await adapter.lockInventory({
        routeId: segment.route.routeId,
        classCode: segment.classCode,
        quantity: passengerCount,
        orderId,
        ttlSeconds,
      });

      if (!lockResult.success) {
        return {
          segmentId: segment.segmentId,
          routeId: segment.route.routeId,
          success: false,
          errorCode: lockResult.errorCode || 'LOCK_FAILED',
          errorMessage: lockResult.errorMessage || '锁定失败',
        };
      }

      const lockId = generateId('LOCK');
      const lock: SegmentLock = {
        lockId,
        orderId,
        segmentId: segment.segmentId,
        routeId: segment.route.routeId,
        transportType: segment.route.transportType,
        classCode: segment.classCode,
        quantity: passengerCount,
        lockedAt: getCurrentTime(),
        expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
        status: 'ACTIVE',
        operatorCode: segment.route.operatorCode,
        operatorLockRef: lockResult.operatorLockRef,
      };

      this.locks.set(lockId, lock);
      segment.status = SegmentStatus.LOCKED;
      segment.lock = lock;
      segment.statusHistory.push({
        status: SegmentStatus.LOCKED,
        time: getCurrentTime(),
        remark: `库存锁定成功，锁定号: ${lockId}，过期时间: ${lock.expiresAt}`,
      });

      logger.debug(
        `段 ${segment.segmentId} 库存锁定成功，lockId: ${lockId}，承运方锁定号: ${lockResult.operatorLockRef}`
      );

      return {
        segmentId: segment.segmentId,
        routeId: segment.route.routeId,
        success: true,
        lock,
      };
    } finally {
      await this.mutex.unlock(inventoryLockKey);
    }
  }

  async releaseLocksByOrder(orderId: string, reason = 'ORDER_CANCEL'): Promise<boolean> {
    const lockIds = this.locksByOrder.get(orderId);
    if (!lockIds || lockIds.length === 0) {
      logger.warn(`订单 ${orderId} 没有找到关联的锁定记录`);
      return false;
    }

    logger.info(`开始释放订单 ${orderId} 的 ${lockIds.length} 个锁定，原因: ${reason}`);
    let allReleased = true;

    for (const lockId of lockIds) {
      const lock = this.locks.get(lockId);
      if (lock) {
        const released = await this.releaseSingleLock(lock, reason);
        if (!released) allReleased = false;
      }
    }

    this.locksByOrder.delete(orderId);
    logger.info(`订单 ${orderId} 锁定释放完成，全部成功: ${allReleased}`);
    return allReleased;
  }

  private async releaseSingleLock(lock: SegmentLock, reason: string): Promise<boolean> {
    const adapter = adapterRegistry.getAdapterByOperatorCode(lock.operatorCode);
    if (!adapter) {
      logger.error(`释放锁定失败: 未找到承运方适配器 ${lock.operatorCode}`);
      return false;
    }

    const released = await adapter.releaseInventory({
      routeId: lock.routeId,
      classCode: lock.classCode,
      quantity: lock.quantity,
      operatorLockRef: lock.operatorLockRef,
    });

    if (released) {
      lock.status = 'RELEASED';
      this.locks.set(lock.lockId, lock);
      logger.debug(
        `锁定 ${lock.lockId} 已释放 (段: ${lock.segmentId})，原因: ${reason}`
      );
    } else {
      logger.warn(`锁定 ${lock.lockId} 释放可能失败 (段: ${lock.segmentId})`);
    }

    return released;
  }

  async confirmLocksForOrder(orderId: string): Promise<boolean> {
    const lockIds = this.locksByOrder.get(orderId);
    if (!lockIds) {
      logger.warn(`确认锁定失败: 订单 ${orderId} 无锁定记录`);
      return false;
    }

    for (const lockId of lockIds) {
      const lock = this.locks.get(lockId);
      if (lock) {
        lock.status = 'CONFIRMED';
        this.locks.set(lockId, lock);
      }
    }

    logger.info(`订单 ${orderId} 的 ${lockIds.length} 个锁定已确认（支付后转为占用）`);
    return true;
  }

  extendLock(lockId: string, extraSeconds: number): boolean {
    const lock = this.locks.get(lockId);
    if (!lock || lock.status !== 'ACTIVE') return false;

    const currentExpiresAt = new Date(lock.expiresAt).getTime();
    const newExpiresAt = Math.max(currentExpiresAt, Date.now() + extraSeconds * 1000);
    lock.expiresAt = new Date(newExpiresAt).toISOString();
    this.locks.set(lockId, lock);
    logger.info(`锁定 ${lockId} 已续期至 ${lock.expiresAt}`);
    return true;
  }

  getLockById(lockId: string): SegmentLock | null {
    return this.locks.get(lockId) || null;
  }

  getLocksByOrder(orderId: string): SegmentLock[] {
    const lockIds = this.locksByOrder.get(orderId) || [];
    return lockIds.map((id) => this.locks.get(id)!).filter(Boolean);
  }

  isLockExpired(lock: SegmentLock): boolean {
    return isExpired(lock.expiresAt);
  }

  private cleanupExpiredLocks(): void {
    const now = Date.now();
    let expiredCount = 0;
    let releasedCount = 0;

    for (const [lockId, lock] of this.locks.entries()) {
      if (lock.status === 'ACTIVE' && new Date(lock.expiresAt).getTime() < now) {
        expiredCount++;
        lock.status = 'EXPIRED';
        this.locks.set(lockId, lock);

        const adapter = adapterRegistry.getAdapterByOperatorCode(lock.operatorCode);
        if (adapter) {
          adapter
            .releaseInventory({
              routeId: lock.routeId,
              classCode: lock.classCode,
              quantity: lock.quantity,
              operatorLockRef: lock.operatorLockRef,
            })
            .then((ok) => {
              if (ok) releasedCount++;
            })
            .catch((e) => logger.error(`释放过期锁异常: ${e.message}`));
        }
      }
    }

    if (expiredCount > 0) {
      logger.info(
        `库存锁定清理完成，过期: ${expiredCount} 个，已通知承运方释放: ${releasedCount} 个`
      );
    }
  }

  async forceCleanupAllExpired(): Promise<number> {
    let count = 0;
    const now = Date.now();

    for (const [lockId, lock] of this.locks.entries()) {
      if (lock.status === 'ACTIVE' && new Date(lock.expiresAt).getTime() < now) {
        await this.releaseSingleLock(lock, 'FORCED_CLEANUP_EXPIRED');
        lock.status = 'EXPIRED';
        this.locks.set(lockId, lock);
        count++;
      }
    }

    for (const [orderId, lockIds] of this.locksByOrder.entries()) {
      const orderLocks = lockIds
        .map((id) => this.locks.get(id))
        .filter((l) => l && l.status !== 'ACTIVE');
      if (orderLocks.length === lockIds.length) {
        this.locksByOrder.delete(orderId);
      }
    }

    logger.info(`强制清理过期锁完成，共处理 ${count} 个`);
    return count;
  }

  getLockStats(): {
    total: number;
    active: number;
    expired: number;
    released: number;
    confirmed: number;
  } {
    let active = 0;
    let expired = 0;
    let released = 0;
    let confirmed = 0;

    for (const lock of this.locks.values()) {
      switch (lock.status) {
        case 'ACTIVE':
          active++;
          break;
        case 'EXPIRED':
          expired++;
          break;
        case 'RELEASED':
          released++;
          break;
        case 'CONFIRMED':
          confirmed++;
          break;
      }
    }

    return {
      total: this.locks.size,
      active,
      expired,
      released,
      confirmed,
    };
  }

  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    logger.info('库存锁定服务已销毁');
  }
}

export const inventoryLockService = new InventoryLockService();
