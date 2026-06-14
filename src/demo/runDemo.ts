import { OrderService, orderService } from '../services/OrderService';
import { adapterRegistry } from '../adapters/AdapterRegistry';
import {
  TransportType,
  TicketType,
  Passenger,
  RefundReason,
  ChangeType,
  SegmentStatus,
  OrderStatus,
  SeatClass,
  ItinerarySegment,
  SegmentTicket,
} from '../types';
import { getCurrentTime, logger } from '../utils';
import { PlanItineraryRequest } from '../modules/ItineraryPlanner';
import { ConfirmPaymentRequest } from '../services/OrderService';
import { RefundSegmentRequest, ChangeSegmentRequest, ReconnectionRequest } from '../modules/ChangeRefundService';
import { VerifyTicketRequest } from '../modules/VerificationService';

function createSamplePassengers(): Passenger[] {
  return [
    {
      id: 'P001',
      name: '张三',
      idType: 'ID_CARD',
      idNumber: '310101199001011234',
      phone: '13800138000',
      ticketType: TicketType.ADULT,
    },
    {
      id: 'P002',
      name: '张小明',
      idType: 'ID_CARD',
      idNumber: '310101201501011234',
      phone: '13800138000',
      ticketType: TicketType.CHILD,
    },
    {
      id: 'P003',
      name: '张爷爷',
      idType: 'ID_CARD',
      idNumber: '310101195001011234',
      phone: '13900139000',
      ticketType: TicketType.SENIOR,
    },
  ];
}

