import {
  CombinedOrder,
  ItinerarySegment,
  SegmentTicket,
  SegmentStatus,
  OrderStatus,
  RefundReason,
  ChangeType,
} from '../types';
import { logger, getCurrentTime, generateId } from '../utils';

export interface SegmentTransition {
  from: SegmentStatus | SegmentStatus[];
  to: SegmentStatus;
  action: string;
  condition?: (segment: ItinerarySegment, order?: CombinedOrder) => boolean;
}

export interface OrderTransition {
  from: OrderStatus | OrderStatus[];
  to: OrderStatus;
  action: string;
  condition?: (order: CombinedOrder) => boolean;
}

export interface TransitionResult<T> {
  success: boolean;
  entityId: string;
  fromStatus: T;
  toStatus: T;
  action: string;
  errorMessage?: string;
  timestamp: string;
}

export class TicketStateMachine {
  private segmentTransitions: Map<string, SegmentTransition[]> = new Map();
  private orderTransitions: OrderTransition[] = [];
  private finalSegmentStates = new Set<SegmentStatus>([
    SegmentStatus.USED,
    SegmentStatus.REFUNDED,
    SegmentStatus.CANCELLED,
    SegmentStatus.LOCK_EXPIRED,
  ]);

  constructor() {
    this.defineSegmentTransitions();
    this.defineOrderTransitions();
    logger.info('票务状态机初始化完成');
  }

  private defineSegmentTransitions(): void {
    const transitions: SegmentTransition[] = [
      {
        from: SegmentStatus.PENDING,
        to: SegmentStatus.LOCKED,
        action: 'LOCK_INVENTORY',
        condition: (s) => !this.finalSegmentStates.has(s.status),
      },
      {
        from: SegmentStatus.LOCKED,
        to: SegmentStatus.LOCK_EXPIRED,
        action: 'EXPIRE_LOCK',
        condition: (s) => !!s.lock && new Date(s.lock.expiresAt).getTime() < Date.now(),
      },
      {
        from: SegmentStatus.LOCKED,
        to: SegmentStatus.PAID,
        action: 'CONFIRM_PAYMENT',
      },
      {
        from: SegmentStatus.PAID,
        to: SegmentStatus.ISSUING,
        action: 'START_ISSUING',
      },
      {
        from: SegmentStatus.ISSUING,
        to: SegmentStatus.ISSUED,
        action: 'ISSUE_SUCCESS',
      },
      {
        from: SegmentStatus.ISSUING,
        to: SegmentStatus.ISSUE_FAILED,
        action: 'ISSUE_FAILURE',
      },
      {
        from: SegmentStatus.ISSUE_FAILED,
        to: SegmentStatus.ISSUING,
        action: 'RETRY_ISSUING',
      },
      {
        from: SegmentStatus.ISSUE_FAILED,
        to: SegmentStatus.REFUNDING,
        action: 'COMPENSATE_REFUND',
      },
      {
        from: SegmentStatus.ISSUED,
        to: SegmentStatus.CHANGING,
        action: 'START_CHANGE',
        condition: (s) => new Date(s.route.departureTime).getTime() > Date.now(),
      },
      {
        from: SegmentStatus.CHANGING,
        to: SegmentStatus.CHANGED,
        action: 'CHANGE_SUCCESS',
      },
      {
        from: SegmentStatus.CHANGED,
        to: SegmentStatus.ISSUED,
        action: 'REISSUE_AFTER_CHANGE',
      },
      {
        from: SegmentStatus.ISSUED,
        to: SegmentStatus.REFUNDING,
        action: 'START_REFUND',
      },
      {
        from: SegmentStatus.REFUNDING,
        to: SegmentStatus.REFUNDED,
        action: 'REFUND_SUCCESS',
      },
      {
        from: SegmentStatus.REFUNDING,
        to: SegmentStatus.REFUND_FAILED,
        action: 'REFUND_FAILURE',
      },
      {
        from: SegmentStatus.REFUND_FAILED,
        to: SegmentStatus.REFUNDING,
        action: 'RETRY_REFUND',
      },
      {
        from: SegmentStatus.LOCKED,
        to: SegmentStatus.CANCELLED,
        action: 'CANCEL_BEFORE_PAY',
      },
      {
        from: SegmentStatus.PAID,
        to: SegmentStatus.CANCELLED,
        action: 'CANCEL_AFTER_PAY',
      },
      {
        from: SegmentStatus.ISSUED,
        to: SegmentStatus.USED,
        action: 'CHECK_IN',
        condition: (s) => new Date(s.route.departureTime).getTime() < Date.now() + 30 * 60 * 1000,
      },
      {
        from: SegmentStatus.ISSUED,
        to: SegmentStatus.DELAYED,
        action: 'MARK_DELAYED',
      },
      {
        from: SegmentStatus.DELAYED,
        to: SegmentStatus.ISSUED,
        action: 'ARRIVE_ON_TIME',
      },
      {
        from: SegmentStatus.DELAYED,
        to: SegmentStatus.CHANGING,
        action: 'CHANGE_DUE_TO_DELAY',
      },
      {
        from: SegmentStatus.DELAYED,
        to: SegmentStatus.REFUNDING,
        action: 'REFUND_DUE_TO_DELAY',
      },
    ];

    for (const t of transitions) {
      const key = Array.isArray(t.from) ? t.from.join('|') : t.from;
      if (!this.segmentTransitions.has(key)) {
        this.segmentTransitions.set(key, []);
      }
      this.segmentTransitions.get(key)!.push(t);
    }
  }

