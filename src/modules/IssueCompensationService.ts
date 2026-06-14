import { adapterRegistry } from '../adapters/AdapterRegistry';
import {
  CombinedOrder,
  ItinerarySegment,
  SegmentTicket,
  SegmentStatus,
  IssueResult,
  TicketType,
} from '../types';
import {
  generateId,
  getCurrentTime,
  logger,
  withRetry,
  sleep,
  randomInt,
  createInMemoryMutex,
  SimpleMutex,
} from '../utils';
import { ticketStateMachine } from './TicketStateMachine';
import { inventoryLockService } from './InventoryLockService';

export interface IssueTicketTask {
  taskId: string;
  orderId: string;
  segmentId: string;
  ticketId: string;
  passengerId: string;
  routeId: string;
  classCode: string;
  idempotencyKey: string;
  status: 'PENDING' | 'RUNNING' | 'SUCCESS' | 'FAILED' | 'COMPENSATED';
  retryCount: number;
  maxRetries: number;
  nextRetryAt?: string;
  lastError?: string;
  createdAt: string;
  finishedAt?: string;
}

export interface IssueAllResult {
  orderId: string;
  totalTickets: number;
  successCount: number;
  failedCount: number;
  compensatedCount: number;
  successTickets: SegmentTicket[];
  failedTickets: Array<{ ticketId: string; segmentId: string; reason: string }>;
  compensatedTickets: Array<{ ticketId: string; segmentId: string; reason: string }>;
}

export interface CompensateIssueResult {
  orderId: string;
  compensatedSegments: string[];
  refundInitiated: boolean;
  totalRefundAmount: number;
}

export class IssueCompensationService {
  private tasks: Map<string, IssueTicketTask> = new Map();
  private tasksByOrder: Map<string, string[]> = new Map();
  private mutex: SimpleMutex;
  private readonly DEFAULT_MAX_RETRIES = 3;
  private readonly RETRY_BACKOFF_MS = 3000;

  constructor() {
    this.mutex = createInMemoryMutex();
    logger.info('出票补偿服务已启动');
  }

  async issueAllTicketsForOrder(order: CombinedOrder): Promise<IssueAllResult> {
    logger.info(`开始为订单 ${order.orderId} 异步出票，共 ${order.segments.length} 段`);
    const taskIds: string[] = [];

    for (const segment of order.segments) {
      ticketStateMachine.transitionSegment(segment, SegmentStatus.ISSUING, '开始分段异步出票');

      for (const passenger of segment.passengers) {
        const ticketId = generateId('TKT');
        const idempotencyKey = this.generateIdempotencyKey(
          order.orderId,
          segment.route.routeId,
          segment.classCode,
          passenger.id
        );

        const task: IssueTicketTask = {
          taskId: generateId('TASK'),
          orderId: order.orderId,
          segmentId: segment.segmentId,
          ticketId,
          passengerId: passenger.id,
          routeId: segment.route.routeId,
          classCode: segment.classCode,
          idempotencyKey,
          status: 'PENDING',
          retryCount: 0,
          maxRetries: this.DEFAULT_MAX_RETRIES,
          createdAt: getCurrentTime(),
        };

        this.tasks.set(task.taskId, task);
        taskIds.push(task.taskId);

        const existingTicket = segment.tickets.find((t) => t.passengerId === passenger.id);
        if (!existingTicket) {
          const ticket: SegmentTicket = {
            ticketId,
            segmentId: segment.segmentId,
            orderId: order.orderId,
            passengerId: passenger.id,
            transportType: segment.transportType,
            routeId: segment.route.routeId,
            operatorCode: segment.route.operatorCode,
            status: SegmentStatus.ISSUING,
          };
          segment.tickets.push(ticket);
        }
      }
    }

    this.tasksByOrder.set(order.orderId, taskIds);

    const successTickets: SegmentTicket[] = [];
    const failedTickets: Array<{ ticketId: string; segmentId: string; reason: string }> = [];
    const compensatedTickets: Array<{ ticketId: string; segmentId: string; reason: string }> = [];

    await Promise.all(
      taskIds.map((taskId) =>
        this.executeTaskWithRetry(taskId, order, successTickets, failedTickets)
      )
    );

    const hasFailures = failedTickets.length > 0;
    if (hasFailures) {
      logger.warn(
        `订单 ${order.orderId} 出票有 ${failedTickets.length} 张失败，启动失败补偿流程`
      );
      const compensateResult = await this.compensateFailedIssues(order, failedTickets);
      compensatedTickets.push(...compensateResult);
    }

    for (const segment of order.segments) {
      const allTicketsIssued = segment.tickets.every(
        (t) => t.status === SegmentStatus.ISSUED
      );
      const anyFailed = segment.tickets.some((t) => t.status === SegmentStatus.ISSUE_FAILED);

      if (allTicketsIssued) {
        ticketStateMachine.transitionSegment(segment, SegmentStatus.ISSUED, '全部分票出票成功');
      } else if (anyFailed) {
        ticketStateMachine.transitionSegment(segment, SegmentStatus.ISSUE_FAILED, '部分分票出票失败');
      }
    }

    const result: IssueAllResult = {
      orderId: order.orderId,
      totalTickets: taskIds.length,
      successCount: successTickets.length,
      failedCount: failedTickets.length,
      compensatedCount: compensatedTickets.length,
      successTickets,
      failedTickets,
      compensatedTickets,
    };

    logger.info(
      `订单 ${order.orderId} 出票流程完成，成功: ${result.successCount}/${result.totalTickets}，失败: ${result.failedCount}，已补偿: ${result.compensatedCount}`
    );

    return result;
  }

