import {
  CombinedOrder,
  OrderStatus,
  SegmentStatus,
  Passenger,
  TransportType,
  RefundReason,
  ChangeType,
  SeatClass,
  ReconnectionSuggestion,
  ReconciliationSummary,
} from '../types';
import {
  generateId,
  generateOrderNo,
  getCurrentTime,
  logger,
  createInMemoryMutex,
  SimpleMutex,
} from '../utils';

import {
  itineraryPlanner,
  PlanItineraryRequest,
  PlannedItinerary,
} from '../modules/ItineraryPlanner';
import { inventoryLockService, LockAllSegmentsResult } from '../modules/InventoryLockService';
import { pricingEngine } from '../modules/PricingEngine';
import { ticketStateMachine } from '../modules/TicketStateMachine';
import { issueCompensationService, IssueAllResult } from '../modules/IssueCompensationService';
import { verificationService, VerifyTicketRequest, VerifyTicketResult, VerifyOrderResult } from '../modules/VerificationService';
import { settlementService, OperatorSettlementReport } from '../modules/SettlementService';
import {
  changeRefundService,
  RefundSegmentRequest,
  ChangeSegmentRequest,
  RefundOrderResult,
  ReconnectionRequest,
} from '../modules/ChangeRefundService';
import { adapterRegistry } from '../adapters/AdapterRegistry';

export interface CreateOrderFromPlanRequest {
  userId: string;
  contactName: string;
  contactPhone: string;
  plannedItinerary: PlannedItinerary;
}

export interface ConfirmPaymentRequest {
  orderId: string;
  paymentId: string;
  paymentMethod: string;
  paidAmount: number;
  transactionNo: string;
}

export interface CancelOrderRequest {
  orderId: string;
  reason?: string;
}

export interface SystemStats {
  totalOrders: number;
  totalRevenue: number;
  lockStats: ReturnType<typeof inventoryLockService.getLockStats>;
  issueStats: ReturnType<typeof issueCompensationService.getIssueStats>;
  settlementStats: ReturnType<typeof settlementService.getSettlementStats>;
  verifiedCount: number;
}

export class OrderService {
  private orders: Map<string, CombinedOrder> = new Map();
  private ordersByUser: Map<string, string[]> = new Map();
  private mutex: SimpleMutex;

  constructor() {
    this.mutex = createInMemoryMutex();
    logger.info('订单聚合服务已启动');
  }

  async planItinerary(request: PlanItineraryRequest): Promise<PlannedItinerary> {
    return await itineraryPlanner.planItinerary(request);
  }

  async createOrderFromPlan(request: CreateOrderFromPlanRequest): Promise<CombinedOrder> {
    const { plannedItinerary, userId, contactName, contactPhone } = request;

    if (!plannedItinerary.isViable) {
      throw new Error(`行程规划不可行: ${plannedItinerary.validationErrors.join('; ')}`);
    }

    const orderId = generateId('ORD');
    const orderNo = generateOrderNo();

    const segments = plannedItinerary.segments.map((seg) => ({
      ...seg,
      orderId,
    }));

    const pricing = pricingEngine.calculatePricing(orderId, segments);

    const createdAt = getCurrentTime();
    const order: CombinedOrder = {
      orderId,
      orderNo,
      userId,
      contactName,
      contactPhone,
      passengers: request.plannedItinerary.segments.length > 0 ? request.plannedItinerary.segments[0].passengers : [],
      segments,
      pricing,
      status: OrderStatus.CREATED,
      statusHistory: [
        {
          status: OrderStatus.CREATED,
          time: createdAt,
          remark: '订单创建，等待库存锁定',
        },
      ],
      qrCodes: {},
      createdAt,
      updatedAt: createdAt,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    };

    this.orders.set(orderId, order);

    if (!this.ordersByUser.has(userId)) {
      this.ordersByUser.set(userId, []);
    }
    this.ordersByUser.get(userId)!.push(orderId);

    logger.info(
      `订单创建成功: ${orderId} (${orderNo})，用户: ${userId}，段数: ${segments.length}，总金额: ¥${pricing.totalFinalAmount.toFixed(2)}`
    );

    return order;
  }