  private defineOrderTransitions(): void {
    this.orderTransitions = [
      {
        from: OrderStatus.CREATED,
        to: OrderStatus.SEGMENTS_LOCKED,
        action: 'ALL_LOCKED',
      },
      {
        from: OrderStatus.CREATED,
        to: OrderStatus.LOCK_PARTIAL_FAILED,
        action: 'PARTIAL_LOCK_FAILED',
      },
      {
        from: OrderStatus.CREATED,
        to: OrderStatus.LOCK_ALL_FAILED,
        action: 'ALL_LOCK_FAILED',
      },
      {
        from: [OrderStatus.SEGMENTS_LOCKED, OrderStatus.LOCK_PARTIAL_FAILED],
        to: OrderStatus.PAID,
        action: 'PAYMENT_CONFIRMED',
      },
      {
        from: OrderStatus.PAID,
        to: OrderStatus.ISSUING,
        action: 'START_ALL_ISSUING',
      },
      {
        from: OrderStatus.ISSUING,
        to: OrderStatus.ALL_ISSUED,
        action: 'ALL_ISSUED_SUCCESS',
        condition: (o) => o.segments.every((s) => s.status === SegmentStatus.ISSUED),
      },
      {
        from: OrderStatus.ISSUING,
        to: OrderStatus.PARTIAL_ISSUED,
        action: 'PARTIAL_ISSUED_SUCCESS',
        condition: (o) =>
          o.segments.some((s) => s.status === SegmentStatus.ISSUED) &&
          !o.segments.every((s) => s.status === SegmentStatus.ISSUED),
      },
      {
        from: [OrderStatus.ISSUING, OrderStatus.PARTIAL_ISSUED],
        to: OrderStatus.PARTIAL_ISSUE_FAILED,
        action: 'HAS_ISSUE_FAILURE',
        condition: (o) => o.segments.some((s) => s.status === SegmentStatus.ISSUE_FAILED),
      },
      {
        from: [OrderStatus.ALL_ISSUED, OrderStatus.PARTIAL_ISSUED],
        to: OrderStatus.CHANGING,
        action: 'START_CHANGE',
      },
      {
        from: OrderStatus.CHANGING,
        to: OrderStatus.CHANGED,
        action: 'CHANGE_COMPLETED',
      },
      {
        from: [
          OrderStatus.ALL_ISSUED,
          OrderStatus.PARTIAL_ISSUED,
          OrderStatus.CHANGED,
          OrderStatus.PARTIAL_ISSUE_FAILED,
        ],
        to: OrderStatus.REFUNDING,
        action: 'START_REFUND',
      },
      {
        from: OrderStatus.REFUNDING,
        to: OrderStatus.PARTIAL_REFUNDED,
        action: 'PARTIAL_REFUND_SUCCESS',
        condition: (o) =>
          o.segments.some((s) => s.status === SegmentStatus.REFUNDED) &&
          !o.segments.every((s) => s.status === SegmentStatus.REFUNDED),
      },
      {
        from: [OrderStatus.REFUNDING, OrderStatus.PARTIAL_REFUNDED],
        to: OrderStatus.ALL_REFUNDED,
        action: 'ALL_REFUND_SUCCESS',
        condition: (o) => o.segments.every((s) => s.status === SegmentStatus.REFUNDED),
      },
      {
        from: [OrderStatus.ALL_ISSUED, OrderStatus.CHANGED],
        to: OrderStatus.COMPLETED,
        action: 'ALL_USED',
        condition: (o) => o.segments.every((s) => s.status === SegmentStatus.USED),
      },
      {
        from: [
          OrderStatus.PARTIAL_ISSUED,
          OrderStatus.PARTIAL_ISSUE_FAILED,
          OrderStatus.PARTIAL_REFUNDED,
          OrderStatus.CHANGING,
        ],
        to: OrderStatus.ABNORMAL,
        action: 'MARK_ABNORMAL',
      },
    ];
  }