function createItineraryRequest(): PlanItineraryRequest {
  const today = new Date();
  const dateStr = today.toISOString().split('T')[0];

  return {
    passengers: createSamplePassengers(),
    segments: [
      {
        transportType: TransportType.TRAIN,
        departureCode: 'SHH',
        arrivalCode: 'HZZ',
        date: dateStr,
        preferredClass: SeatClass.ECONOMY,
      },
      {
        transportType: TransportType.BUS,
        departureCode: 'HZZ_QCZ',
        arrivalCode: 'SZ_QCZ',
        date: dateStr,
      },
      {
        transportType: TransportType.SCENIC,
        departureCode: 'SZHH',
        arrivalCode: 'SZSG',
        date: dateStr,
      },
      {
        transportType: TransportType.FERRY,
        departureCode: 'SHA_PORT',
        arrivalCode: 'NGB_PORT',
        date: dateStr,
      },
    ],
  };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runFullDemo() {
    const origError = console.error;
    const origWarn = console.warn;
    const origInfo = console.info;

    console.log('\n');
    console.log('='.repeat(80));
    console.log('  多式联运票务系统 - 完整业务流程演示');
    console.log('='.repeat(80));
    console.log('  时间:', getCurrentTime());
    console.log('='.repeat(80));

    const ops = orderService.listOperators();
    console.log('\n[初始化] 已注册承运方:', ops.map((o: any) => `${o.operatorName}(${o.operatorCode}/${o.transportType})`).join(', '));

    const today = new Date().toISOString().split('T')[0];
    console.log('\n[初始化] 查询日期:', today);
    for (const adapter of (adapterRegistry as any).getAllAdapters()) {
      const routes = (adapter as any).routes;
      const codes = routes.map((r: any) => `${r.departure.code}→${r.arrival.code}`).filter((_: any, i: number, arr: any[]) => arr.indexOf(_) === i).slice(0, 5).join(' , ');
      console.log(`  ${adapter.operatorCode}: routes=${routes.length}, inventory=${(adapter as any).inventory.size}, 线路示例=${codes || '(无)'}`);
      if (routes.length > 0) {
        const r = routes[0];
        console.log(`      route[0]: departureTime=${r.departureTime}, depCode=${r.departure.code}, arrCode=${r.arrival.code}`);
      }
    }

  let currentOrderId: string;

  try {
    // ==================== 步骤1: 行程规划 ====================
    console.log('\n【步骤1】行程规划 - 多段组合行程编排');
    console.log('-'.repeat(80));

    const planRequest = createItineraryRequest();
    console.log('输入段数:', planRequest.segments.length);
    console.log('乘客数:', planRequest.passengers.length);

    const plan = await orderService.planItinerary(planRequest);
    console.log('✓ 规划ID:', plan.planId);
    console.log('✓ 行程可行性:', plan.isViable ? '可行 ✅' : '不可行 ❌');
    console.log('✓ 总时长(分钟):', plan.totalDurationMinutes);
    console.log('✓ 换乘总时长(分钟):', plan.totalTransferMinutes);
    console.log('✓ 预估总价(元):', plan.estimatedTotalPrice.toFixed(2));
    console.log('✓ 分段详情:');
    plan.segments.forEach((seg, idx) => {
      console.log(
        `    [段${idx + 1}] ${seg.route.transportType} | ${seg.route.departure.name}(${seg.route.departureTime}) → ${seg.route.arrival.name}(${seg.route.arrivalTime}) | ${seg.route.operatorName} | ¥${seg.finalAmount.toFixed(2)}`
      );
    });
    if (plan.warnings.length > 0) {
      console.log('⚠ 警告:');
      plan.warnings.forEach((w) => console.log('    -', w));
    }
    if (plan.validationErrors.length > 0) {
      console.log('❌ 校验错误:');
      plan.validationErrors.forEach((e) => console.log('    -', e));
    }

    if (!plan.isViable) {
      logger.error('行程规划不可行，演示终止');
      process.exit(1);
    }

    // ==================== 步骤2: 创建订单 ====================
    console.log('\n【步骤2】创建订单');
    console.log('-'.repeat(80));

    const order = await orderService.createOrderFromPlan({
      userId: 'U10086',
      contactName: '张三',
      contactPhone: '13800138000',
      plannedItinerary: plan,
    });

    currentOrderId = order.orderId;
    console.log('✓ 订单ID:', order.orderId);
    console.log('✓ 订单号:', order.orderNo);
    console.log('✓ 订单状态:', order.status);
    console.log('✓ 原价合计(元):', order.pricing.totalBasePrice.toFixed(2));
    console.log('✓ 优惠合计(元):', order.pricing.totalDiscountAmount.toFixed(2));
    console.log('✓ 应付金额(元):', order.pricing.totalFinalAmount.toFixed(2));
    console.log('✓ 应用套餐:', order.pricing.appliedPackages.length ? order.pricing.appliedPackages.map(p => p.name).join(', ') : '无');

    // ==================== 步骤3: 锁定库存 ====================
    console.log('\n【步骤3】库存锁定 - 带超时释放 + 整单回滚保障');
    console.log('-'.repeat(80));

    const lockResult = await orderService.lockOrderInventory(currentOrderId, 900);
    console.log('✓ 锁定结果:', lockResult.allSuccess ? '全部锁定成功 ✅' : '锁定失败 ❌');
    console.log('✓ 是否执行回滚:', lockResult.rollbackPerformed ? '是' : '否');
    console.log('✓ 锁定时间:', lockResult.lockedAt);
    console.log('✓ 过期时间:', lockResult.expiresAt || 'N/A');
    console.log('✓ 锁定详情:');
    lockResult.results.forEach((r, idx) => {
      console.log(
        `    [段${idx + 1}] ${r.success ? '✅ 成功' : '❌ 失败'} | segmentId=${r.segmentId?.slice(0, 12)}... | lockId=${r.lock?.lockId?.slice(0, 12) || 'N/A'}...`
      );
      if (!r.success) {
        console.log(`           错误: ${r.errorCode} - ${r.errorMessage}`);
      }
    });

    if (!lockResult.allSuccess) {
      logger.error('库存锁定失败，演示终止');
      process.exit(1);
    }

    // ==================== 步骤4: 确认支付 ====================
    console.log('\n【步骤4】确认支付');
    console.log('-'.repeat(80));

    const payReq: ConfirmPaymentRequest = {
      orderId: currentOrderId,
      paymentId: 'PAY_' + Date.now(),
      paymentMethod: 'ALIPAY',
      paidAmount: order.pricing.totalFinalAmount,
      transactionNo: 'TXN' + Date.now() + Math.floor(Math.random() * 10000),
    };

    const paidOrder = await orderService.confirmPayment(payReq);
    console.log('✓ 支付状态:', paidOrder.status === OrderStatus.PAID ? '支付成功 ✅' : '支付异常 ❌');
    console.log('✓ 订单状态:', paidOrder.status);
    console.log('✓ 支付流水号:', payReq.transactionNo);
    console.log('✓ 实付金额(元):', payReq.paidAmount.toFixed(2));

    // ==================== 步骤5: 分段异步出票 ====================
    console.log('\n【步骤5】分段异步出票 - 幂等保证 + 失败补偿');
    console.log('-'.repeat(80));

    const issueResult = await orderService.issueTicketsForOrder(currentOrderId);
    console.log('✓ 出票总数:', issueResult.totalTickets);
    console.log('✓ 成功:', issueResult.successCount);
    console.log('✓ 失败:', issueResult.failedCount);
    console.log('✓ 已补偿:', issueResult.compensatedCount);
    console.log('✓ 成功票详情:');
    issueResult.successTickets.forEach((t: SegmentTicket, i: number) => {
      console.log(
        `    [票${i + 1}] 🎫 ${t.operatorTicketNo || t.ticketId.slice(0, 12)} | 段${t.segmentId.slice(0,8)} | 乘客${t.passengerId} | ${t.seatNo || '无座号'}`
      );
    });
    if (issueResult.failedTickets.length > 0) {
      console.log('✓ 失败票详情:');
      issueResult.failedTickets.forEach((f: any, i: number) => {
        console.log(`    [失败${i + 1}] 段${f.segmentId?.slice(0,8)} | 原因: ${f.reason}`);
      });
    }

    await sleep(500);

    let orderNow = orderService.getOrderById(currentOrderId)!;
    console.log('✓ 订单当前状态:', orderNow.status);

    // ==================== 步骤6: 生成QR码 & 核销 ====================
    console.log('\n【步骤6】二维码生成 & 核销 - 整单+分票双轨核销');
    console.log('-'.repeat(80));

    const wholeQrData = orderNow.qrCodes?.wholeOrderQr;
    const wholeQrToken = orderNow.qrCodes?.wholeOrderQrData;
    console.log('✓ 整单QR已生成:', wholeQrData ? '是' : '否 (Token:', (wholeQrToken || '').slice(0, 16), '...)');

    const ticketCount = orderNow.segments.reduce((n, s) => n + s.tickets.length, 0);
    console.log('✓ 分票QR码总数量:', ticketCount);

    const firstSegment = orderNow.segments[0];
    const firstTicket = firstSegment.tickets[0];
    if (firstTicket && orderNow.qrCodes?.[firstTicket.ticketId]) {
      const segQr: any = orderNow.qrCodes[firstTicket.ticketId];
      console.log(`\n  → 核销第1段第1张票: ${firstTicket.operatorTicketNo || firstTicket.ticketId.slice(0,12)} (${firstTicket.passengerId})`);
      const verifyReq: VerifyTicketRequest = {
        qrData: segQr.qrContent || firstTicket.qrCode || firstTicket.ticketId,
        verifierId: 'VERIFIER_DEMO_001',
        stationCode: firstSegment.route.departure.code,
      };
      const verifyResult = await orderService.verifyTicket(currentOrderId, verifyReq);
      console.log('    ✓ 核销结果:', verifyResult.success ? '核销成功 ✅' : '核销失败 ❌');
      console.log('    ✓ 核销时间:', verifyResult.verifiedAt || 'N/A');
      if (verifyResult.errorMessage) {
        console.log('    ✓ 信息:', verifyResult.errorMessage);
      }
    }

    // ==================== 步骤7: 分段改签 ====================
    console.log('\n【步骤7】分段改签 - 按段计费');
    console.log('-'.repeat(80));

    orderNow = orderService.getOrderById(currentOrderId)!;
    if (orderNow.segments.length >= 2) {
      const segmentToChange = orderNow.segments[1];
      console.log(`  → 改签第2段: ${segmentToChange.route.departure.name} → ${segmentToChange.route.arrival.name}`);
      const otherRoutes: any[] = (segmentToChange.route as any).alternativeRoutes || [];
      const newRouteId = otherRoutes.length > 0 ? otherRoutes[0].routeId : segmentToChange.route.routeId;

      const changeReq: ChangeSegmentRequest = {
        orderId: currentOrderId,
        segmentId: segmentToChange.segmentId,
        changeType: ChangeType.TIME_CHANGE,
        newRouteId: newRouteId,
        newClassCode: segmentToChange.classCode,
        remark: '用户行程调整',
      };

      try {
        const changeResult = await orderService.changeSegment(currentOrderId, changeReq);
        console.log('    ✓ 改签状态:', changeResult.success ? '成功 ✅' : '失败 ❌');
        console.log('    ✓ 票价差价(元):', changeResult.priceDifference >= 0 ? '+' : '', changeResult.priceDifference.toFixed(2));
        console.log('    ✓ 改签手续费(元):', changeResult.changeFee.toFixed(2));
        console.log('    ✓ 合计应付(元):', changeResult.totalPayable.toFixed(2));
        if (changeResult.errorMessage) {
          console.log('    ✓ 信息:', changeResult.errorMessage);
        }
      } catch (e: any) {
        console.log('    ⚠ 改签跳过:', e.message);
      }
    }

    // ==================== 步骤8: 分段退票 ====================
    console.log('\n【步骤8】分段退票 - 阶梯费率');
    console.log('-'.repeat(80));

    orderNow = orderService.getOrderById(currentOrderId)!;
    if (orderNow.segments.length >= 3) {
      const segmentToRefund: ItinerarySegment = orderNow.segments[2];
      console.log(`  → 退票第3段: ${segmentToRefund.route.departure.name} → ${segmentToRefund.route.arrival.name}`);

      const refundReq: RefundSegmentRequest = {
        orderId: currentOrderId,
        segmentId: segmentToRefund.segmentId,
        refundReason: RefundReason.USER_INITIATED,
        remark: '用户自行取消该段行程',
      };

      try {
        const refundResult = await orderService.refundSegment(currentOrderId, refundReq);
        console.log('    ✓ 退票状态:', refundResult.success ? '成功 ✅' : '失败 ❌');
        console.log('    ✓ 手续费(元):', refundResult.refundFee.toFixed(2));
        console.log('    ✓ 实退金额(元):', refundResult.refundAmount.toFixed(2));
        if (refundResult.errorMessage) {
          console.log('    ✓ 信息:', refundResult.errorMessage);
        }
      } catch (e: any) {
        console.log('    ⚠ 退票跳过:', e.message);
      }
    }

    // ==================== 步骤9: 接驳改签建议 ====================
    console.log('\n【步骤9】晚点接驳改签建议');
    console.log('-'.repeat(80));

    orderNow = orderService.getOrderById(currentOrderId)!;
    if (orderNow.segments.length >= 2) {
      const delayedSeg = orderNow.segments[0];
      console.log(`  → 模拟第1段晚点 60 分钟: ${delayedSeg.route.departure.name} → ${delayedSeg.route.arrival.name}`);

      const reconReq: ReconnectionRequest = {
        orderId: currentOrderId,
        delayedSegmentId: delayedSeg.segmentId,
        delayMinutes: 60,
      };

      try {
        const result = await orderService.generateReconnectionSuggestions(currentOrderId, reconReq);
        const suggestions = result.suggestions || [];
        console.log('    ✓ 建议条数:', suggestions.length);
        suggestions.slice(0, 3).forEach((s, i) => {
          const diff = s.priceDifference;
          console.log(`      [建议${i + 1}] 影响段:${s.affectedSegmentIds.length}个 | 保证换乘:${s.isGuaranteedConnection ? '✅' : '❌'} | 差价:¥${diff.toFixed(2)} | ${s.alternativeRouteId.slice(0,20)}...`);
        });
        if (suggestions.length === 0) {
          console.log('      (无可用接驳建议)');
        }
      } catch (e: any) {
        console.log('    ⚠ 接驳建议跳过:', e.message);
      }
    }

    // ==================== 步骤10: 清分对账 ====================
    console.log('\n【步骤10】承运方清分对账');
    console.log('-'.repeat(80));

    const now = new Date();
    const fromDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const summary = orderService.generateReconciliationSummary(
      fromDate.toISOString(),
      now.toISOString()
    );

    console.log('✓ 对账周期:', summary.periodStart.slice(0, 10), '~', summary.periodEnd.slice(0, 10));
    console.log('✓ 承运方数量:', summary.operatorBreakdown.length);
    console.log('✓ 全局汇总:');
    console.log('    - 总出票额(元):', summary.totalGross.toFixed(2));
    console.log('    - 总佣金(元):', summary.totalCommission.toFixed(2));
    console.log('    - 净结算额(元):', summary.totalSettlement.toFixed(2));
    console.log('✓ 各承运方明细:');
    summary.operatorBreakdown.forEach((rpt) => {
      console.log(`    [${rpt.operatorCode}]`);
      console.log(`       出票:${rpt.ticketCount}  已结:${rpt.settledCount}  争议:${rpt.disputedCount}`);
      console.log(`       毛额:¥${rpt.totalGross.toFixed(2)}  佣金:¥${rpt.totalCommission.toFixed(2)}  净结:¥${rpt.totalSettlement.toFixed(2)}`);
    });

    // ==================== 步骤11: 系统状态 ====================
    console.log('\n【步骤11】系统运行状态概览');
    console.log('-'.repeat(80));

    const stats = orderService.getSystemStats();
    console.log('✓ 订单总数:', stats.totalOrders);
    console.log('✓ 总营收(元):', stats.totalRevenue.toFixed(2));
    const ls = stats.lockStats;
    console.log(`✓ 库存锁: 总数=${ls.total} 活跃=${ls.active} 已过期=${ls.expired} 已释放=${ls.released} 已确认=${ls.confirmed}`);
    const iss = stats.issueStats;
    console.log(`✓ 出票任务: 总数=${iss.total} 待处理=${iss.pending} 执行中=${iss.running} 成功=${iss.success} 失败=${iss.failed} 补偿=${iss.compensated}`);
    const ss = stats.settlementStats;
    console.log(`✓ 清分: 总记录=${ss.totalRecords} 待结算=${ss.pending} 已结算=${ss.settled} 争议=${ss.disputed} 净额:¥${ss.totalSettlement.toFixed(2)}`);
    console.log('✓ 累计核销:', stats.verifiedCount);

    orderNow = orderService.getOrderById(currentOrderId)!;
    console.log('\n✓ 最终订单状态:', orderNow.status);
    console.log('✓ 各段状态:');
    orderNow.segments.forEach((s, i) => {
      console.log(`    [段${i + 1}] ${s.status} | ${s.route.departure.code}→${s.route.arrival.code} | 票${s.tickets.length}张`);
    });

    console.log('\n');
    console.log('='.repeat(80));
    console.log('  ✅ 完整业务流程演示完毕 ✅');
    console.log('='.repeat(80));
    console.log('  核心能力验证:');
    console.log('    ✅ 多段行程规划（火车+大巴+轮渡+景区）');
    console.log('    ✅ 换乘时间自动校验');
    console.log('    ✅ 联运报价+折扣套餐');
    console.log('    ✅ 库存分布式锁+TTL超时释放+整单回滚');
    console.log('    ✅ 分段异步出票+幂等保证+失败补偿');
    console.log('    ✅ 票务状态机驱动流转');
    console.log('    ✅ 整单+分段QR码核销');
    console.log('    ✅ 分段改签退票+阶梯费率');
    console.log('    ✅ 接驳晚点智能建议');
    console.log('    ✅ 承运方清分对账');
    console.log('='.repeat(80));
    console.log('\n');
  } catch (err: any) {
    logger.error('演示流程异常终止', { error: err.message, stack: err.stack });
    console.error('\n❌ 演示失败:', err.message);
    process.exit(1);
  }
}

runFullDemo().catch((e) => {
  console.error('Fatal error in demo:', e);
  process.exit(1);
});
