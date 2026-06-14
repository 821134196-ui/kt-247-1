import { adapterRegistry } from '../adapters/AdapterRegistry';
import {
  CombinedOrder,
  ItinerarySegment,
  SegmentTicket,
  SegmentStatus,
  SettlementRecord,
  ReconciliationSummary,
  TransportType,
} from '../types';
import { generateId, getCurrentTime, logger, formatDateTime } from '../utils';

export interface CreateSettlementRequest {
  orderId: string;
  orderNo: string;
  segmentId: string;
  ticketId: string;
  grossAmount: number;
  commissionRate: number;
  ticketStatus: SegmentStatus;
}

export interface OperatorSettlementReport {
  operatorCode: string;
  operatorName: string;
  periodStart: string;
  periodEnd: string;
  totalTickets: number;
  issuedTickets: number;
  usedTickets: number;
  refundedTickets: number;
  totalGross: number;
  totalCommission: number;
  totalSettlement: number;
  pendingSettlement: number;
  settledAmount: number;
  disputedAmount: number;
  settlementRecords: SettlementRecord[];
}

export class SettlementService {
  private settlementRecords: Map<string, SettlementRecord> = new Map();
  private recordsByOperator: Map<string, string[]> = new Map();
  private recordsByOrder: Map<string, string[]> = new Map();

  constructor() {
    logger.info('清分对账服务已启动');
  }

  createSettlementForOrder(order: CombinedOrder): SettlementRecord[] {
    logger.info(`开始为订单 ${order.orderId} (${order.orderNo}) 生成清分记录`);
    const allRecords: SettlementRecord[] = [];

    for (const segment of order.segments) {
      const adapter = adapterRegistry.getAdapterByOperatorCode(segment.route.operatorCode);
      const commissionRate = adapter?.commissionRate || 0.05;

      for (const ticket of segment.tickets) {
        if (ticket.status !== SegmentStatus.ISSUED && ticket.status !== SegmentStatus.USED) {
          continue;
        }

        const segmentAmount = segment.finalAmount / Math.max(segment.passengers.length, 1);
        const grossAmount = Math.round(segmentAmount * 100) / 100;
        const commissionAmount = Math.round(grossAmount * commissionRate * 100) / 100;
        const settlementAmount = Math.round((grossAmount - commissionAmount) * 100) / 100;

        const record: SettlementRecord = {
          settlementId: generateId('SETT'),
          settlementDate: new Date().toISOString().slice(0, 10),
          operatorCode: segment.route.operatorCode,
          orderId: order.orderId,
          orderNo: order.orderNo,
          segmentId: segment.segmentId,
          ticketId: ticket.ticketId,
          transportType: segment.transportType,
          grossAmount,
          commissionRate,
          commissionAmount,
          settlementAmount,
          currency: 'CNY',
          status: 'PENDING',
          ticketStatus: ticket.status,
          createdAt: getCurrentTime(),
        };

        this.settlementRecords.set(record.settlementId, record);

        if (!this.recordsByOperator.has(record.operatorCode)) {
          this.recordsByOperator.set(record.operatorCode, []);
        }
        this.recordsByOperator.get(record.operatorCode)!.push(record.settlementId);

        if (!this.recordsByOrder.has(record.orderId)) {
          this.recordsByOrder.set(record.orderId, []);
        }
        this.recordsByOrder.get(record.orderId)!.push(record.settlementId);

        allRecords.push(record);
      }
    }

    logger.info(`订单 ${order.orderId} 清分完成，共生成 ${allRecords.length} 条清分记录`);
    return allRecords;
  }

  settleRecords(settlementIds: string[]): { settled: number; failed: number } {
    let settled = 0;
    let failed = 0;

    for (const id of settlementIds) {
      const record = this.settlementRecords.get(id);
      if (!record) {
        failed++;
        continue;
      }
      if (record.status !== 'PENDING') {
        failed++;
        continue;
      }

      record.status = 'SETTLED';
      record.settledAt = getCurrentTime();
      this.settlementRecords.set(id, record);
      settled++;
    }

    logger.info(`批量结算完成，成功: ${settled}，失败: ${failed}`);
    return { settled, failed };
  }

  markRecordDisputed(settlementId: string, reason: string): boolean {
    const record = this.settlementRecords.get(settlementId);
    if (!record) return false;

    record.status = 'DISPUTED';
    this.settlementRecords.set(settlementId, record);
    logger.warn(`清分记录 ${settlementId} 标记为争议: ${reason}`);
    return true;
  }

