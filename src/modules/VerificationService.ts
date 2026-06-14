import { adapterRegistry } from '../adapters/AdapterRegistry';
import {
  CombinedOrder,
  ItinerarySegment,
  SegmentTicket,
  SegmentStatus,
  CheckInResult,
  TransportType,
} from '../types';
import { generateId, getCurrentTime, logger, randomInt, createInMemoryMutex, SimpleMutex } from '../utils';
import { ticketStateMachine } from './TicketStateMachine';

export interface TicketQRData {
  ticketId: string;
  orderId: string;
  segmentId: string;
  passengerId: string;
  routeId: string;
  transportType: TransportType;
  operatorCode: string;
  operatorTicketNo?: string;
  departureTime: string;
  arrivalTime: string;
  seatNo?: string;
  verifyToken: string;
  generatedAt: string;
  expiresAt: string;
}

export interface OrderQRData {
  orderId: string;
  orderNo: string;
  userId: string;
  ticketIds: string[];
  verifyToken: string;
  generatedAt: string;
  expiresAt: string;
}

export interface VerifyTicketRequest {
  qrData: string;
  verifierId: string;
  stationCode?: string;
  deviceId?: string;
}

export interface VerifyTicketResult {
  success: boolean;
  ticketId?: string;
  orderId?: string;
  segmentId?: string;
  passengerName?: string;
  routeInfo?: string;
  seatNo?: string;
  verifiedAt?: string;
  gateNo?: string;
  errorCode?: string;
  errorMessage?: string;
  alreadyUsed?: boolean;
}

export interface VerifyOrderResult {
  success: boolean;
  orderId: string;
  totalTickets: number;
  verifiedTickets: number;
  skippedTickets: number;
  ticketResults: Array<{ ticketId: string; success: boolean; reason?: string }>;
  verifiedAt: string;
  errorCode?: string;
  errorMessage?: string;
}

export class VerificationService {
  private readonly QR_TTL_HOURS = 72;
  private verifyTokens: Map<string, { type: 'TICKET' | 'ORDER'; refId: string; expiresAt: string }> = new Map();
  private verifiedTickets: Set<string> = new Set();
  private mutex: SimpleMutex;

  constructor() {
    this.mutex = createInMemoryMutex();
    logger.info('核销服务已启动');
  }

  async generateTicketQR(ticket: SegmentTicket, segment: ItinerarySegment): Promise<string> {
    const token = generateId('VFY');
    const now = Date.now();
    const expiresAt = new Date(now + this.QR_TTL_HOURS * 60 * 60 * 1000).toISOString();

    const qrData: TicketQRData = {
      ticketId: ticket.ticketId,
      orderId: ticket.orderId,
      segmentId: ticket.segmentId,
      passengerId: ticket.passengerId,
      routeId: ticket.routeId,
      transportType: ticket.transportType,
      operatorCode: ticket.operatorCode,
      operatorTicketNo: ticket.operatorTicketNo,
      departureTime: segment.route.departureTime,
      arrivalTime: segment.route.arrivalTime,
      seatNo: ticket.seatNo || ticket.cabinNo,
      verifyToken: token,
      generatedAt: getCurrentTime(),
      expiresAt,
    };

    this.verifyTokens.set(token, { type: 'TICKET', refId: ticket.ticketId, expiresAt });
    const qrString = JSON.stringify(qrData);

    logger.info(
      `生成分票二维码: ${ticket.ticketId}，路线: ${segment.route.departure.code}→${segment.route.arrival.code}，Token: ${token}`
    );

    return qrString;
  }