  async lockOrderInventory(
    orderId: string,
    ttlSeconds?: number
  ): Promise<LockAllSegmentsResult> {
    const order = this.getOrderOrThrow(orderId);

    if (order.status !== OrderStatus.CREATED) {
      throw new Error(`订单状态异常，当前状态: ${order.status}，只允许在 CREATED 状态锁定库存`);
    }

    const lockResult = await inventoryLockService.lockAllSegments({
      orderId,
      segments: order.segments,
      ttlSeconds,
    });

    if (lockResult.allSuccess) {
      ticketStateMachine.transitionOrder(
        order,
        OrderStatus.SEGMENTS_LOCKED,
        `全部 ${order.segments.length} 段库存锁定成功`
      );
    } else if (lockResult.partialSuccess) {
      ticketStateMachine.transitionOrder(
        order,
        OrderStatus.LOCK_PARTIAL_FAILED,
        `部分段库存锁定失败，已回滚 ${lockResult.results.filter((r) => r.success).length} 段`
      );
    } else {
      ticketStateMachine.transitionOrder(
        order,
        OrderStatus.LOCK_ALL_FAILED,
        `全部 ${order.segments.length} 段库存锁定失败`
      );
    }

    return lockResult;
  }

  async confirmPayment(request: ConfirmPaymentRequest): Promise<CombinedOrder> {
    const order = this.getOrderOrThrow(request.orderId);

    const validStates = [OrderStatus.SEGMENTS_LOCKED, OrderStatus.LOCK_PARTIAL_FAILED];
    if (!validStates.includes(order.status)) {
      throw new Error(
        `订单状态异常，当前: ${order.status}，只允许在 ${validStates.join('/')} 状态确认支付`
      );
    }

    if (Math.abs(request.paidAmount - order.pricing.totalFinalAmount) > 0.01) {
      throw new Error(
        `支付金额不匹配，应收: ¥${order.pricing.totalFinalAmount.toFixed(2)}，实收: ¥${request.paidAmount.toFixed(2)}`
      );
    }

    await inventoryLockService.confirmLocksForOrder(order.orderId);

    order.paymentInfo = {
      paymentId: request.paymentId,
      paymentMethod: request.paymentMethod,
      paidAmount: request.paidAmount,
      paidAt: getCurrentTime(),
      transactionNo: request.transactionNo,
    };

    for (const segment of order.segments) {
      if (segment.status === SegmentStatus.LOCKED) {
        ticketStateMachine.transitionSegment(segment, SegmentStatus.PAID, '支付确认成功');
      }
    }

    ticketStateMachine.transitionOrder(
      order,
      OrderStatus.PAID,
      `支付确认成功，金额: ¥${request.paidAmount.toFixed(2)}，支付方式: ${request.paymentMethod}`
    );

    logger.info(
      `订单支付确认成功: ${order.orderId} (${order.orderNo})，支付金额: ¥${request.paidAmount.toFixed(2)}，交易号: ${request.transactionNo}`
    );

    return order;
  }

  async issueTicketsForOrder(orderId: string): Promise<IssueAllResult> {
    const order = this.getOrderOrThrow(orderId);

    if (order.status !== OrderStatus.PAID) {
      throw new Error(`订单状态异常，当前: ${order.status}，只允许在 PAID 状态出票`);
    }

    ticketStateMachine.transitionOrder(order, OrderStatus.ISSUING, '开始分段异步出票流程');

    const result = await issueCompensationService.issueAllTicketsForOrder(order);

    await verificationService.generateAllQRsForOrder(order);

    settlementService.createSettlementForOrder(order);

    const newOrderStatus = ticketStateMachine.evaluateOrderStatus(order);
    if (newOrderStatus !== order.status) {
      ticketStateMachine.transitionOrder(order, newOrderStatus, '出票完成后状态评估');
    }

    logger.info(
      `订单出票流程完成: ${order.orderId}，成功: ${result.successCount}/${result.totalTickets}，失败: ${result.failedCount}`
    );

    return result;
  }

  async verifyTicket(orderId: string, request: VerifyTicketRequest): Promise<VerifyTicketResult> {
    const order = this.getOrderOrThrow(orderId);
    return await verificationService.verifyTicket(request, order);
  }

  async verifyOrder(orderId: string, request: VerifyTicketRequest): Promise<VerifyOrderResult> {
    const order = this.getOrderOrThrow(orderId);
    return await verificationService.verifyOrder(request, order);
  }

  async refundSegment(orderId: string, request: RefundSegmentRequest): Promise<{
    success: boolean;
    refundAmount: number;
    refundFee: number;
    errorMessage?: string;
  }> {
    const order = this.getOrderOrThrow(orderId);
    return await changeRefundService.refundSegment(order, request);
  }