  canTransitionSegment(
    segment: ItinerarySegment,
    toStatus: SegmentStatus
  ): { allowed: boolean; reason?: string } {
    if (this.finalSegmentStates.has(segment.status)) {
      return { allowed: false, reason: `段 ${segment.segmentId} 已处于终态 ${segment.status}，不可变更` };
    }

    const key = segment.status;
    const transitions = this.segmentTransitions.get(key) || [];
    const match = transitions.find((t) => {
      if (Array.isArray(t.from)) {
        return t.from.includes(segment.status) && t.to === toStatus;
      }
      return t.from === segment.status && t.to === toStatus;
    });

    if (!match) {
      return { allowed: false, reason: `不允许从 ${segment.status} 转移到 ${toStatus}` };
    }

    if (match.condition && !match.condition(segment)) {
      return { allowed: false, reason: `状态转移条件不满足: ${match.action}` };
    }

    return { allowed: true };
  }

  transitionSegment(
    segment: ItinerarySegment,
    toStatus: SegmentStatus,
    remark?: string
  ): TransitionResult<SegmentStatus> {
    const result = this.canTransitionSegment(segment, toStatus);
    if (!result.allowed) {
      logger.warn(`段状态转移被拒绝: ${segment.segmentId} ${segment.status}→${toStatus}, 原因: ${result.reason}`);
      return {
        success: false,
        entityId: segment.segmentId,
        fromStatus: segment.status,
        toStatus: segment.status,
        action: '',
        errorMessage: result.reason,
        timestamp: getCurrentTime(),
      };
    }

    const fromStatus = segment.status;
    segment.status = toStatus;
    segment.statusHistory.push({
      status: toStatus,
      time: getCurrentTime(),
      remark,
    });

    logger.info(`段状态转移成功: ${segment.segmentId} ${fromStatus}→${toStatus}${remark ? ` - ${remark}` : ''}`);

    return {
      success: true,
      entityId: segment.segmentId,
      fromStatus,
      toStatus,
      action: '',
      timestamp: getCurrentTime(),
    };
  }

  canTransitionOrder(
    order: CombinedOrder,
    toStatus: OrderStatus
  ): { allowed: boolean; reason?: string } {
    const match = this.orderTransitions.find((t) => {
      if (Array.isArray(t.from)) {
        return t.from.includes(order.status) && t.to === toStatus;
      }
      return t.from === order.status && t.to === toStatus;
    });

    if (!match) {
      return { allowed: false, reason: `不允许订单从 ${order.status} 转移到 ${toStatus}` };
    }

    if (match.condition && !match.condition(order)) {
      return { allowed: false, reason: `订单状态转移条件不满足: ${match.action}` };
    }

    return { allowed: true };
  }