  getRecordsByOrder(orderId: string): SettlementRecord[] {
    const ids = this.recordsByOrder.get(orderId) || [];
    return ids.map((id) => this.settlementRecords.get(id)!).filter(Boolean);
  }

  getRecordsByOperator(operatorCode: string): SettlementRecord[] {
    const ids = this.recordsByOperator.get(operatorCode) || [];
    return ids.map((id) => this.settlementRecords.get(id)!).filter(Boolean);
  }

  getRecordById(settlementId: string): SettlementRecord | null {
    return this.settlementRecords.get(settlementId) || null;
  }

  generateOperatorReport(
    operatorCode: string,
    periodStart: string,
    periodEnd: string
  ): OperatorSettlementReport {
    const adapter = adapterRegistry.getAdapterByOperatorCode(operatorCode);
    const operatorName = adapter?.operatorName || operatorCode;

    const startMs = new Date(periodStart).getTime();
    const endMs = new Date(periodEnd).getTime();

    const operatorRecords = this.getRecordsByOperator(operatorCode).filter((r) => {
      const createdMs = new Date(r.createdAt).getTime();
      return createdMs >= startMs && createdMs <= endMs;
    });

    let totalGross = 0;
    let totalCommission = 0;
    let totalSettlement = 0;
    let pendingSettlement = 0;
    let settledAmount = 0;
    let disputedAmount = 0;
    let issuedTickets = 0;
    let usedTickets = 0;
    let refundedTickets = 0;

    for (const r of operatorRecords) {
      totalGross += r.grossAmount;
      totalCommission += r.commissionAmount;
      totalSettlement += r.settlementAmount;

      switch (r.status) {
        case 'PENDING':
          pendingSettlement += r.settlementAmount;
          break;
        case 'SETTLED':
          settledAmount += r.settlementAmount;
          break;
        case 'DISPUTED':
          disputedAmount += r.settlementAmount;
          break;
      }

      switch (r.ticketStatus) {
        case SegmentStatus.ISSUED:
          issuedTickets++;
          break;
        case SegmentStatus.USED:
          usedTickets++;
          break;
        case SegmentStatus.REFUNDED:
          refundedTickets++;
          break;
      }
    }

    const report: OperatorSettlementReport = {
      operatorCode,
      operatorName,
      periodStart,
      periodEnd,
      totalTickets: operatorRecords.length,
      issuedTickets,
      usedTickets,
      refundedTickets,
      totalGross: Math.round(totalGross * 100) / 100,
      totalCommission: Math.round(totalCommission * 100) / 100,
      totalSettlement: Math.round(totalSettlement * 100) / 100,
      pendingSettlement: Math.round(pendingSettlement * 100) / 100,
      settledAmount: Math.round(settledAmount * 100) / 100,
      disputedAmount: Math.round(disputedAmount * 100) / 100,
      settlementRecords: operatorRecords,
    };

    logger.info(
      `生成承运方对账报告: ${operatorCode} (${operatorName})，周期: ${periodStart}~${periodEnd}，总票量: ${report.totalTickets}，总结算: ¥${report.totalSettlement.toFixed(2)}`
    );

    return report;
  }

  generateReconciliationSummary(
    periodStart: string,
    periodEnd: string
  ): ReconciliationSummary {
    logger.info(`生成全局对账汇总: ${periodStart} ~ ${periodEnd}`);
    const operators = adapterRegistry.listOperators();
    const startMs = new Date(periodStart).getTime();
    const endMs = new Date(periodEnd).getTime();

    const operatorBreakdown: ReconciliationSummary['operatorBreakdown'] = [];
    let totalGross = 0;
    let totalCommission = 0;
    let totalSettlement = 0;

    for (const op of operators) {
      const records = this.getRecordsByOperator(op.operatorCode).filter((r) => {
        const createdMs = new Date(r.createdAt).getTime();
        return createdMs >= startMs && createdMs <= endMs;
      });

      let opGross = 0;
      let opCommission = 0;
      let opSettlement = 0;
      let settledCount = 0;
      let disputedCount = 0;

      for (const r of records) {
        opGross += r.grossAmount;
        opCommission += r.commissionAmount;
        opSettlement += r.settlementAmount;
        if (r.status === 'SETTLED') settledCount++;
        if (r.status === 'DISPUTED') disputedCount++;
      }

      totalGross += opGross;
      totalCommission += opCommission;
      totalSettlement += opSettlement;

      operatorBreakdown.push({
        operatorCode: op.operatorCode,
        operatorName: op.operatorName,
        ticketCount: records.length,
        totalGross: Math.round(opGross * 100) / 100,
        totalCommission: Math.round(opCommission * 100) / 100,
        totalSettlement: Math.round(opSettlement * 100) / 100,
        settledCount,
        disputedCount,
      });
    }

    const summary: ReconciliationSummary = {
      periodStart,
      periodEnd,
      operatorBreakdown,
      totalGross: Math.round(totalGross * 100) / 100,
      totalCommission: Math.round(totalCommission * 100) / 100,
      totalSettlement: Math.round(totalSettlement * 100) / 100,
      currency: 'CNY',
      generatedAt: getCurrentTime(),
    };

    logger.info(
      `全局对账汇总完成，承运方数: ${operatorBreakdown.length}，总毛利: ¥${summary.totalGross.toFixed(2)}，总佣金: ¥${summary.totalCommission.toFixed(2)}，总结算: ¥${summary.totalSettlement.toFixed(2)}`
    );

    return summary;
  }

