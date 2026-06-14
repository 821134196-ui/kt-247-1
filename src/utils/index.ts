import dayjs from 'dayjs';
import { v4 as uuidv4 } from 'uuid';
import pino from 'pino';

const levels: Record<string, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO ',
  40: 'WARN ',
  50: 'ERROR',
  60: 'FATAL',
};

export const logger = pino({
  level: 'info',
  timestamp: () => `,"time":"${dayjs().format('YYYY-MM-DD HH:mm:ss')}"`,
  base: undefined,
  formatters: {
    level(label: string, number: number) {
      return { level: `[${levels[number] || label.toUpperCase()}]` };
    },
    log(object: any) {
      if (typeof object === 'string') {
        return { msg: object };
      }
      return object;
    },
  },
  serializers: {
    err: pino.stdSerializers.err,
  },
  transport: undefined as any,
});

export function generateId(prefix = ''): string {
  return `${prefix}${uuidv4().replace(/-/g, '').toUpperCase()}`;
}

export function generateOrderNo(): string {
  const timestamp = dayjs().format('YYYYMMDDHHmmss');
  const random = Math.floor(1000 + Math.random() * 9000);
  return `MT${timestamp}${random}`;
}

export function getCurrentTime(): string {
  return dayjs().toISOString();
}

export function addMinutes(timeStr: string, minutes: number): string {
  return dayjs(timeStr).add(minutes, 'minute').toISOString();
}

export function diffMinutes(startTime: string, endTime: string): number {
  return dayjs(endTime).diff(dayjs(startTime), 'minute');
}

export function isExpired(timeStr: string): boolean {
  return dayjs().isAfter(dayjs(timeStr));
}

export function formatDateTime(timeStr: string, format = 'YYYY-MM-DD HH:mm:ss'): string {
  return dayjs(timeStr).format(format);
}

export function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function calculateTransferMinutes(
  arrivalTime: string,
  nextDepartureTime: string
): number {
  return diffMinutes(arrivalTime, nextDepartureTime);
}

export function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  delayMs = 1000,
  retryCondition?: (error: Error) => boolean
): Promise<T> {
  return new Promise((resolve, reject) => {
    let attempt = 0;

    const tryOnce = async () => {
      try {
        const result = await fn();
        resolve(result);
      } catch (error: any) {
        attempt++;
        const shouldRetry =
          attempt < maxRetries && (!retryCondition || retryCondition(error));

        if (shouldRetry) {
          logger.warn(`重试第 ${attempt}/${maxRetries} 次，错误: ${error.message}`);
          setTimeout(tryOnce, delayMs * attempt);
        } else {
          reject(error);
        }
      }
    };

    tryOnce();
  });
}

export interface SimpleMutex {
  lock: (key: string, ttlMs?: number) => Promise<boolean>;
  unlock: (key: string) => Promise<void>;
  isLocked: (key: string) => boolean;
}

export function createInMemoryMutex(): SimpleMutex {
  const locks = new Map<string, { expiresAt: number }>();

  setInterval(() => {
    const now = Date.now();
    for (const [key, value] of locks.entries()) {
      if (value.expiresAt < now) {
        locks.delete(key);
      }
    }
  }, 1000);

  return {
    async lock(key: string, ttlMs = 30000): Promise<boolean> {
      if (locks.has(key) && locks.get(key)!.expiresAt > Date.now()) {
        return false;
      }
      locks.set(key, { expiresAt: Date.now() + ttlMs });
      return true;
    },
    async unlock(key: string): Promise<void> {
      locks.delete(key);
    },
    isLocked(key: string): boolean {
      const lock = locks.get(key);
      return !!lock && lock.expiresAt > Date.now();
    },
  };
}
