import { adapterRegistry } from '../adapters/AdapterRegistry';
import {
  CombinedOrder,
  ItinerarySegment,
  SegmentTicket,
  SegmentStatus,
  OrderStatus,
  RefundReason,
  ChangeType,
  SegmentRoute,
  ReconnectionSuggestion,
  TransportType,
  ChangeResult,
  RefundResult,
  Passenger,
} from '../types';
import {
  generateId,
  getCurrentTime,
  logger,
  diffMinutes,
  addMinutes,
  withRetry,
  sleep,
  createInMemoryMutex,
  SimpleMutex,
} from '../utils';
import { ticketStateMachine } from './TicketStateMachine';
import { pricingEngine } from './PricingEngine';
import { inventoryLockService } from './InventoryLockService';
import { settlementService } from './SettlementService';
import { itineraryPlanner } from './ItineraryPlanner';

export interface RefundSegmentRequest {
  orderId: string;
  segmentId: string;
  ticketIds?: string[];
  refundReason: RefundReason;
  remark?: string;
}

export interface ChangeSegmentRequest {
  orderId: string;
  segmentId: string;
  newRouteId: string;
  newClassCode: string;
  changeType: ChangeType;
  remark?: string;
}

export interface RefundOrderResult {
  orderId: string;
  totalRefundAmount: number;
  totalRefundFee: number;
  segmentResults: Array<{
    segmentId: string;
    success: boolean;
    refundAmount: number;
    refundFee: number;
    reason?: string;
  }>;
  refundedAt: string;
}

export interface ReconnectionRequest {
  orderId: string;
  delayedSegmentId: string;
  delayMinutes?: number;
}

export class ChangeRefundService {
  private mutex: SimpleMutex;

  constructor() {
    this.mutex = createInMemoryMutex();
    logger.info('改签退票服务已启动');
  }

  async refundSegment(
    order: CombinedOrder,
    request: RefundSegmentRequest
  ): Promise<{ success: boolean; refundAmount: number; refundFee: number; errorMessage?: string }> {
    const lockKey = `REFUND::${order.orderId}::${request.segmentId}`;
    const gotLock = await this.mutex.lock(lockKey, 30000);
    if (!gotLock) {
      return { success: false, refundAmount: 0, refundFee: 0, errorMessage: '正在处理退票，请稍候' };
    }

    try {
      const segment = order.segments.find((s) => s.segmentId === request.segmentId);
      if (!segment) {
        return { success: false, refundAmount: 0, refundFee: 0, errorMessage: '未找到行程段' };
      }

      const canRefund = ticketStateMachine.canTransitionSegment(segment, SegmentStatus.REFUNDING);
      if (!canRefund.allowed) {
        return { success: false, refundAmount: 0, refundFee: 0, errorMessage: canRefund.reason };
      }

      const now = Date.now();
      const depTime = new Date(segment.route.departureTime).getTime();
      const hoursBeforeDeparture = (depTime - now) / (60 * 60 * 1000);

      const refundCalc = pricingEngine.calculateRefund(
        segment,
        request.refundReason,
        Math.max(0, hoursBeforeDeparture)
      );

      ticketStateMachine.transitionSegment(segment, SegmentStatus.REFUNDING, `退票申请: ${request.refundReason}`);

      const ticketsToRefund = request.ticketIds
        ? segment.tickets.filter((t) => request.ticketIds!.includes(t.ticketId))
        : segment.tickets;

      let totalRefund = 0;
      let totalFee = 0;
      const adapter = adapterRegistry.getAdapterByOperatorCode(segment.route.operatorCode);

      for (const ticket of ticketsToRefund) {
        if (adapter) {
          try {
            const perTicketAmount = refundCalc.refundAmount / Math.max(ticketsToRefund.length, 1);
            const perTicketFee = refundCalc.refundFee / Math.max(ticketsToRefund.length, 1);

            await withRetry(
              async () => {
                const result: RefundResult = await adapter.refundTicket({
                  ticketId: ticket.ticketId,
                  operatorTicketNo: ticket.operatorTicketNo,
                  refundReason: request.refundReason,
                  refundAmount: perTicketAmount,
                });
                if (!result.success) {
                  throw new Error(result.errorMessage || '承运方退票失败');
                }
                return result;
              },
              3,
              2000
            );

            ticket.status = SegmentStatus.REFUNDED;
            ticket.refundedAt = getCurrentTime();

            settlementService.handleTicketRefund(ticket, perTicketAmount);
            totalRefund += perTicketAmount;
            totalFee += perTicketFee;
          } catch (e: any) {
            ticket.status = SegmentStatus.REFUND_FAILED;
            logger.error(`票 ${ticket.ticketId} 退票失败: ${e.message}`);
            ticketStateMachine.transitionSegment(segment, SegmentStatus.REFUND_FAILED, e.message);
            return {
              success: false,
              refundAmount: 0,
              refundFee: 0,
              errorMessage: `退票失败: ${e.message}`,
            };
          }
        }
      }

      const allRefunded = segment.tickets.every((t) => t.status === SegmentStatus.REFUNDED);
      if (allRefunded) {
        ticketStateMachine.transitionSegment(
          segment,
          SegmentStatus.REFUNDED,
          `退票完成，退款: ¥${totalRefund.toFixed(2)}，手续费: ¥${totalFee.toFixed(2)}`
        );

        segment.refundInfo = {
          refundAmount: Math.round(totalRefund * 100) / 100,
          refundFee: Math.round(totalFee * 100) / 100,
          refundReason: request.refundReason,
          refundedAt: getCurrentTime(),
        };
      }

      const newOrderStatus = ticketStateMachine.evaluateOrderStatus(order);
      if (newOrderStatus !== order.status) {
        ticketStateMachine.transitionOrder(order, newOrderStatus, '行程段退票后状态变更');
      }

      logger.info(
        `段 ${segment.segmentId} 退票成功，退款: ¥${totalRefund.toFixed(2)}，手续费: ¥${totalFee.toFixed(2)}，原因: ${request.refundReason}`
      );

      return {
        success: true,
        refundAmount: Math.round(totalRefund * 100) / 100,
        refundFee: Math.round(totalFee * 100) / 100,
      };
    } finally {
      await this.mutex.unlock(lockKey);
    }
  }

