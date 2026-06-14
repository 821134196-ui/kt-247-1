import express from 'express';
import apiRouter from './routes/api';
import { logger } from './utils';
import { adapterRegistry } from './adapters/AdapterRegistry';
import { orderService } from './services/OrderService';

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const app = express();

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  res.setHeader('X-Powered-By', 'Multimodal-Ticketing-Backend');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

app.use('/api/v1', apiRouter);

app.get('/', (req, res) => {
  res.json({
    name: '多式联运票务后端系统',
    description: '支持火车/城际大巴/轮渡/景区统一票务的多式联运平台',
    version: '1.0.0',
    endpoints: {
      docs: '/api/v1/health',
      itinerary: '/api/v1/itinerary/plan (POST)',
      orders: '/api/v1/orders (POST/GET)',
    },
    modules: [
      '行程编排 (ItineraryPlanner)',
      '库存锁定 (InventoryLockService)',
      '票价引擎 (PricingEngine)',
      '票务状态机 (TicketStateMachine)',
      '出票补偿 (IssueCompensationService)',
      '核销服务 (VerificationService)',
      '清分对账 (SettlementService)',
      '改签退票 (ChangeRefundService)',
    ],
    operators: adapterRegistry.listOperators(),
  });
});

app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  logger.error(`未处理的异常: ${err.message}`);
  res.status(500).json({
    success: false,
    error: '服务器内部错误',
    message: err.message,
  });
});

const server = app.listen(PORT, () => {
  logger.info(`========================================`);
  logger.info(`  多式联运票务后端系统已启动`);
  logger.info(`  服务地址: http://localhost:${PORT}`);
  logger.info(`  API 前缀: http://localhost:${PORT}/api/v1`);
  logger.info(`  承运方: ${adapterRegistry.listOperators().map(o => o.operatorName).join('、')}`);
  logger.info(`========================================`);

  const stats = orderService.getSystemStats();
  logger.info(`系统状态: 总订单 ${stats.totalOrders} 单，总营收 ¥${stats.totalRevenue.toFixed(2)}`);
});

process.on('SIGINT', () => {
  logger.info('收到 SIGINT 信号，正在优雅关闭...');
  orderService.destroy();
  server.close(() => {
    logger.info('服务已关闭');
    process.exit(0);
  });
});

process.on('SIGTERM', () => {
  logger.info('收到 SIGTERM 信号，正在优雅关闭...');
  orderService.destroy();
  server.close(() => {
    logger.info('服务已关闭');
    process.exit(0);
  });
});

export default app;