  async refundOrder(orderId: string, reason: RefundReason = RefundReason.USER_INITIATED): Promise<RefundOrderResult> {
    const order = this.getOrderOrThrow(orderId);
    return await changeRefundService.refundEntireOrder(order, reason);
  }

  async changeSegment(orderId: string, request: ChangeSegmentRequest): Promise<{
    success: boolean;
    priceDifference: number;
    changeFee: number;
    totalPayable: number;
    errorMessage?: string;
  }> {
    const order = this.getOrderOrThrow(orderId);
    return await changeRefundService.changeSegment(order, request);
  }

  async generateReconnectionSuggestions(
    orderId: string,
    request: ReconnectionRequest
  ): Promise<ReconnectionSuggestion> {
    const order = this.getOrderOrThrow(orderId);
    return await changeRefundService.generateReconnectionSuggestions(order, request);
  }

  async cancelOrder(request: CancelOrderRequest): Promise<CombinedOrder> {
    const order = this.getOrderOrThrow(request.orderId);

    const cancellableStates = [OrderStatus.CREATED, OrderStatus.SEGMENTS_LOCKED, OrderStatus.LOCK_PARTIAL_FAILED];
    if (!cancellableStates.includes(order.status)) {
      if (order.status === OrderStatus.PAID || order.status === OrderStatus.ISSUING) {
        await this.refundOrder(order.orderId, RefundReason.USER_INITIATED);
        return order;
      }
      throw new Error(`订单状态 ${order.status} 不允许取消`);
    }

    await inventoryLockService.releaseLocksByOrder(order.orderId, 'USER_CANCEL');

    for (const segment of order.segments) {
      if (
        segment.status === SegmentStatus.LOCKED ||
        segment.status === SegmentStatus.PENDING
      ) {
        ticketStateMachine.transitionSegment(
          segment,
          SegmentStatus.CANCELLED,
          `用户取消订单: ${request.reason || '未说明原因'}`
        );
      }
    }

    logger.info(`订单已取消: ${order.orderId} (${order.orderNo})，原因: ${request.reason || '未说明'}`);

    return order;
  }

  generateOperatorReport(
    operatorCode: string,
    periodStart: string,
    periodEnd: string
  ): OperatorSettlementReport {
    return settlementService.generateOperatorReport(operatorCode, periodStart, periodEnd);
  }

  generateReconciliationSummary(periodStart: string, periodEnd: string): ReconciliationSummary {
    return settlementService.generateReconciliationSummary(periodStart, periodEnd);
  }

  getOrderById(orderId: string): CombinedOrder | null {
    return this.orders.get(orderId) || null;
  }

  getOrderByOrderNo(orderNo: string): CombinedOrder | null {
    for (const order of this.orders.values()) {
      if (order.orderNo === orderNo) {
        return order;
      }
    }
    return null;
  }

  getOrdersByUser(userId: string): CombinedOrder[] {
    const ids = this.ordersByUser.get(userId) || [];
    return ids.map((id) => this.orders.get(id)!).filter(Boolean);
  }

  getAllOrders(): CombinedOrder[] {
    return Array.from(this.orders.values());
  }

  getOrderOrThrow(orderId: string): CombinedOrder {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new Error(`订单不存在: ${orderId}`);
    }
    return order;
  }

  getSystemStats(): SystemStats {
    let totalRevenue = 0;
    for (const order of this.orders.values()) {
      if (
        order.status === OrderStatus.PAID ||
        order.status === OrderStatus.ISSUING ||
        order.status === OrderStatus.ALL_ISSUED ||
        order.status === OrderStatus.PARTIAL_ISSUED ||
        order.status === OrderStatus.COMPLETED
      ) {
        totalRevenue += order.pricing.totalFinalAmount;
      }
    }

    return {
      totalOrders: this.orders.size,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      lockStats: inventoryLockService.getLockStats(),
      issueStats: issueCompensationService.getIssueStats(),
      settlementStats: settlementService.getSettlementStats(),
      verifiedCount: verificationService.getVerifiedCount(),
    };
  }

  retryFailedIssueTasks(orderId: string): number {
    return issueCompensationService.retryAllFailedForOrder(orderId);
  }

  listOperators() {
    return adapterRegistry.listOperators();
  }

  listDiscountPackages() {
    return pricingEngine.getAllPackages();
  }

  destroy(): void {
    inventoryLockService.destroy();
    adapterRegistry.destroy();
    logger.info('订单聚合服务已销毁');
  }
}

export const orderService = new OrderService();