  private async executeTaskWithRetry(
    taskId: string,
    order: CombinedOrder,
    successTickets: SegmentTicket[],
    failedTickets: Array<{ ticketId: string; segmentId: string; reason: string }>
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return;

    const taskLockKey = `ISSUE_TASK::${taskId}`;
    const gotLock = await this.mutex.lock(taskLockKey, 60000);
    if (!gotLock) {
      logger.warn(`出票任务 ${taskId} 正在执行中，跳过重复调用`);
      return;
    }

    try {
      task.status = 'RUNNING';
      this.tasks.set(taskId, task);

      const segment = order.segments.find((s) => s.segmentId === task.segmentId);
      if (!segment) {
        throw new Error(`未找到段: ${task.segmentId}`);
      }

      const passenger = segment.passengers.find((p) => p.id === task.passengerId);
      if (!passenger) {
        throw new Error(`未找到乘客: ${task.passengerId}`);
      }

      const adapter = adapterRegistry.getAdapterByRoute(segment.route.routeId);
      if (!adapter) {
        throw new Error(`未找到承运方适配器(routeId=${segment.route.routeId}, op=${segment.route.operatorCode})`);
      }

      const ticket = segment.tickets.find((t) => t.ticketId === task.ticketId);

      let issueResult: IssueResult;

      try {
        issueResult = await withRetry(
          async () => {
            const result = await adapter.issueTicket({
              idempotencyKey: task.idempotencyKey,
              routeId: task.routeId,
              classCode: task.classCode,
              passenger,
              orderId: order.orderId,
              segmentId: segment.segmentId,
              ticketId: task.ticketId,
              operatorLockRef: segment.lock?.operatorLockRef,
            });
            if (!result.success) {
              throw new Error(result.errorMessage || '出票失败');
            }
            return result;
          },
          task.maxRetries,
          this.RETRY_BACKOFF_MS,
          (error) => {
            task.retryCount++;
            task.lastError = error.message;
            logger.warn(
              `出票任务重试 ${task.taskId} 第 ${task.retryCount}/${task.maxRetries} 次: ${error.message}`
            );
            return task.retryCount < task.maxRetries;
          }
        );

        if (issueResult.idempotent) {
          logger.info(`出票任务 ${taskId} 幂等命中，使用已存在的承运方票号`);
        }

        if (ticket) {
          ticket.operatorTicketNo = issueResult.operatorTicketNo;
          ticket.seatNo = issueResult.seatNo;
          ticket.cabinNo = issueResult.cabinNo;
          ticket.boardingGate = issueResult.gateNo || ticket.boardingGate;
          ticket.qrCode = issueResult.qrCode;
          ticket.qrCodeData = issueResult.qrCodeData;
          ticket.status = SegmentStatus.ISSUED;
          ticket.issuedAt = issueResult.issuedAt || getCurrentTime();
        }

        task.status = 'SUCCESS';
        task.finishedAt = getCurrentTime();
        this.tasks.set(taskId, task);

        if (ticket) {
          successTickets.push(ticket);
        }

        logger.info(
          `出票成功: 任务 ${taskId}, 票 ${task.ticketId}, 承运方票号: ${issueResult.operatorTicketNo}, 座位: ${issueResult.seatNo}${issueResult.idempotent ? ' (幂等)' : ''}`
        );
      } catch (error: any) {
        task.status = 'FAILED';
        task.lastError = error.message;
        task.finishedAt = getCurrentTime();
        this.tasks.set(taskId, task);

        if (ticket) {
          ticket.status = SegmentStatus.ISSUE_FAILED;
        }

        failedTickets.push({
          ticketId: task.ticketId,
          segmentId: task.segmentId,
          reason: error.message,
        });

        logger.error(`出票失败: 任务 ${taskId}, 票 ${task.ticketId}, 原因: ${error.message}`);
      }
    } finally {
      await this.mutex.unlock(taskLockKey);
    }
  }

