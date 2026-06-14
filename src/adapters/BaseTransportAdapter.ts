import {
  TransportType,
  InventoryItem,
  SegmentRoute,
  IssueResult,
  RefundResult,
  ChangeResult,
  CheckInResult,
  Passenger,
  Location,
  SeatClass,
  CabinClass,
  QueryRoutesParams,
} from '../types';
import { generateId, getCurrentTime, randomInt, sleep } from '../utils';

export interface LockInventoryParams {
  routeId: string;
  classCode: string;
  quantity: number;
  orderId: string;
  ttlSeconds: number;
}

export interface LockInventoryResult {
  success: boolean;
  operatorLockRef?: string;
  lockedAt?: string;
  expiresAt?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface ReleaseInventoryParams {
  routeId: string;
  classCode: string;
  quantity: number;
  operatorLockRef?: string;
}

export interface IssueTicketParams {
  idempotencyKey: string;
  routeId: string;
  classCode: string;
  passenger: Passenger;
  orderId: string;
  segmentId: string;
  ticketId: string;
  operatorLockRef?: string;
}

export interface RefundTicketParams {
  ticketId: string;
  operatorTicketNo?: string;
  refundReason: string;
  refundAmount: number;
}

export interface ChangeTicketParams {
  ticketId: string;
  operatorTicketNo?: string;
  originalRouteId: string;
  newRouteId: string;
  newClassCode: string;
  passenger: Passenger;
}

export interface CheckInParams {
  ticketId: string;
  operatorTicketNo?: string;
  passengerId: string;
}

export interface QueryInventoryParams {
  routeId?: string;
  transportType?: TransportType;
  departureCode?: string;
  arrivalCode?: string;
  date?: string;
}

export interface ITransportAdapter {
  readonly adapterType: TransportType;
  readonly operatorCode: string;
  readonly operatorName: string;
  readonly commissionRate: number;

  queryRoutes(params: QueryRoutesParams): Promise<SegmentRoute[]>;
  queryInventory(params: QueryInventoryParams): Promise<InventoryItem[]>;
  lockInventory(params: LockInventoryParams): Promise<LockInventoryResult>;
  releaseInventory(params: ReleaseInventoryParams): Promise<boolean>;
  issueTicket(params: IssueTicketParams): Promise<IssueResult>;
  refundTicket(params: RefundTicketParams): Promise<RefundResult>;
  changeTicket(params: ChangeTicketParams): Promise<ChangeResult>;
  checkIn(params: CheckInParams): Promise<CheckInResult>;
  queryRouteById(routeId: string): Promise<SegmentRoute | null>;
  queryRouteByIdSync(routeId: string): SegmentRoute | null;
  healthCheck(): Promise<boolean>;
}

export abstract class BaseTransportAdapter implements ITransportAdapter {
  abstract readonly adapterType: TransportType;
  abstract readonly operatorCode: string;
  abstract readonly operatorName: string;
  abstract readonly commissionRate: number;

  protected routes: SegmentRoute[] = [];
  protected inventory: Map<string, InventoryItem[]> = new Map();
  protected activeLocks: Map<string, { quantity: number; expiresAt: number }> = new Map();
  protected issuedTickets: Map<string, { operatorTicketNo: string; seatNo: string }> = new Map();

  private cleanupTimer: NodeJS.Timeout;

  constructor() {
    this.initInventory();
    this.cleanupTimer = setInterval(() => this.cleanupExpiredLocks(), 5000);
  }

  protected abstract initInventory(): void;

  protected cleanupExpiredLocks(): void {
    const now = Date.now();
    for (const [lockKey, lock] of this.activeLocks.entries()) {
      if (lock.expiresAt < now) {
        const [routeId, classCode] = lockKey.split('::');
        const items = this.inventory.get(routeId) || [];
        const item = items.find((i) => i.classCode === classCode);
        if (item) {
          item.lockedQuota = Math.max(0, item.lockedQuota - lock.quantity);
          item.availableQuota = Math.min(item.totalQuota, item.availableQuota + lock.quantity);
          item.lastUpdated = getCurrentTime();
        }
        this.activeLocks.delete(lockKey);
      }
    }
  }

  async queryRoutes(params: QueryRoutesParams): Promise<SegmentRoute[]> {
    const datePrefix = params.date.slice(0, 10);
    return this.routes.filter((r) => {
      const matchType = r.transportType === params.transportType;
      const matchDep = r.departure.code === params.departureCode;
      const matchArr = r.arrival.code === params.arrivalCode;
      const matchDate = r.departureTime.slice(0, 10) === datePrefix;
      return matchType && matchDep && matchArr && matchDate;
    });
  }

  async queryInventory(params: QueryInventoryParams): Promise<InventoryItem[]> {
    if (params.routeId) {
      return this.inventory.get(params.routeId) || [];
    }
    const results: InventoryItem[] = [];
    for (const [routeId, items] of this.inventory.entries()) {
      const route = this.routes.find((r) => r.routeId === routeId);
      if (route) {
        if (params.transportType && route.transportType !== params.transportType) continue;
        if (params.departureCode && route.departure.code !== params.departureCode) continue;
        if (params.arrivalCode && route.arrival.code !== params.arrivalCode) continue;
        if (params.date && route.departureTime.slice(0, 10) !== params.date.slice(0, 10)) continue;
        results.push(...items);
      }
    }
    return results;
  }