  async generateOrderQR(order: CombinedOrder): Promise<string> {
    const token = generateId('VFY');
    const now = Date.now();
    const expiresAt = new Date(now + this.QR_TTL_HOURS * 60 * 60 * 1000).toISOString();

    const allTicketIds: string[] = [];
    for (const segment of order.segments) {
      for (const ticket of segment.tickets) {
        allTicketIds.push(ticket.ticketId);
      }
    }

    const qrData: OrderQRData = {
      orderId: order.orderId,
      orderNo: order.orderNo,
      userId: order.userId,
      ticketIds: allTicketIds,
      verifyToken: token,
      generatedAt: getCurrentTime(),
      expiresAt,
    };

    this.verifyTokens.set(token, { type: 'ORDER', refId: order.orderId, expiresAt });
    const qrString = JSON.stringify(qrData);

    logger.info(`生成整单二维码: ${order.orderId}，共 ${allTicketIds.length} 张票，Token: ${token}`);
    return qrString;
  }

  async generateAllQRsForOrder(order: CombinedOrder): Promise<void> {
    logger.info(`开始为订单 ${order.orderId} 生成所有二维码`);

    for (const segment of order.segments) {
      for (const ticket of segment.tickets) {
        const qrString = await this.generateTicketQR(ticket, segment);
        ticket.qrCode = this.formatQRCode(ticket.ticketId);
        ticket.qrCodeData = qrString;
      }
    }

    const orderQR = await this.generateOrderQR(order);
    order.qrCodes.wholeOrderQr = this.formatQRCode(order.orderId);
    order.qrCodes.wholeOrderQrData = orderQR;

    logger.info(`订单 ${order.orderId} 二维码生成完成`);
  }

