import express, { Router, Request, Response } from 'express';
import {
  orderService,
  CreateOrderFromPlanRequest,
  ConfirmPaymentRequest,
  CancelOrderRequest,
} from '../services/OrderService';
import { PlanItineraryRequest } from '../modules/ItineraryPlanner';
import { RefundSegmentRequest, ChangeSegmentRequest, ReconnectionRequest } from '../modules/ChangeRefundService';
import { VerifyTicketRequest } from '../modules/VerificationService';
import { RefundReason } from '../types';
import { logger } from '../utils';

const router: Router = express.Router();

router.use((req: Request, res: Response, next) => {
  logger.info(`[API] ${req.method} ${req.path}`);
  next();
});

router.get('/health', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'multimodal-ticketing-backend',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
});

router.post('/itinerary/plan', async (req: Request, res: Response) => {
  try {
    const body = req.body as PlanItineraryRequest;
    const plan = await orderService.planItinerary(body);
    res.json({ success: true, data: plan });
  } catch (error: any) {
    logger.error(`行程规划失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders', async (req: Request, res: Response) => {
  try {
    const body = req.body as CreateOrderFromPlanRequest;
    const order = await orderService.createOrderFromPlan(body);
    res.json({ success: true, data: order });
  } catch (error: any) {
    logger.error(`创建订单失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/lock', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const { ttlSeconds } = req.body as { ttlSeconds?: number };
    const result = await orderService.lockOrderInventory(orderId, ttlSeconds);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`库存锁定失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/payment', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const body = { ...req.body, orderId } as ConfirmPaymentRequest;
    const order = await orderService.confirmPayment(body);
    res.json({ success: true, data: order });
  } catch (error: any) {
    logger.error(`支付确认失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/issue', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const result = await orderService.issueTicketsForOrder(orderId);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`出票失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/verify/ticket', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const body = req.body as VerifyTicketRequest;
    const result = await orderService.verifyTicket(orderId, body);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`分票核销失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/verify/order', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const body = req.body as VerifyTicketRequest;
    const result = await orderService.verifyOrder(orderId, body);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`整单核销失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/refund', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const { reason } = req.body as { reason?: RefundReason };
    const result = await orderService.refundOrder(orderId, reason || RefundReason.USER_INITIATED);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`整单退票失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/segments/:segmentId/refund', async (req: Request, res: Response) => {
  try {
    const { orderId, segmentId } = req.params;
    const body = { ...req.body, orderId, segmentId } as RefundSegmentRequest;
    const result = await orderService.refundSegment(orderId, body);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`分段退票失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/segments/:segmentId/change', async (req: Request, res: Response) => {
  try {
    const { orderId, segmentId } = req.params;
    const body = { ...req.body, orderId, segmentId } as ChangeSegmentRequest;
    const result = await orderService.changeSegment(orderId, body);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`分段改签失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/reconnect', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const body = { ...req.body, orderId } as ReconnectionRequest;
    const result = await orderService.generateReconnectionSuggestions(orderId, body);
    res.json({ success: true, data: result });
  } catch (error: any) {
    logger.error(`接驳建议生成失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/cancel', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const { reason } = req.body as CancelOrderRequest;
    const order = await orderService.cancelOrder({ orderId, reason });
    res.json({ success: true, data: order });
  } catch (error: any) {
    logger.error(`取消订单失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.post('/orders/:orderId/retry-issue', async (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const count = orderService.retryFailedIssueTasks(orderId);
    res.json({ success: true, data: { retriedCount: count } });
  } catch (error: any) {
    logger.error(`重试出票任务失败: ${error.message}`);
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/orders/:orderId', (req: Request, res: Response) => {
  try {
    const { orderId } = req.params;
    const order = orderService.getOrderById(orderId);
    if (!order) {
      return res.status(404).json({ success: false, error: '订单不存在' });
    }
    res.json({ success: true, data: order });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/orders/no/:orderNo', (req: Request, res: Response) => {
  try {
    const { orderNo } = req.params;
    const order = orderService.getOrderByOrderNo(orderNo);
    if (!order) {
      return res.status(404).json({ success: false, error: '订单号不存在' });
    }
    res.json({ success: true, data: order });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/users/:userId/orders', (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const orders = orderService.getOrdersByUser(userId);
    res.json({ success: true, data: orders });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/operators', (req: Request, res: Response) => {
  try {
    const operators = orderService.listOperators();
    res.json({ success: true, data: operators });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/discount-packages', (req: Request, res: Response) => {
  try {
    const packages = orderService.listDiscountPackages();
    res.json({ success: true, data: packages });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/settlement/operator/:operatorCode', (req: Request, res: Response) => {
  try {
    const { operatorCode } = req.params;
    const { periodStart, periodEnd } = req.query as { periodStart: string; periodEnd: string };
    const report = orderService.generateOperatorReport(
      operatorCode,
      periodStart,
      periodEnd
    );
    res.json({ success: true, data: report });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/settlement/reconciliation', (req: Request, res: Response) => {
  try {
    const { periodStart, periodEnd } = req.query as { periodStart: string; periodEnd: string };
    const summary = orderService.generateReconciliationSummary(periodStart, periodEnd);
    res.json({ success: true, data: summary });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/stats', (req: Request, res: Response) => {
  try {
    const stats = orderService.getSystemStats();
    res.json({ success: true, data: stats });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

router.get('/orders', (req: Request, res: Response) => {
  try {
    const orders = orderService.getAllOrders();
    res.json({ success: true, data: orders });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
});

export default router;