  async refundEntireOrder(
    order: CombinedOrder,
    refundReason: RefundReason = RefundReason.USER_INITIATED
  ): Promise<RefundOrderResult> {
    logger.info(`开始整单退票: ${order.orderId}，原因: ${refundReason}`);

    const canRefund = ticketStateMachine.canTransitionOrder(order, OrderStatus.REFUNDING);
    if (!canRefund.allowed && order.status !== OrderStatus.REFUNDING) {
      return {
        orderId: order.orderId,
        totalRefundAmount: 0,
        totalRefundFee: 0,
        segmentResults: [],
        refundedAt: getCurrentTime(),
      };
    }

    ticketStateMachine.transitionOrder(order, OrderStatus.REFUNDING, `整单退票申请: ${refundReason}`);

    const segmentResults: RefundOrderResult['segmentResults'] = [];
    let totalRefund = 0;
    let totalFee = 0;

    const sortedSegments = [...order.segments].sort((a, b) => b.segmentIndex - a.segmentIndex);

    for (const segment of sortedSegments) {
      const result = await this.refundSegment(order, {
        orderId: order.orderId,
        segmentId: segment.segmentId,
        refundReason,
      });

      segmentResults.push({
        segmentId: segment.segmentId,
        success: result.success,
        refundAmount: result.refundAmount,
        refundFee: result.refundFee,
        reason: result.errorMessage,
      });

      if (result.success) {
        totalRefund += result.refundAmount;
        totalFee += result.refundFee;
      }
    }

    const finalStatus = ticketStateMachine.evaluateOrderStatus(order);
    ticketStateMachine.transitionOrder(order, finalStatus, `整单退票完成`);

    const result: RefundOrderResult = {
      orderId: order.orderId,
      totalRefundAmount: Math.round(totalRefund * 100) / 100,
      totalRefundFee: Math.round(totalFee * 100) / 100,
      segmentResults,
      refundedAt: getCurrentTime(),
    };

    logger.info(
      `整单退票完成: ${order.orderId}，总退款: ¥${result.totalRefundAmount.toFixed(2)}，总手续费: ¥${result.totalRefundFee.toFixed(2)}`
    );

    return result;
  }