  async verifyTicket(
    request: VerifyTicketRequest,
    order: CombinedOrder
  ): Promise<VerifyTicketResult> {
    const lockKey = `VERIFY::${request.qrData.slice(0, 32)}`;
    const gotLock = await this.mutex.lock(lockKey, 5000);
    if (!gotLock) {
      return {
        success: false,
        errorCode: 'CONCURRENT_VERIFY',
        errorMessage: '正在核销中，请稍候',
      };
    }

    try {
      let qrData: TicketQRData | null = null;
      try {
        qrData = JSON.parse(request.qrData) as TicketQRData;
      } catch {
        return {
          success: false,
          errorCode: 'INVALID_QR',
          errorMessage: '二维码格式无效',
        };
      }

      const tokenInfo = this.verifyTokens.get(qrData.verifyToken);
      if (!tokenInfo) {
        return {
          success: false,
          errorCode: 'TOKEN_NOT_FOUND',
          errorMessage: '验证令牌不存在或已失效',
        };
      }

      if (new Date(tokenInfo.expiresAt).getTime() < Date.now()) {
        return {
          success: false,
          errorCode: 'TOKEN_EXPIRED',
          errorMessage: '二维码已过期，请重新获取',
        };
      }

      if (tokenInfo.type !== 'TICKET' || tokenInfo.refId !== qrData.ticketId) {
        return {
          success: false,
          errorCode: 'TOKEN_MISMATCH',
          errorMessage: '验证令牌与票据不匹配',
        };
      }

      const segment = order.segments.find((s) => s.segmentId === qrData!.segmentId);
      if (!segment) {
        return {
          success: false,
          errorCode: 'SEGMENT_NOT_FOUND',
          errorMessage: '未找到关联的行程段',
        };
      }

      const ticket = segment.tickets.find((t) => t.ticketId === qrData!.ticketId);
      if (!ticket) {
        return {
          success: false,
          errorCode: 'TICKET_NOT_FOUND',
          errorMessage: '未找到关联的票据',
        };
      }

      const passenger = segment.passengers.find((p) => p.id === ticket.passengerId);
      if (!passenger) {
        return {
          success: false,
          errorCode: 'PASSENGER_NOT_FOUND',
          errorMessage: '未找到关联的乘客信息',
        };
      }

      if (ticket.status === SegmentStatus.USED || this.verifiedTickets.has(ticket.ticketId)) {
        return {
          success: false,
          ticketId: ticket.ticketId,
          orderId: order.orderId,
          segmentId: segment.segmentId,
          passengerName: passenger.name,
          alreadyUsed: true,
          errorCode: 'ALREADY_USED',
          errorMessage: '该票已被使用/核销过',
        };
      }

      if (ticket.status !== SegmentStatus.ISSUED && ticket.status !== SegmentStatus.CHANGED) {
        return {
          success: false,
          ticketId: ticket.ticketId,
          errorCode: 'INVALID_STATUS',
          errorMessage: `票据状态异常: ${ticket.status}，当前不可核销`,
        };
      }

      const departureWindowStart = new Date(segment.route.departureTime).getTime() - 60 * 60 * 1000;
      const departureWindowEnd = new Date(segment.route.departureTime).getTime() + 30 * 60 * 1000;
      const now = Date.now();

      if (now < departureWindowStart) {
        const hoursUntil = Math.ceil((departureWindowStart - now) / (60 * 60 * 1000));
        return {
          success: false,
          ticketId: ticket.ticketId,
          errorCode: 'TOO_EARLY',
          errorMessage: `尚未到核销时间，请提前1小时内核销（约${hoursUntil}小时后）`,
        };
      }

      if (now > departureWindowEnd && segment.transportType !== TransportType.SCENIC) {
        return {
          success: false,
          ticketId: ticket.ticketId,
          errorCode: 'TOO_LATE',
          errorMessage: '已超过核销时间窗口',
        };
      }

      const adapter = adapterRegistry.getAdapterByOperatorCode(ticket.operatorCode);
      if (adapter) {
        try {
          const checkInResult = await adapter.checkIn({
            ticketId: ticket.ticketId,
            operatorTicketNo: ticket.operatorTicketNo,
            passengerId: ticket.passengerId,
          });

          if (!checkInResult.success) {
            return {
              success: false,
              ticketId: ticket.ticketId,
              errorCode: checkInResult.errorCode || 'CHECKIN_FAILED',
              errorMessage: checkInResult.errorMessage || '承运方核销失败',
            };
          }

          ticket.checkedInAt = checkInResult.checkedInAt;
        } catch (e: any) {
          logger.warn(`承运方核销接口异常，继续本地核销: ${e.message}`);
        }
      }

      ticket.status = SegmentStatus.USED;
      ticket.usedAt = getCurrentTime();
      this.verifiedTickets.add(ticket.ticketId);

      ticketStateMachine.transitionSegment(
        segment,
        ticketStateMachine.evaluateOrderStatus(order) as any,
        `票 ${ticket.ticketId} 已核销`
      );

      if (segment.tickets.every((t) => t.status === SegmentStatus.USED)) {
        ticketStateMachine.transitionSegment(segment, SegmentStatus.USED, '该段所有票据已核销');
      }

      const newOrderStatus = ticketStateMachine.evaluateOrderStatus(order);
      if (newOrderStatus !== order.status) {
        ticketStateMachine.transitionOrder(order, newOrderStatus, '票据核销后状态变更');
      }

      const gateNo = `G${randomInt(1, 30)}`;

      logger.info(
        `票据核销成功: ${ticket.ticketId}，乘客: ${passenger.name}，线路: ${segment.route.departure.code}→${segment.route.arrival.code}，检票口: ${gateNo}`
      );

      return {
        success: true,
        ticketId: ticket.ticketId,
        orderId: order.orderId,
        segmentId: segment.segmentId,
        passengerName: passenger.name,
        routeInfo: `${segment.route.departure.name} → ${segment.route.arrival.name}`,
        seatNo: ticket.seatNo || ticket.cabinNo,
        verifiedAt: getCurrentTime(),
        gateNo,
      };
    } finally {
      await this.mutex.unlock(lockKey);
    }
  }