  transitionOrder(
    order: CombinedOrder,
    toStatus: OrderStatus,
    remark?: string
  ): TransitionResult<OrderStatus> {
    const result = this.canTransitionOrder(order, toStatus);
    if (!result.allowed) {
      logger.warn(`订单状态转移被拒绝: ${order.orderId} ${order.status}→${toStatus}, 原因: ${result.reason}`);
      return {
        success: false,
        entityId: order.orderId,
        fromStatus: order.status,
        toStatus: order.status,
        action: '',
        errorMessage: result.reason,
        timestamp: getCurrentTime(),
      };
    }

    const fromStatus = order.status;
    order.status = toStatus;
    order.statusHistory.push({
      status: toStatus,
      time: getCurrentTime(),
      remark,
    });
    order.updatedAt = getCurrentTime();

    logger.info(
      `订单状态转移成功: ${order.orderId} ${fromStatus}→${toStatus}${remark ? ` - ${remark}` : ''}`
    );

    return {
      success: true,
      entityId: order.orderId,
      fromStatus,
      toStatus,
      action: '',
      timestamp: getCurrentTime(),
    };
  }

  evaluateOrderStatus(order: CombinedOrder): OrderStatus {
    const segmentStatuses = order.segments.map((s) => s.status);
    const allIssued = segmentStatuses.every((s) => s === SegmentStatus.ISSUED);
    const anyIssued = segmentStatuses.some((s) => s === SegmentStatus.ISSUED);
    const anyFailed = segmentStatuses.some((s) => s === SegmentStatus.ISSUE_FAILED);
    const allRefunded = segmentStatuses.every((s) => s === SegmentStatus.REFUNDED);
    const anyRefunded = segmentStatuses.some((s) => s === SegmentStatus.REFUNDED);
    const allUsed = segmentStatuses.every((s) => s === SegmentStatus.USED);
    const anyChanging = segmentStatuses.some((s) => s === SegmentStatus.CHANGING);

    if (allUsed) return OrderStatus.COMPLETED;
    if (allRefunded) return OrderStatus.ALL_REFUNDED;
    if (anyRefunded && !allRefunded) return OrderStatus.PARTIAL_REFUNDED;
    if (anyChanging) return OrderStatus.CHANGING;
    if (allIssued) return OrderStatus.ALL_ISSUED;
    if (anyIssued && anyFailed) return OrderStatus.PARTIAL_ISSUE_FAILED;
    if (anyIssued && !allIssued) return OrderStatus.PARTIAL_ISSUED;
    if (anyFailed) return OrderStatus.PARTIAL_ISSUE_FAILED;
    if (segmentStatuses.every((s) => s === SegmentStatus.ISSUING)) return OrderStatus.ISSUING;

    return order.status;
  }

  getSegmentStatusFlow(status: SegmentStatus): SegmentStatus[] {
    const flows: Partial<Record<SegmentStatus, SegmentStatus[]>> = {
      [SegmentStatus.PENDING]: [SegmentStatus.LOCKED, SegmentStatus.CANCELLED],
      [SegmentStatus.LOCKED]: [SegmentStatus.PAID, SegmentStatus.LOCK_EXPIRED, SegmentStatus.CANCELLED],
      [SegmentStatus.PAID]: [SegmentStatus.ISSUING, SegmentStatus.CANCELLED],
      [SegmentStatus.ISSUING]: [SegmentStatus.ISSUED, SegmentStatus.ISSUE_FAILED],
      [SegmentStatus.ISSUED]: [SegmentStatus.USED, SegmentStatus.CHANGING, SegmentStatus.REFUNDING, SegmentStatus.DELAYED],
      [SegmentStatus.ISSUE_FAILED]: [SegmentStatus.ISSUING, SegmentStatus.REFUNDING],
      [SegmentStatus.CHANGING]: [SegmentStatus.CHANGED],
      [SegmentStatus.CHANGED]: [SegmentStatus.ISSUED],
      [SegmentStatus.REFUNDING]: [SegmentStatus.REFUNDED, SegmentStatus.REFUND_FAILED],
      [SegmentStatus.DELAYED]: [SegmentStatus.ISSUED, SegmentStatus.CHANGING, SegmentStatus.REFUNDING],
    };
    return flows[status] || [];
  }