  async changeSegment(
    order: CombinedOrder,
    request: ChangeSegmentRequest
  ): Promise<{
    success: boolean;
    priceDifference: number;
    changeFee: number;
    totalPayable: number;
    errorMessage?: string;
  }> {
    const lockKey = `CHANGE::${order.orderId}::${request.segmentId}`;
    const gotLock = await this.mutex.lock(lockKey, 30000);
    if (!gotLock) {
      return { success: false, priceDifference: 0, changeFee: 0, totalPayable: 0, errorMessage: '正在处理改签，请稍候' };
    }

    try {
      const segment = order.segments.find((s) => s.segmentId === request.segmentId);
      if (!segment) {
        return { success: false, priceDifference: 0, changeFee: 0, totalPayable: 0, errorMessage: '未找到行程段' };
      }

      const canChange = ticketStateMachine.canTransitionSegment(segment, SegmentStatus.CHANGING);
      if (!canChange.allowed) {
        return { success: false, priceDifference: 0, changeFee: 0, totalPayable: 0, errorMessage: canChange.reason };
      }

      const newAdapter = adapterRegistry.getAdapterByRoute(request.newRouteId);
      if (!newAdapter) {
        return { success: false, priceDifference: 0, changeFee: 0, totalPayable: 0, errorMessage: '未找到新线路承运方' };
      }

      const newRoute = await newAdapter.queryRouteById(request.newRouteId);
      if (!newRoute) {
        return { success: false, priceDifference: 0, changeFee: 0, totalPayable: 0, errorMessage: '未找到新线路' };
      }

      const newInventory = await newAdapter.queryInventory({ routeId: request.newRouteId });
      const newClassInv = newInventory.find((i) => i.classCode === request.newClassCode);
      if (!newClassInv) {
        return { success: false, priceDifference: 0, changeFee: 0, totalPayable: 0, errorMessage: '新舱位/座席不存在' };
      }

      const feeCalc = pricingEngine.calculateChangeFee(
        segment,
        newRoute,
        newClassInv.price
      );

      ticketStateMachine.transitionSegment(segment, SegmentStatus.CHANGING, `改签申请: ${segment.route.routeId}→${request.newRouteId}`);

      const adapter = adapterRegistry.getAdapterByOperatorCode(segment.route.operatorCode);
      if (adapter) {
        try {
          const firstPassenger = segment.passengers[0];
          await withRetry(
            async () => {
              const result: ChangeResult = await adapter.changeTicket({
                ticketId: segment.tickets[0]?.ticketId || generateId('TMP'),
                operatorTicketNo: segment.tickets[0]?.operatorTicketNo,
                originalRouteId: segment.route.routeId,
                newRouteId: request.newRouteId,
                newClassCode: request.newClassCode,
                passenger: firstPassenger || ({} as Passenger),
              });
              if (!result.success) {
                throw new Error(result.errorMessage || '承运方改签失败');
              }
              return result;
            },
            3,
            2000
          );
        } catch (e: any) {
          ticketStateMachine.transitionSegment(segment, SegmentStatus.ISSUED, `改签失败回滚: ${e.message}`);
          return {
            success: false,
            priceDifference: 0,
            changeFee: 0,
            totalPayable: 0,
            errorMessage: `改签失败: ${e.message}`,
          };
        }
      }

      const oldRoute = { ...segment.route };
      segment.route = newRoute;
      segment.classCode = request.newClassCode;
      segment.className = newClassInv.className;
      segment.unitPrice = newClassInv.price;
      segment.finalAmount = Math.round(newClassInv.price * segment.passengers.length * 100) / 100;

      segment.changeLog = segment.changeLog || [];
      segment.changeLog.push({
        changeId: generateId('CHG'),
        changeType: request.changeType,
        originalValue: { routeId: oldRoute.routeId, classCode: segment.classCode, price: segment.unitPrice },
        newValue: { routeId: newRoute.routeId, classCode: request.newClassCode, price: newClassInv.price },
        changedAt: getCurrentTime(),
        fee: feeCalc.changeFee,
      });

      for (const ticket of segment.tickets) {
        ticket.routeId = newRoute.routeId;
        ticket.status = SegmentStatus.CHANGED;
      }

      ticketStateMachine.transitionSegment(
        segment,
        SegmentStatus.CHANGED,
        `改签完成，新线路: ${newRoute.routeNo}，差价: ¥${feeCalc.priceDifference.toFixed(2)}，手续费: ¥${feeCalc.changeFee.toFixed(2)}`
      );

      const newOrderStatus = ticketStateMachine.evaluateOrderStatus(order);
      if (newOrderStatus !== order.status) {
        ticketStateMachine.transitionOrder(order, newOrderStatus, '行程段改签后状态变更');
      }

      logger.info(
        `段 ${segment.segmentId} 改签成功，${oldRoute.routeNo}→${newRoute.routeNo}，差价: ¥${feeCalc.priceDifference.toFixed(2)}，手续费: ¥${feeCalc.changeFee.toFixed(2)}`
      );

      return {
        success: true,
        priceDifference: feeCalc.priceDifference,
        changeFee: feeCalc.changeFee,
        totalPayable: feeCalc.totalPayable,
      };
    } finally {
      await this.mutex.unlock(lockKey);
    }
  }