  async verifyOrder(
    request: VerifyTicketRequest,
    order: CombinedOrder
  ): Promise<VerifyOrderResult> {
    let orderQRData: OrderQRData | null = null;
    try {
      orderQRData = JSON.parse(request.qrData) as OrderQRData;
    } catch {
      return {
        success: false,
        orderId: '',
        totalTickets: 0,
        verifiedTickets: 0,
        skippedTickets: 0,
        ticketResults: [],
        verifiedAt: getCurrentTime(),
        errorCode: 'INVALID_QR',
        errorMessage: '整单二维码格式无效',
      };
    }

    const tokenInfo = this.verifyTokens.get(orderQRData.verifyToken);
    if (!tokenInfo) {
      return {
        success: false,
        orderId: orderQRData.orderId,
        totalTickets: 0,
        verifiedTickets: 0,
        skippedTickets: 0,
        ticketResults: [],
        verifiedAt: getCurrentTime(),
        errorCode: 'TOKEN_NOT_FOUND',
        errorMessage: '验证令牌不存在',
      };
    }

    if (tokenInfo.type !== 'ORDER' || tokenInfo.refId !== order.orderId) {
      return {
        success: false,
        orderId: order.orderId,
        totalTickets: 0,
        verifiedTickets: 0,
        skippedTickets: 0,
        ticketResults: [],
        verifiedAt: getCurrentTime(),
        errorCode: 'TOKEN_MISMATCH',
        errorMessage: '整单令牌与订单不匹配',
      };
    }

    logger.info(`开始整单核销: ${order.orderId}，共 ${orderQRData.ticketIds.length} 张票`);

    const ticketResults: Array<{ ticketId: string; success: boolean; reason?: string }> = [];
    let verifiedCount = 0;
    let skippedCount = 0;

    for (const segment of order.segments) {
      for (const ticket of segment.tickets) {
        const ticketQRData: TicketQRData = {
          ticketId: ticket.ticketId,
          orderId: ticket.orderId,
          segmentId: ticket.segmentId,
          passengerId: ticket.passengerId,
          routeId: ticket.routeId,
          transportType: ticket.transportType,
          operatorCode: ticket.operatorCode,
          operatorTicketNo: ticket.operatorTicketNo,
          departureTime: segment.route.departureTime,
          arrivalTime: segment.route.arrivalTime,
          seatNo: ticket.seatNo,
          verifyToken: `AUTO_${ticket.ticketId}`,
          generatedAt: getCurrentTime(),
          expiresAt: tokenInfo.expiresAt,
        };

        const singleQR = JSON.stringify(ticketQRData);
        const result = await this.verifyTicket(
          {
            qrData: singleQR,
            verifierId: request.verifierId,
            stationCode: request.stationCode,
            deviceId: request.deviceId,
          },
          order
        );

        if (result.success) {
          ticketResults.push({ ticketId: ticket.ticketId, success: true });
          verifiedCount++;
        } else if (result.alreadyUsed) {
          ticketResults.push({ ticketId: ticket.ticketId, success: true, reason: '已核销过，跳过' });
          skippedCount++;
        } else {
          ticketResults.push({
            ticketId: ticket.ticketId,
            success: false,
            reason: result.errorMessage,
          });
        }
      }
    }

    const success = ticketResults.every((r) => r.success || r.reason?.includes('已核销'));

    logger.info(
      `整单核销完成: ${order.orderId}，成功: ${verifiedCount}，跳过: ${skippedCount}，失败: ${ticketResults.length - verifiedCount - skippedCount}`
    );

    return {
      success,
      orderId: order.orderId,
      totalTickets: ticketResults.length,
      verifiedTickets: verifiedCount,
      skippedTickets: skippedCount,
      ticketResults,
      verifiedAt: getCurrentTime(),
    };
  }

  isTicketVerified(ticketId: string): boolean {
    return this.verifiedTickets.has(ticketId);
  }

  getVerifiedCount(): number {
    return this.verifiedTickets.size;
  }

  private formatQRCode(id: string): string {
    const shortId = id.slice(-12);
    return `QR:${shortId}`;
  }

  cleanupExpiredTokens(): number {
    const now = Date.now();
    let count = 0;
    for (const [token, info] of this.verifyTokens.entries()) {
      if (new Date(info.expiresAt).getTime() < now) {
        this.verifyTokens.delete(token);
        count++;
      }
    }
    if (count > 0) {
      logger.info(`核销服务清理了 ${count} 个过期验证令牌`);
    }
    return count;
  }
}

export const verificationService = new VerificationService();