  settleAllPendingForOperator(operatorCode: string): number {
    const records = this.getRecordsByOperator(operatorCode).filter((r) => r.status === 'PENDING');
    const ids = records.map((r) => r.settlementId);
    const result = this.settleRecords(ids);
    logger.info(`承运方 ${operatorCode} 批量结算待清分记录: 成功 ${result.settled} 条`);
    return result.settled;
  }

  handleTicketRefund(ticket: SegmentTicket, refundAmount: number): SettlementRecord | null {
    const refundSettlementId = generateId('SETT_REF');
    const orderRecord = Array.from(this.settlementRecords.values()).find(
      (r) => r.ticketId === ticket.ticketId
    );

    if (!orderRecord) {
      logger.warn(`退票清分: 未找到原始清分记录，票号: ${ticket.ticketId}`);
      return null;
    }

    const adapter = adapterRegistry.getAdapterByOperatorCode(ticket.operatorCode);
    const commissionRate = adapter?.commissionRate || orderRecord.commissionRate;

    const negativeGross = -Math.round(refundAmount * 100) / 100;
    const negativeCommission = -Math.round(refundAmount * commissionRate * 100) / 100;
    const negativeSettlement = -Math.round((refundAmount + negativeCommission) * 100) / 100;

    const refundRecord: SettlementRecord = {
      settlementId: refundSettlementId,
      settlementDate: new Date().toISOString().slice(0, 10),
      operatorCode: ticket.operatorCode,
      orderId: ticket.orderId,
      orderNo: orderRecord.orderNo,
      segmentId: ticket.segmentId,
      ticketId: ticket.ticketId,
      transportType: ticket.transportType,
      grossAmount: negativeGross,
      commissionRate,
      commissionAmount: negativeCommission,
      settlementAmount: negativeSettlement,
      currency: 'CNY',
      status: 'PENDING',
      ticketStatus: SegmentStatus.REFUNDED,
      createdAt: getCurrentTime(),
    };

    this.settlementRecords.set(refundSettlementId, refundRecord);

    if (!this.recordsByOperator.has(refundRecord.operatorCode)) {
      this.recordsByOperator.set(refundRecord.operatorCode, []);
    }
    this.recordsByOperator.get(refundRecord.operatorCode)!.push(refundSettlementId);

    if (!this.recordsByOrder.has(refundRecord.orderId)) {
      this.recordsByOrder.set(refundRecord.orderId, []);
    }
    this.recordsByOrder.get(refundRecord.orderId)!.push(refundSettlementId);

    logger.info(
      `生成退票清分记录: ${refundSettlementId}，票号: ${ticket.ticketId}，退款结算: ¥${negativeSettlement.toFixed(2)}`
    );

    return refundRecord;
  }

  getSettlementStats(): {
    totalRecords: number;
    pending: number;
    settled: number;
    disputed: number;
    totalGross: number;
    totalCommission: number;
    totalSettlement: number;
  } {
    let pending = 0;
    let settled = 0;
    let disputed = 0;
    let totalGross = 0;
    let totalCommission = 0;
    let totalSettlement = 0;

    for (const r of this.settlementRecords.values()) {
      switch (r.status) {
        case 'PENDING': pending++; break;
        case 'SETTLED': settled++; break;
        case 'DISPUTED': disputed++; break;
      }
      totalGross += r.grossAmount;
      totalCommission += r.commissionAmount;
      totalSettlement += r.settlementAmount;
    }

    return {
      totalRecords: this.settlementRecords.size,
      pending,
      settled,
      disputed,
      totalGross: Math.round(totalGross * 100) / 100,
      totalCommission: Math.round(totalCommission * 100) / 100,
      totalSettlement: Math.round(totalSettlement * 100) / 100,
    };
  }
}

export const settlementService = new SettlementService();