  getOrderStatusFlow(status: OrderStatus): OrderStatus[] {
    const flows: Partial<Record<OrderStatus, OrderStatus[]>> = {
      [OrderStatus.CREATED]: [OrderStatus.SEGMENTS_LOCKED, OrderStatus.LOCK_PARTIAL_FAILED, OrderStatus.LOCK_ALL_FAILED],
      [OrderStatus.SEGMENTS_LOCKED]: [OrderStatus.PAID],
      [OrderStatus.PAID]: [OrderStatus.ISSUING],
      [OrderStatus.ISSUING]: [OrderStatus.ALL_ISSUED, OrderStatus.PARTIAL_ISSUED, OrderStatus.PARTIAL_ISSUE_FAILED],
      [OrderStatus.ALL_ISSUED]: [OrderStatus.CHANGING, OrderStatus.REFUNDING, OrderStatus.COMPLETED, OrderStatus.ABNORMAL],
      [OrderStatus.PARTIAL_ISSUED]: [OrderStatus.CHANGING, OrderStatus.REFUNDING, OrderStatus.ABNORMAL],
      [OrderStatus.CHANGING]: [OrderStatus.CHANGED],
      [OrderStatus.CHANGED]: [OrderStatus.REFUNDING, OrderStatus.COMPLETED, OrderStatus.ABNORMAL],
      [OrderStatus.REFUNDING]: [OrderStatus.PARTIAL_REFUNDED, OrderStatus.ALL_REFUNDED],
    };
    return flows[status] || [];
  }

  isSegmentFinal(status: SegmentStatus): boolean {
    return this.finalSegmentStates.has(status);
  }

  isOrderFinal(status: OrderStatus): boolean {
    return [
      OrderStatus.COMPLETED,
      OrderStatus.ALL_REFUNDED,
      OrderStatus.LOCK_ALL_FAILED,
      OrderStatus.ABNORMAL,
    ].includes(status);
  }

  getStatusChinese(status: SegmentStatus | OrderStatus): string {
    const segmentMap: Record<SegmentStatus, string> = {
      [SegmentStatus.PENDING]: '待处理',
      [SegmentStatus.LOCKED]: '已锁定',
      [SegmentStatus.LOCK_EXPIRED]: '锁定过期',
      [SegmentStatus.PAID]: '已支付',
      [SegmentStatus.ISSUING]: '出票中',
      [SegmentStatus.ISSUED]: '已出票',
      [SegmentStatus.ISSUE_FAILED]: '出票失败',
      [SegmentStatus.CHANGING]: '改签中',
      [SegmentStatus.CHANGED]: '已改签',
      [SegmentStatus.REFUNDING]: '退票中',
      [SegmentStatus.REFUNDED]: '已退票',
      [SegmentStatus.REFUND_FAILED]: '退票失败',
      [SegmentStatus.CANCELLED]: '已取消',
      [SegmentStatus.USED]: '已使用',
      [SegmentStatus.DELAYED]: '晚点',
    };

    const orderMap: Record<OrderStatus, string> = {
      [OrderStatus.CREATED]: '已创建',
      [OrderStatus.SEGMENTS_LOCKED]: '全段锁定',
      [OrderStatus.LOCK_PARTIAL_FAILED]: '部分锁定失败',
      [OrderStatus.LOCK_ALL_FAILED]: '全部锁定失败',
      [OrderStatus.PAID]: '已支付',
      [OrderStatus.ISSUING]: '出票中',
      [OrderStatus.PARTIAL_ISSUED]: '部分出票',
      [OrderStatus.ALL_ISSUED]: '全部出票',
      [OrderStatus.PARTIAL_ISSUE_FAILED]: '部分出票失败',
      [OrderStatus.CHANGING]: '改签中',
      [OrderStatus.CHANGED]: '已改签',
      [OrderStatus.REFUNDING]: '退票中',
      [OrderStatus.PARTIAL_REFUNDED]: '部分退票',
      [OrderStatus.ALL_REFUNDED]: '全部退票',
      [OrderStatus.COMPLETED]: '已完成',
      [OrderStatus.ABNORMAL]: '异常',
    };

    return (segmentMap as any)[status] || (orderMap as any)[status] || status;
  }
}

export const ticketStateMachine = new TicketStateMachine();