  async lockInventory(params: LockInventoryParams): Promise<LockInventoryResult> {
    const items = this.inventory.get(params.routeId);
    if (!items) {
      return { success: false, errorCode: 'ROUTE_NOT_FOUND', errorMessage: '车次不存在' };
    }
    const item = items.find((i) => i.classCode === params.classCode);
    if (!item) {
      return { success: false, errorCode: 'CLASS_NOT_FOUND', errorMessage: '舱位/座席等级不存在' };
    }
    if (item.availableQuota < params.quantity) {
      return { success: false, errorCode: 'INSUFFICIENT_QUOTA', errorMessage: '库存不足' };
    }

    item.availableQuota -= params.quantity;
    item.lockedQuota += params.quantity;
    item.lastUpdated = getCurrentTime();

    const operatorLockRef = generateId('LOCK');
    const lockKey = `${params.routeId}::${params.classCode}::${operatorLockRef}`;
    this.activeLocks.set(lockKey, {
      quantity: params.quantity,
      expiresAt: Date.now() + params.ttlSeconds * 1000,
    });

    return {
      success: true,
      operatorLockRef,
      lockedAt: getCurrentTime(),
      expiresAt: new Date(Date.now() + params.ttlSeconds * 1000).toISOString(),
    };
  }

  async releaseInventory(params: ReleaseInventoryParams): Promise<boolean> {
    const items = this.inventory.get(params.routeId);
    if (!items) return false;
    const item = items.find((i) => i.classCode === params.classCode);
    if (!item) return false;

    let actualReleaseQty = params.quantity;

    if (params.operatorLockRef) {
      const lockKey = `${params.routeId}::${params.classCode}::${params.operatorLockRef}`;
      const lock = this.activeLocks.get(lockKey);
      if (lock) {
        actualReleaseQty = lock.quantity;
        this.activeLocks.delete(lockKey);
      }
    }

    item.lockedQuota = Math.max(0, item.lockedQuota - actualReleaseQty);
    item.availableQuota = Math.min(item.totalQuota, item.availableQuota + actualReleaseQty);
    item.lastUpdated = getCurrentTime();
    return true;
  }

  async issueTicket(params: IssueTicketParams): Promise<IssueResult> {
    if (this.issuedTickets.has(params.idempotencyKey)) {
      const existing = this.issuedTickets.get(params.idempotencyKey)!;
      return {
        success: true,
        ticketId: params.ticketId,
        operatorTicketNo: existing.operatorTicketNo,
        seatNo: existing.seatNo,
        idempotent: true,
        issuedAt: getCurrentTime(),
      };
    }

    await sleep(randomInt(100, 500));

    const prefixMap: Record<TransportType, string> = {
      [TransportType.TRAIN]: 'T',
      [TransportType.BUS]: 'B',
      [TransportType.FERRY]: 'F',
      [TransportType.SCENIC]: 'S',
    };
    const operatorTicketNo = `${prefixMap[this.adapterType]}${generateId('')}${randomInt(100, 999)}`;

    let seatNo: string;
    if (this.adapterType === TransportType.SCENIC) {
      seatNo = `ENT-${randomInt(1, 20)}`;
    } else if (this.adapterType === TransportType.FERRY) {
      seatNo = `${String.fromCharCode(65 + randomInt(0, 5))}${randomInt(1, 30)}`;
    } else {
      seatNo = `${randomInt(1, 15)}车${String.fromCharCode(65 + randomInt(0, 4))}${randomInt(1, 20)}`;
    }

    this.issuedTickets.set(params.idempotencyKey, { operatorTicketNo, seatNo });

    return {
      success: true,
      ticketId: params.ticketId,
      operatorTicketNo,
      seatNo,
      idempotent: false,
      issuedAt: getCurrentTime(),
    };
  }

  async refundTicket(params: RefundTicketParams): Promise<RefundResult> {
    await sleep(randomInt(50, 300));
    const refundFeeRate = 0.1;
    const refundFee = Math.round(params.refundAmount * refundFeeRate * 100) / 100;
    const actualRefund = params.refundAmount - refundFee;

    return {
      success: true,
      refundAmount: actualRefund,
      refundFee,
      operatorRefundNo: generateId('REF'),
      refundedAt: getCurrentTime(),
    };
  }

  async changeTicket(params: ChangeTicketParams): Promise<ChangeResult> {
    await sleep(randomInt(100, 400));
    const changeFee = 20;
    return {
      success: true,
      changeId: generateId('CHG'),
      originalRouteId: params.originalRouteId,
      newRouteId: params.newRouteId,
      priceDifference: 0,
      changeFee,
      operatorChangeNo: generateId('CHGOP'),
      newSeatNo: `${randomInt(1, 15)}车${String.fromCharCode(65 + randomInt(0, 4))}${randomInt(1, 20)}`,
      changedAt: getCurrentTime(),
    };
  }

  async checkIn(params: CheckInParams): Promise<CheckInResult> {
    await sleep(randomInt(20, 100));
    return {
      success: true,
      ticketId: params.ticketId,
      checkedInAt: getCurrentTime(),
      gateNo: `G${randomInt(1, 20)}`,
    };
  }

  async queryRouteById(routeId: string): Promise<SegmentRoute | null> {
    return this.routes.find((r) => r.routeId === routeId) || null;
  }

  queryRouteByIdSync(routeId: string): SegmentRoute | null {
    return this.routes.find((r) => r.routeId === routeId) || null;
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  destroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
  }
}