  async generateReconnectionSuggestions(
    order: CombinedOrder,
    request: ReconnectionRequest
  ): Promise<ReconnectionSuggestion> {
    logger.info(`生成接驳改签建议: 订单 ${order.orderId}，晚点段 ${request.delayedSegmentId}`);

    const delayedSegment = order.segments.find((s) => s.segmentId === request.delayedSegmentId);
    if (!delayedSegment) {
      return {
        originalSegmentId: request.delayedSegmentId,
        reason: '未找到晚点段',
        suggestions: [],
      };
    }

    if (delayedSegment.status !== SegmentStatus.DELAYED && delayedSegment.status !== SegmentStatus.ISSUED) {
      ticketStateMachine.transitionSegment(delayedSegment, SegmentStatus.DELAYED, `系统标记晚点${request.delayMinutes ? ` ${request.delayMinutes} 分钟` : ''}`);
    }

    const affectedSegmentIds: string[] = [];
    const segIndex = order.segments.findIndex((s) => s.segmentId === request.delayedSegmentId);

    for (let i = segIndex + 1; i < order.segments.length; i++) {
      affectedSegmentIds.push(order.segments[i].segmentId);
    }

    const delayMinutes = request.delayMinutes || 60;
    const actualArrival = addMinutes(delayedSegment.route.arrivalTime, delayMinutes);
    const suggestions: ReconnectionSuggestion['suggestions'] = [];

    for (let i = segIndex + 1; i < order.segments.length; i++) {
      const nextSegment = order.segments[i];
      const alternatives = await itineraryPlanner.searchAlternativeRoutes(
        nextSegment.route.routeId,
        actualArrival
      );

      const sortedAlts = alternatives
        .map((route) => {
          const transferMin = diffMinutes(actualArrival, route.departureTime);
          return { route, transferMin };
        })
        .filter((r) => r.transferMin >= 15)
        .sort((a, b) => a.transferMin - b.transferMin)
        .slice(0, 3);

      for (const alt of sortedAlts) {
        const adapter = adapterRegistry.getAdapterByRoute(alt.route.routeId);
        if (!adapter) continue;

        const inv = await adapter.queryInventory({ routeId: alt.route.routeId });
        const defaultInv = inv[0];

        const priceDiff = defaultInv
          ? Math.round((defaultInv.price - nextSegment.unitPrice) * 100) / 100
          : 0;

        suggestions.push({
          suggestionId: generateId('SUG'),
          alternativeRouteId: alt.route.routeId,
          transportType: alt.route.transportType,
          departure: alt.route.departure,
          arrival: alt.route.arrival,
          departureTime: alt.route.departureTime,
          arrivalTime: alt.route.arrivalTime,
          transferMinutes: alt.transferMin,
          priceDifference: priceDiff,
          classCode: defaultInv?.classCode || nextSegment.classCode,
          availableQuota: defaultInv?.availableQuota || 0,
          affectedSegmentIds: [nextSegment.segmentId],
          isGuaranteedConnection: alt.transferMin >= this.getGuaranteedConnectionMinutes(alt.route.transportType),
        });
      }

      if (sortedAlts.length > 0) break;
    }

    const result: ReconnectionSuggestion = {
      originalSegmentId: request.delayedSegmentId,
      reason:
        `预计晚点 ${delayMinutes} 分钟，实际到达 ${delayedSegment.route.arrival.code} 时间约为 ${new Date(actualArrival).toLocaleString('zh-CN')}` +
        (affectedSegmentIds.length > 0 ? `，可能影响后续 ${affectedSegmentIds.length} 段行程` : ''),
      delayMinutes,
      suggestions,
    };

    logger.info(
      `接驳建议生成完成，晚点段: ${request.delayedSegmentId}，共 ${suggestions.length} 条备选方案`
    );

    return result;
  }

  private getGuaranteedConnectionMinutes(type: TransportType): number {
    const map: Record<TransportType, number> = {
      [TransportType.TRAIN]: 45,
      [TransportType.BUS]: 30,
      [TransportType.FERRY]: 60,
      [TransportType.SCENIC]: 20,
    };
    return map[type] || 30;
  }
}

export const changeRefundService = new ChangeRefundService();