  private async compensateFailedIssues(
    order: CombinedOrder,
    failedTickets: Array<{ ticketId: string; segmentId: string; reason: string }>
  ): Promise<Array<{ ticketId: string; segmentId: string; reason: string }>> {
    const compensated: Array<{ ticketId: string; segmentId: string; reason: string }> = [];

    const failedBySegment = new Map<string, typeof failedTickets>();
    for (const ft of failedTickets) {
      if (!failedBySegment.has(ft.segmentId)) {
        failedBySegment.set(ft.segmentId, []);
      }
      failedBySegment.get(ft.segmentId)!.push(ft);
    }

    for (const [segmentId, fails] of failedBySegment.entries()) {
      const segment = order.segments.find((s) => s.segmentId === segmentId);
      if (!segment) continue;

      const totalSegmentTickets = segment.tickets.length;
      const failedCount = fails.length;
      const failRate = failedCount / totalSegmentTickets;

      if (failRate >= 0.5) {
        logger.warn(
          `段 ${segmentId} 出票失败率 ${(failRate * 100).toFixed(0)}%，标记整段异常并建议用户退改`
        );
        ticketStateMachine.transitionSegment(
          segment,
          SegmentStatus.ISSUE_FAILED,
          `出票失败率过高(${failedCount}/${totalSegmentTickets})，已触发补偿`
        );
      }

      for (const ft of fails) {
        compensated.push({
          ...ft,
          reason: `${ft.reason} - 系统已记录，客服将跟进处理并提供退票/改签选项`,
        });
      }
    }

    return compensated;
  }

  retryFailedTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (task.status !== 'FAILED') return false;

    task.retryCount = 0;
    task.status = 'PENDING';
    task.nextRetryAt = new Date(Date.now() + 1000).toISOString();
    this.tasks.set(taskId, task);
    logger.info(`出票任务 ${taskId} 已重置，可重新执行`);
    return true;
  }

  retryAllFailedForOrder(orderId: string): number {
    const taskIds = this.tasksByOrder.get(orderId) || [];
    let count = 0;
    for (const taskId of taskIds) {
      if (this.retryFailedTask(taskId)) count++;
    }
    logger.info(`订单 ${orderId} 重置了 ${count} 个失败的出票任务`);
    return count;
  }

  private generateIdempotencyKey(
    orderId: string,
    routeId: string,
    classCode: string,
    passengerId: string
  ): string {
    return `IDEMPOTENT::${orderId}::${routeId}::${classCode}::${passengerId}`;
  }

  getTaskById(taskId: string): IssueTicketTask | null {
    return this.tasks.get(taskId) || null;
  }

  getTasksByOrder(orderId: string): IssueTicketTask[] {
    const ids = this.tasksByOrder.get(orderId) || [];
    return ids.map((id) => this.tasks.get(id)!).filter(Boolean);
  }

  getTasksByStatus(status: IssueTicketTask['status']): IssueTicketTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status === status);
  }

  async checkIdempotent(
    orderId: string,
    routeId: string,
    classCode: string,
    passengerId: string
  ): Promise<IssueTicketTask | null> {
    const key = this.generateIdempotencyKey(orderId, routeId, classCode, passengerId);
    for (const task of this.tasks.values()) {
      if (task.idempotencyKey === key && task.status === 'SUCCESS') {
        return task;
      }
    }
    return null;
  }

  getIssueStats(): {
    total: number;
    pending: number;
    running: number;
    success: number;
    failed: number;
    compensated: number;
  } {
    let pending = 0, running = 0, success = 0, failed = 0, compensated = 0;
    for (const t of this.tasks.values()) {
      switch (t.status) {
        case 'PENDING': pending++; break;
        case 'RUNNING': running++; break;
        case 'SUCCESS': success++; break;
        case 'FAILED': failed++; break;
        case 'COMPENSATED': compensated++; break;
      }
    }
    return { total: this.tasks.size, pending, running, success, failed, compensated };
  }
}

export const issueCompensationService = new IssueCompensationService();
